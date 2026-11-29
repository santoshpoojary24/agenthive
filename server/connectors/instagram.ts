import { api, UpstreamError } from '../lib/http.ts';
import { AppError } from '../lib/errors.ts';
import {
  clip,
  S,
  type AccountInfo,
  type ActionContext,
  type CheckStep,
  type ConnectorDef,
  type ConnectorEnv,
  type Credentials,
  type InboundEvent,
} from './types.ts';

export const GRAPH_VERSION = 'v23.0';
const FACEBOOK_LOGIN = 'facebook_login';
const UNIFIED_LOGIN = 'unified_login';
const SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
  'instagram_business_content_publish',
  'instagram_business_manage_insights',
];

/** Instagram text messages are limited to 1000 bytes; split on sentence/word boundaries below that. */
export function splitForInstagram(text: string, maxBytes = 950): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (Buffer.byteLength(rest) > maxBytes) {
    let cut = rest.length;
    while (Buffer.byteLength(rest.slice(0, cut)) > maxBytes) cut = Math.floor(cut * 0.9);
    const window = rest.slice(0, cut);
    const idx = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '), window.lastIndexOf(' '));
    const at = idx > cut * 0.4 ? idx + 1 : cut;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Marks an error that means "this server could not reach Instagram", as opposed to Instagram saying no. */
export const IG_UNREACHABLE = 'ig_unreachable';

function friendlyGraphError(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  if (e.status === 0) {
    // 503 + a code ending in "unreachable" is treated as temporary everywhere (job queue, workflow retries).
    return new AppError(
      503,
      IG_UNREACHABLE,
      `Instagram could not be reached from this server: ${e.networkReason ?? e.message}${e.networkCode ? ` [${e.networkCode}]` : ''}. This is a connection problem, not your account or token. Try again in a minute.`,
    );
  }
  const body: any = e.body;
  const code = body?.error?.code;
  const sub = body?.error?.error_subcode;
  if (code === 10 && (sub === 2534022 || /outside of allowed window/i.test(e.message))) {
    return new AppError(
      409,
      'ig_window_closed',
      'Instagram only allows replies within 24 hours of the customer’s last message. This conversation is outside that window.',
    );
  }
  if (code === 190 || e.status === 401) {
    return new AppError(401, 'ig_token_invalid', 'Instagram rejected the access token. Reconnect Instagram in Apps.');
  }
  if (code === 613 || code === 4 || code === 17 || code === 32 || e.status === 429) {
    return new AppError(429, 'ig_rate_limited', 'Instagram is rate limiting this account. It will retry shortly.');
  }
  if (code === 100 && /no matching user/i.test(e.message)) {
    return new AppError(404, 'ig_recipient_unknown', 'That Instagram user could not be found (they must have messaged you first).');
  }
  return new AppError(502, 'ig_error', `Instagram error: ${e.message}`);
}

type InstagramGraphContext = Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>;

function usesFacebookLogin(ctx: Pick<InstagramGraphContext, 'credentials'>): boolean {
  return ctx.credentials.extra?.authMode === FACEBOOK_LOGIN;
}

function usesUnifiedLogin(ctx: Pick<InstagramGraphContext, 'credentials'>): boolean {
  return ctx.credentials.extra?.authMode === UNIFIED_LOGIN;
}

function usesFacebookGraph(ctx: Pick<InstagramGraphContext, 'credentials'>): boolean {
  return usesFacebookLogin(ctx) || usesUnifiedLogin(ctx);
}

function instagramAccountPath(ctx: ActionContext): string {
  return usesFacebookGraph(ctx) ? ctx.connection.accountId : 'me';
}

function instagramConversationsPath(ctx: ActionContext): string {
  if (!usesFacebookGraph(ctx)) return 'me/conversations';
  if (usesUnifiedLogin(ctx)) return `${ctx.connection.accountId}/conversations`;
  const pageId = ctx.credentials.extra?.facebookPageId;
  if (!pageId) throw new AppError(500, 'ig_configuration', 'The Facebook Page ID is missing. Reconnect Instagram.');
  return `${pageId}/conversations`;
}

async function graph<T = any>(ctx: InstagramGraphContext, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  try {
    const graphUrl = usesFacebookGraph(ctx) ? ctx.endpoints.facebookGraph : ctx.endpoints.instagramGraph;
    return await api<T>(ctx.fetch, `${graphUrl}/${GRAPH_VERSION}/${path.replace(/^\//, '')}`, {
      ...req,
      headers: { authorization: `Bearer ${ctx.credentials.accessToken}`, ...(req.headers || {}) },
    });
  } catch (e) {
    throw friendlyGraphError(e);
  }
}

async function loadProfile(env: ConnectorEnv, accessToken: string): Promise<AccountInfo> {
  const me = await api<any>(env.fetch, `${env.endpoints.instagramGraph}/${GRAPH_VERSION}/me`, {
    query: { fields: 'user_id,username,name,account_type,profile_picture_url' },
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const id = String(me.user_id || me.id || '');
  if (!id) throw new AppError(502, 'ig_error', 'Instagram did not return an account id for this token.');
  return {
    id,
    name: me.username ? `@${me.username}` : me.name || id,
    meta: { username: me.username, accountType: me.account_type, picture: me.profile_picture_url },
  };
}

async function resolveAssignedInstagramAccounts(env: ConnectorEnv, userToken: string, requestedSelector: string): Promise<{ credentials: Credentials; account: AccountInfo } | null> {
  const res = await api<any>(env.fetch, `${env.endpoints.facebookGraph}/${GRAPH_VERSION}/me/assigned_instagram_accounts`, {
    query: { fields: 'id,username,name,profile_picture_url', limit: 100 },
    headers: { authorization: `Bearer ${userToken}` },
  }).catch(() => null);
  const assigned = (Array.isArray(res?.data) ? res.data : []).filter((a: any) => a?.id);
  if (!assigned.length) return null;

  const cleanSelector = requestedSelector.replace(/^@/, '').toLowerCase();
  const selected = requestedSelector
    ? assigned.filter((a: any) => String(a.id) === requestedSelector || String(a.username || '').toLowerCase() === cleanSelector)
    : assigned;
  if (requestedSelector && !selected.length) {
    throw new AppError(400, 'ig_page_not_found', 'That Instagram account or Page ID was not found among the accounts granted to this token.');
  }
  const ig = selected.length === 1 ? selected[0] : undefined;
  if (!ig) {
    const choices = assigned.map((a: any) => `${a.username ? `@${a.username}` : a.name || 'Instagram'} (${String(a.id)})`).join(', ');
    throw new AppError(400, 'ig_page_ambiguous', `This token can access multiple Instagram accounts: ${choices}. Enter the Instagram account ID you want to connect.`);
  }
  return {
    credentials: {
      accessToken: userToken,
      extra: { authMode: UNIFIED_LOGIN },
    },
    account: {
      id: String(ig.id),
      name: ig.username ? `@${ig.username}` : ig.name || String(ig.id),
      meta: {
        authMode: UNIFIED_LOGIN,
        username: ig.username,
        name: ig.name,
        picture: ig.profile_picture_url,
      },
    },
  };
}

async function resolveFacebookLogin(env: ConnectorEnv, userToken: string, requestedPageId: string): Promise<{ credentials: Credentials; account: AccountInfo }> {
  const pages = await api<any>(env.fetch, `${env.endpoints.facebookGraph}/${GRAPH_VERSION}/me/accounts`, {
    query: { fields: 'id,name', limit: 100 },
    headers: { authorization: `Bearer ${userToken}` },
  });
  const availablePages = (Array.isArray(pages?.data) ? pages.data : []).filter((page: any) => page?.id);
  if (!availablePages.length) {
    const unified = await resolveAssignedInstagramAccounts(env, userToken, requestedPageId);
    if (unified) return unified;
    throw new AppError(
      400,
      'ig_page_required',
      'This Facebook User token cannot list any Pages or assigned Instagram accounts. Generate it via Unified Login (assigned Instagram accounts) or with pages_show_list, instagram_basic, instagram_manage_messages, and pages_manage_metadata permissions for a Page linked to Instagram.',
    );
  }
  const selectedPages = requestedPageId
    ? /^\d+$/.test(requestedPageId)
      ? availablePages.filter((candidate: any) => String(candidate.id) === requestedPageId)
      : []
    : availablePages;
  const linked = (await Promise.all(selectedPages.map(async (candidate: any) => {
    const page = await api<any>(env.fetch, `${env.endpoints.facebookGraph}/${GRAPH_VERSION}/${candidate.id}`, {
      query: { fields: 'id,name,access_token,instagram_business_account{id,username},connected_instagram_account{id,username}' },
      headers: { authorization: `Bearer ${userToken}` },
    });
    const igAccount = page?.instagram_business_account?.id ? page.instagram_business_account : page?.connected_instagram_account;
    return { ...candidate, ...page, instagram_business_account: igAccount };
  }))).filter((page: any) => page?.instagram_business_account?.id);
  if (!linked.length) {
    const unified = await resolveAssignedInstagramAccounts(env, userToken, requestedPageId);
    if (unified) return unified;
    if (requestedPageId && !/^\d+$/.test(requestedPageId)) {
      throw new AppError(400, 'bad_request', 'Enter the numeric Facebook Page ID, not the Page name or Instagram username.');
    }
    if (requestedPageId && !selectedPages.length) {
      throw new AppError(400, 'ig_page_not_found', 'That Page ID is not available to this token with a linked Instagram Professional account. Check the Page ID and grant your app access to the Page.');
    }
    throw new AppError(
      400,
      'ig_page_required',
      'No linked Instagram Professional account was found on the Facebook Pages this token can access. In Meta Business Suite, confirm the Instagram Business or Creator account is linked to one of these Pages, then ensure the app has instagram_basic, instagram_manage_messages, and pages_manage_metadata access.',
    );
  }
  const page = requestedPageId ? linked[0] : linked.length === 1 ? linked[0] : undefined;
  if (!page) {
    const choices = linked.map((candidate: any) => `${String(candidate.name || 'Facebook Page')} (${String(candidate.id)})`).join(', ');
    throw new AppError(400, 'ig_page_ambiguous', `This token can access multiple Pages linked to Instagram: ${choices}. Enter the Page ID for the Instagram account you want to connect.`);
  }
  const accessToken = String(page.access_token ?? '');
  if (!accessToken) {
    throw new AppError(400, 'ig_page_token_missing', 'Meta did not return a Page access token. Grant the app access to this Facebook Page, then generate a new Facebook User token with the required permissions.');
  }
  const igId = String(page.instagram_business_account.id);
  const profile = await api<any>(env.fetch, `${env.endpoints.facebookGraph}/${GRAPH_VERSION}/${igId}`, {
    query: { fields: 'id,username,name,account_type,profile_picture_url' },
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return {
    credentials: {
      accessToken,
      extra: { authMode: FACEBOOK_LOGIN, facebookPageId: String(page.id) },
    },
    account: {
      id: String(profile.id || igId),
      name: profile.username ? `@${profile.username}` : profile.name || igId,
      meta: {
        authMode: FACEBOOK_LOGIN,
        facebookPageId: String(page.id),
        username: profile.username,
        accountType: profile.account_type,
        picture: profile.profile_picture_url,
      },
    },
  };
}

/** Subscribe the app to this account's webhook fields. Safe to call repeatedly. */
async function subscribeWebhooks(ctx: ActionContext, igId: string) {
  return graph(ctx, `${igId}/subscribed_apps`, {
    method: 'POST',
    query: { subscribed_fields: 'messages,messaging_postbacks,comments' },
  });
}

/* ------------------------------ webhook parsing ------------------------------ */

export interface ParsedInstagramEntry {
  /** Instagram professional account id that received the event (matches connection.external_account_id) */
  accountId: string;
  events: InboundEvent[];
  echoes: { externalId: string; recipientId: string; text: string; at: string }[];
}

/** Parse a Meta webhook delivery for `object: "instagram"`. Pure function; no I/O. */
export function parseInstagramWebhook(body: any): ParsedInstagramEntry[] {
  if (!body || body.object !== 'instagram' || !Array.isArray(body.entry)) return [];
  const out: ParsedInstagramEntry[] = [];
  for (const entry of body.entry) {
    const accountId = String(entry?.id ?? '');
    if (!accountId) continue;
    const parsed: ParsedInstagramEntry = { accountId, events: [], echoes: [] };

    // Messages normally arrive in `messaging`; Meta's dashboard "Test" button and some app configurations deliver the
    // same thing as a `changes` item with field "messages". Accept both.
    const fromChanges = (Array.isArray(entry.changes) ? entry.changes : []).filter((c: any) => c?.field === 'messages' && c.value).map((c: any) => c.value);
    for (const m of [...(Array.isArray(entry.messaging) ? entry.messaging : []), ...fromChanges]) {
      const msg = m?.message;
      if (!msg) continue; // read receipts, reactions, postbacks without message
      const senderId = String(m.sender?.id ?? '');
      const recipientId = String(m.recipient?.id ?? '');
      const at = new Date(Number(m.timestamp) || Date.now()).toISOString();
      if (msg.is_echo) {
        parsed.echoes.push({ externalId: String(msg.mid), recipientId, text: String(msg.text ?? ''), at });
        continue;
      }
      if (!senderId || senderId === accountId) continue;
      const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
      const text =
        typeof msg.text === 'string' && msg.text.trim()
          ? msg.text
          : attachments.length
            ? `[Customer sent ${attachments.map((a: any) => a.type || 'an attachment').join(', ')}]`
            : msg.quick_reply?.payload
              ? String(msg.quick_reply.payload)
              : '';
      if (!text) continue;
      parsed.events.push({
        kind: 'message',
        externalId: String(msg.mid),
        threadId: senderId,
        sender: { id: senderId },
        text,
        receivedAt: at,
        payload: { attachments, replyTo: msg.reply_to ?? null, isDeleted: Boolean(msg.is_deleted) },
      });
    }

    for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
      if (ch?.field !== 'comments' || !ch.value) continue;
      const v = ch.value;
      if (!v.id || String(v.from?.id) === accountId) continue; // ignore our own replies
      parsed.events.push({
        kind: 'comment',
        externalId: String(v.id),
        threadId: String(v.media?.id ?? ''),
        sender: { id: String(v.from?.id ?? ''), handle: v.from?.username ? `@${v.from.username}` : undefined, name: v.from?.username },
        text: String(v.text ?? ''),
        receivedAt: new Date().toISOString(),
        payload: { mediaId: v.media?.id ?? null, parentId: v.parent_id ?? null },
      });
    }
    if (parsed.events.length || parsed.echoes.length) out.push(parsed);
  }
  return out;
}


/* ---------------------------------- polling ---------------------------------- */
// Webhooks need a public https address and a Meta app configured to call it. Polling needs only the token:
// AgentHive asks Instagram for new messages every few seconds. Webhooks win when they are alive.

/** Webhook deliveries newer than this mean Meta is pushing to us, so polling stays quiet. */
export const WEBHOOK_ALIVE_MS = 10 * 60_000;
const ACTIVE_EVERY_MS = 30_000;
const IDLE_EVERY_MS = 3 * 60_000;
const WEBHOOK_FALLBACK_EVERY_MS = 10 * 60_000;
const IDLE_AFTER_MS = 5 * 60_000;
const RATE_LIMIT_BASE_MS = 15 * 60_000;
const RATE_LIMIT_MAX_MS = 60 * 60_000;
const MAX_CONVERSATIONS = 25;
const MESSAGES_PER_CONVERSATION = 6;

/** Exponential cooldown (15m -> 30m -> 60m) so Meta's 1-hour app rate window can recover cleanly. */
export const rateLimitBackoffMs = (hits: number): number => Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_BASE_MS * 2 ** Math.max(0, hits - 1));

interface PollCursor {
  /** Newest message time (ms since epoch) already handled. Nothing at or before this is delivered again. */
  since: number;
  lastCall: number;
  lastActivity: number;
  backoffUntil?: number;
  rateLimitHits?: number;
}

function readCursor(raw: string | undefined): PollCursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    if (typeof c?.since === 'number' && Number.isFinite(c.since)) {
      return {
        since: c.since,
        lastCall: Number(c.lastCall) || 0,
        lastActivity: Number(c.lastActivity) || 0,
        backoffUntil: Number(c.backoffUntil) || undefined,
        rateLimitHits: Number(c.rateLimitHits) || undefined,
      };
    }
  } catch {
    /* fall through */
  }
  return null;
}
const writeCursor = (c: PollCursor) => JSON.stringify(c);

/** Instagram sends times either as ISO strings or Unix seconds. */
function toMs(v: unknown): number {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return toMs(Number(v));
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : 0;
}

/** Turn one conversation's messages into customer messages newer than `since`. Pure; exported for tests. */
export function messagesToEvents(accountId: string, messages: any[], since: number): { events: InboundEvent[]; newest: number } {
  const events: InboundEvent[] = [];
  let newest = since;
  for (const m of messages) {
    const at = toMs(m?.created_time);
    if (!m?.id || !at) continue;
    if (at > newest) newest = at;
    if (at <= since) continue;
    const fromId = String(m.from?.id ?? '');
    if (!fromId || fromId === accountId) continue; // our own replies (including ones sent from the Instagram app)
    const text = typeof m.message === 'string' && m.message.trim() ? m.message : '[Customer sent a photo, video, voice note or other attachment]';
    const handle = typeof m.from?.username === 'string' && m.from.username ? `@${m.from.username}` : undefined;
    events.push({
      kind: 'message',
      externalId: String(m.id),
      threadId: fromId,
      sender: { id: fromId, handle, name: m.from?.username },
      text,
      receivedAt: new Date(at).toISOString(),
      payload: { via: 'poll' },
    });
  }
  events.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return { events, newest };
}

async function loadConversationMessages(ctx: ActionContext, conversationId: string): Promise<any[]> {
  const detail = await graph<any>(ctx, conversationId, { query: { fields: `messages.limit(${MESSAGES_PER_CONVERSATION}){id,created_time,from,message}` } });
  const msgs: any[] = detail?.messages?.data ?? [];
  // Some accounts answer with ids only: fetch the details one by one.
  if (msgs.length && msgs.every((m) => m.from === undefined && m.message === undefined)) {
    const full = await Promise.all(msgs.slice(0, MESSAGES_PER_CONVERSATION).map((m) => graph<any>(ctx, String(m.id), { query: { fields: 'id,created_time,from,message' } }).catch(() => null)));
    return full.filter(Boolean);
  }
  return msgs;
}

async function pollInstagram(ctx: ActionContext, cursorRaw: string | undefined): Promise<{ events: InboundEvent[]; cursor?: string }> {
  const now = Date.now();
  const accountId = ctx.connection.accountId;
  let cur = readCursor(cursorRaw);
  if (!cur) {
    // First look: start from the moment the account was connected so old chats are never answered.
    cur = { since: Number(ctx.connection.meta.pollSince) || now, lastCall: 0, lastActivity: now };
  }
  // Meta is delivering webhooks: nothing to fetch. Keep the cursor current so polling never replays old messages.
  const lastWebhookAt = Number(ctx.connection.meta.lastWebhookAt) || 0;
  if (now - lastWebhookAt < WEBHOOK_ALIVE_MS) return { events: [], cursor: writeCursor({ ...cur, since: Math.max(cur.since, now - 1000), lastCall: now }) };

  if (cur.backoffUntil && now < cur.backoffUntil) return { events: [] };
  const webhookConfirmed = Boolean(ctx.connection.meta.webhookSubscribed || lastWebhookAt > 0);
  const idle = now - cur.lastActivity > IDLE_AFTER_MS;
  const minInterval = webhookConfirmed && idle ? WEBHOOK_FALLBACK_EVERY_MS : idle ? IDLE_EVERY_MS : ACTIVE_EVERY_MS;
  if (cursorRaw && now - cur.lastCall < minInterval) return { events: [] };

  try {
    const list = await graph<any>(ctx, instagramConversationsPath(ctx), { query: { platform: 'instagram', fields: 'id,updated_time', limit: MAX_CONVERSATIONS } });
    const floor = Math.floor(cur.since / 1000) * 1000;
    const changed: { id: string; at: number }[] = (list?.data ?? []).map((c: any) => ({ id: String(c.id), at: toMs(c.updated_time) })).filter((c: { id: string; at: number }) => c.id && c.at >= floor);
    const events: InboundEvent[] = [];
    let newest = cur.since;
    for (const conv of changed) {
      const parsed = messagesToEvents(accountId, await loadConversationMessages(ctx, conv.id), cur.since);
      events.push(...parsed.events);
      newest = Math.max(newest, parsed.newest, conv.at);
    }
    events.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    ctx.saveMeta({ lastPollAt: new Date(now).toISOString(), pollError: null });
    return { events, cursor: writeCursor({ since: newest, lastCall: now, lastActivity: events.length ? now : cur.lastActivity }) };
  } catch (e) {
    const message = (e as Error).message;
    ctx.saveMeta({ lastPollAt: new Date(now).toISOString(), pollError: message.slice(0, 300) });
    if (e instanceof AppError && e.code === 'ig_rate_limited') {
      const rateLimitHits = (cur.rateLimitHits ?? 0) + 1;
      return {
        events: [],
        cursor: writeCursor({ ...cur, lastCall: now, rateLimitHits, backoffUntil: now + rateLimitBackoffMs(rateLimitHits) }),
      };
    }
    throw e;
  }
}

/* -------------------------------- diagnosis -------------------------------- */

async function diagnoseInstagram(ctx: ActionContext): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  const id = ctx.connection.accountId;

  // 1. Token + account type
  let me: any;
  try {
    if (usesUnifiedLogin(ctx)) {
      const assigned = await graph<any>(ctx, 'me/assigned_instagram_accounts', { query: { fields: 'id,username,name', limit: 100 } });
      me = (Array.isArray(assigned?.data) ? assigned.data : []).find((a: any) => String(a.id) === id);
      if (!me) throw new AppError(401, 'ig_token_invalid', 'This Instagram account is no longer assigned to the Unified Login token. Reconnect Instagram in Apps.');
      steps.push({ key: 'account', title: 'Your Instagram account', status: 'ok', detail: `@${me.username ?? id} is connected via Meta Unified Login and the access token works.` });
    } else {
      me = await graph<any>(ctx, instagramAccountPath(ctx), { query: { fields: 'id,user_id,username,account_type' } });
      const type = String(me.account_type ?? '');
      if (type && !/BUSINESS|CREATOR/i.test(type)) {
        steps.push({ key: 'account', title: 'Instagram account type', status: 'fail', detail: `Instagram reports this as a “${type}” account.`, fix: 'Messaging only works with Professional accounts. In the Instagram app: Settings → Account type and tools → Switch to professional account (free, and you can switch back).' });
      } else {
        steps.push({ key: 'account', title: 'Your Instagram account', status: 'ok', detail: `@${me.username ?? id} is a ${/CREATOR/i.test(type) ? 'Creator' : 'Business'} account and the access token works.` });
      }
    }
  } catch (e) {
    if (e instanceof AppError && e.code === IG_UNREACHABLE) {
      steps.push({
        key: 'network',
        title: 'Reaching Instagram from this server',
        status: 'fail',
        detail: e.message,
        fix: 'Your token is not the problem. This server could not open a connection to Instagram. Wait a minute and press Test again. If it keeps failing, restart the service, check your hosting provider’s status page and logs for blocked or failing outgoing connections, and copy the code in square brackets so it can be diagnosed.',
      });
      return steps;
    }
    const fix = usesFacebookGraph(ctx)
      ? 'Generate a new Unified Login or Facebook User token with the required Instagram messaging permissions, then reconnect.'
      : 'Generate a new token in Meta for Developers → your app → Instagram → API setup with Instagram login → Generate token, then connect again.';
    steps.push({ key: 'account', title: 'Access token', status: 'fail', detail: (e as Error).message, fix });
    return steps;
  }

  // 2. Permission to read and send messages
  try {
    await graph(ctx, instagramConversationsPath(ctx), { query: { platform: 'instagram', limit: 1 } });
    steps.push({ key: 'messages', title: 'Permission to read and answer messages', status: 'ok', detail: 'Instagram lets AgentHive read your conversations and reply.' });
  } catch (e) {
    steps.push({
      key: 'messages',
      title: 'Permission to read and answer messages',
      status: 'fail',
      detail: (e as Error).message,
      fix: 'When you generate the token, make sure “Manage messages” is allowed. Also open Instagram → Settings → Messages and story replies → Message controls → turn on “Allow access to messages” for connected tools.',
    });
  }

  // 3. Webhook subscription (optional)
  try {
    const subs = await graph<any>(ctx, `${id}/subscribed_apps`);
    const fields: string[] = (subs?.data ?? []).flatMap((a: any) => a?.subscribed_fields ?? []);
    steps.push(
      fields.includes('messages')
        ? { key: 'subscription', title: 'Instant delivery subscription', status: 'ok', detail: 'Your Meta app is subscribed to this account’s messages.' }
        : { key: 'subscription', title: 'Instant delivery subscription', status: 'info', detail: 'Not subscribed. That is fine: AgentHive checks for new messages by itself every few seconds.' },
    );
  } catch {
    steps.push({ key: 'subscription', title: 'Instant delivery subscription', status: 'info', detail: 'Could not read the subscription. That is fine: AgentHive checks for new messages by itself every few seconds.' });
  }

  // 4. How messages arrive
  const lastWebhookAt = Number(ctx.connection.meta.lastWebhookAt) || 0;
  const lastPollAt = String(ctx.connection.meta.lastPollAt ?? '');
  if (Date.now() - lastWebhookAt < WEBHOOK_ALIVE_MS) {
    steps.push({ key: 'delivery', title: 'How new messages arrive', status: 'ok', detail: 'Instantly, through Meta’s webhook. Checking by itself is paused while that works.' });
  } else {
    steps.push({
      key: 'delivery',
      title: 'How new messages arrive',
      status: 'ok',
      detail: ctx.connection.meta.webhookSubscribed
        ? `Meta webhooks are subscribed, and AgentHive checks Instagram as a backup every ${Math.round(WEBHOOK_FALLBACK_EVERY_MS / 60_000)} minutes when idle${lastPollAt ? ` (last check ${lastPollAt.replace('T', ' ').slice(0, 19)} UTC)` : ''}.`
        : `AgentHive checks Instagram for new messages every ${Math.round(ACTIVE_EVERY_MS / 1000)}s–${Math.round(IDLE_EVERY_MS / 60_000)}m${lastPollAt ? ` (last check ${lastPollAt.replace('T', ' ').slice(0, 19)} UTC)` : ''}. No public address or webhook is needed.`,
    });
  }
  const pollError = String(ctx.connection.meta.pollError ?? '');
  if (pollError) steps.push({ key: 'poll', title: 'Last check for new messages', status: 'warn', detail: pollError, fix: 'It will try again by itself. If this stays, press “Test the connection” again after reconnecting.' });

  steps.push({ key: 'window', title: 'Reply window', status: 'info', detail: 'Instagram lets you reply to a person for 24 hours after their last message. Replies outside that window are refused by Instagram, and AgentHive will say so in the Inbox.' });
  return steps;
}

/* -------------------------------- connector -------------------------------- */

export const instagram: ConnectorDef = {
  key: 'instagram',
  name: 'Instagram',
  category: 'Messaging',
  description: 'Read and answer customer DMs and comments, publish posts and check your account — as your Instagram professional account.',
  color: '#E1306C',
  icon: 'Instagram',
  channel: true,

  oauth: {
    family: 'meta',
    platformKeys: { id: 'meta.app_id', secret: 'meta.app_secret' },
    scopes: SCOPES,
    buildAuthUrl: ({ env, clientId, redirectUri, state, scopes }) => {
      const configId = env.settings.get('meta.config_id')?.trim();
      if (configId) {
        const u = new URL(env.endpoints.facebookAuth);
        u.searchParams.set('client_id', clientId);
        u.searchParams.set('config_id', configId);
        u.searchParams.set('display', 'popup');
        u.searchParams.set('override_default_response_type', 'true');
        u.searchParams.set('redirect_uri', redirectUri);
        u.searchParams.set('response_type', 'code');
        u.searchParams.set('state', state);
        u.searchParams.set('prompt', 'login');
        return u.toString();
      }
      const u = new URL(env.endpoints.instagramAuth);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', scopes.join(','));
      u.searchParams.set('state', state);
      u.searchParams.set('enable_fb_login', '0');
      u.searchParams.set('force_authentication', '1');
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code }) => {
      const configId = env.settings.get('meta.config_id')?.trim();
      if (configId) {
        const tok = await api<any>(env.fetch, `${env.endpoints.facebookGraph}/${GRAPH_VERSION}/oauth/access_token`, {
          query: {
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            code: code.replace(/#_$/, ''),
          },
        });
        const accessToken = String(tok?.access_token ?? '');
        if (!accessToken) throw new AppError(502, 'ig_error', 'Meta did not return an access token.');
        return resolveFacebookLogin(env, accessToken, '');
      }
      const short = await api<any>(env.fetch, `${env.endpoints.instagramApi}/oauth/access_token`, {
        method: 'POST',
        form: { client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code: code.replace(/#_$/, '') },
      });
      const shortToken: string | undefined = short?.data?.[0]?.access_token ?? short?.access_token;
      if (!shortToken) throw new AppError(502, 'ig_error', 'Instagram did not return an access token.');
      const long = await api<any>(env.fetch, `${env.endpoints.instagramGraph}/access_token`, {
        query: { grant_type: 'ig_exchange_token', client_secret: clientSecret, access_token: shortToken },
      });
      const accessToken: string = long?.access_token ?? shortToken;
      const expiresIn = Number(long?.expires_in ?? 60 * 24 * 3600);
      return {
        credentials: { accessToken, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() },
        account: await loadProfile(env, accessToken),
      };
    },
    refresh: async ({ env, credentials }) => {
      if (credentials.extra?.authMode === FACEBOOK_LOGIN || credentials.extra?.authMode === UNIFIED_LOGIN) {
        return credentials;
      }
      const r = await api<any>(env.fetch, `${env.endpoints.instagramGraph}/refresh_access_token`, {
        query: { grant_type: 'ig_refresh_token', access_token: credentials.accessToken },
      });
      return {
        ...credentials,
        accessToken: r.access_token,
        expiresAt: new Date(Date.now() + Number(r.expires_in ?? 60 * 24 * 3600) * 1000).toISOString(),
      };
    },
  },

  token: {
    helpUrl: 'https://developers.facebook.com/documentation/business-messaging/instagram-messaging/get-started',
    notes: [
      {
        tone: 'signal',
        title: 'Private or personal account?',
        body: 'Instagram only lets apps read and answer messages for a **professional account** (Business or Creator). Personal accounts, including private ones, cannot be connected, and AgentHive will not ask for your Instagram password because logging in that way breaks Instagram’s rules and gets accounts banned. Switching is free and takes a minute: Instagram app → Settings and privacy → Account type and tools → Switch to professional account. Professional accounts are always public. If you want to keep your personal profile private, make a second professional account for the business.',
      },
      {
        tone: 'info',
        title: 'Polling or instant delivery',
        body: 'An IGAA token is checked for new messages every few seconds without a webhook. An EAA Facebook User token uses your linked Facebook Page; configure the Instagram messages webhook for instant incoming delivery.',
      },
    ],
    instructions: [
      'Make sure the Instagram account is a **professional account** (see the note above).',
      'For an **IGAA** token: in Meta for Developers, open **Instagram → API setup with Instagram login → Generate access tokens**, add your Instagram account, and generate its token.',
      'For an **EAA** Facebook User token: use Meta’s Instagram Messaging / Facebook Login flow. Your Instagram Professional account must be linked to a Facebook Page, and the token needs access to that Page plus `instagram_basic`, `instagram_manage_messages`, `pages_manage_metadata`, and `pages_show_list`. AgentHive exchanges it for that Page’s token.',
      'Paste the token below and press Connect. If the token can access multiple linked Pages, enter the Facebook Page ID for the Instagram account you want. Then use **Test the connection** on the app.',
    ],
    troubleshooting: [
      {
        problem: 'Meta says “You can’t make this change at the moment” when I create a developer account',
        fix: 'This is a temporary safety flag on the Facebook account, not a problem with AgentHive. Stop retrying (each try extends it). Use the phone or computer and the browser you normally use for Facebook, without a VPN, and make sure the account has a confirmed email, a confirmed phone number and two-step login. Try again after 24 to 48 hours. If it persists, use “Contact us” on the Meta for Developers page. Meanwhile you can connect Telegram to see the whole AI-employee loop working.',
      },
      {
        problem: 'The token is rejected',
        fix: 'Use an IGAA token from Instagram Login, or an EAA Facebook User token with a linked Facebook Page and the Instagram messaging permissions. A Facebook User token must be able to list the Page and obtain its Page access token.',
      },
      {
        problem: 'Connected, but customers get no reply',
        fix: 'Open the app and press Test the connection. Then check that the Instagram auto-reply automation is switched on and that your AI employee has access to Instagram. While your Meta app is in development mode Instagram only delivers messages from accounts that have a role on the app (add them under App roles). Instagram also only allows replies within 24 hours of the customer’s last message.',
      },
      {
        problem: 'Do I need to renew the token?',
        fix: 'Instagram Login tokens are refreshed automatically. Facebook Login uses the linked Page access token; reconnect with a new Facebook User token if Meta revokes or expires it.',
      },
    ],
    fields: [
      { key: 'accessToken', label: 'Instagram or Facebook User access token', secret: true, placeholder: 'IGAA… or EAA…' },
      { key: 'pageId', label: 'Facebook Page ID (EAA token only)', optional: true, placeholder: 'Numeric Page ID', help: 'Leave blank when the token can access only one linked Page. If it can access multiple Pages, paste the Page ID connected to the Instagram account.' },
      { key: 'appSecret', label: 'Meta app secret (only if this account uses its own Meta app)', secret: true, optional: true, help: 'Used to verify that incoming webhooks really come from Meta.' },
    ],
    verify: async (env, input) => {
      const accessToken = (input.accessToken || '').trim();
      if (!accessToken) throw new AppError(400, 'bad_request', 'Paste your Instagram access token.');
      if (/\s/.test(accessToken) || accessToken.includes('@')) throw new AppError(400, 'bad_request', 'That does not look like an access token. Paste one long token from Instagram Login (IGAA) or Facebook Login (EAA), not an email or password.');
      if (/^EAA/.test(accessToken)) {
        const connected = await resolveFacebookLogin(env, accessToken, (input.pageId || '').trim());
        const extra = { ...(connected.credentials.extra ?? {}) };
        if (input.appSecret?.trim()) extra.appSecret = input.appSecret.trim();
        return { ...connected, credentials: { ...connected.credentials, extra } };
      }
      const account = await loadProfile(env, accessToken).catch((e) => {
        throw friendlyGraphError(e);
      });
      let expiresAt: string | undefined;
      try {
        // Long-lived user tokens last 60 days; refresh keeps them alive. Probe expiry via refresh-less debug is not available, so assume 60d.
        expiresAt = new Date(Date.now() + 59 * 24 * 3600 * 1000).toISOString();
      } catch {
        /* no-op */
      }
      const extra: Record<string, string> = {};
      if (input.appSecret?.trim()) extra.appSecret = input.appSecret.trim();
      return { credentials: { accessToken, expiresAt, extra }, account };
    },
  },

  triggers: [
    {
      key: 'message',
      title: 'New direct message',
      description: 'Runs when a customer sends your Instagram account a DM.',
      fields: [
        { name: 'text', description: 'Message text' },
        { name: 'sender.id', description: 'Customer Instagram-scoped id' },
        { name: 'sender.name', description: 'Customer name (if known)' },
        { name: 'sender.handle', description: 'Customer @username (if known)' },
        { name: 'conversationId', description: 'Inbox conversation id' },
      ],
    },
    {
      key: 'comment',
      title: 'New comment on a post',
      description: 'Runs when someone comments on one of your posts.',
      fields: [
        { name: 'text', description: 'Comment text' },
        { name: 'sender.handle', description: 'Commenter @username' },
        { name: 'commentId', description: 'Comment id (use with Reply to comment)' },
        { name: 'mediaId', description: 'Post id' },
      ],
    },
  ],

  actions: [
    {
      key: 'send_dm',
      title: 'Send a DM',
      description:
        'Send a direct message to a customer who has messaged this account in the last 24 hours. Use the customer’s Instagram-scoped id (recipient_id).',
      risk: 'external',
      params: S.object({ recipient_id: S.string('Instagram-scoped id of the customer'), text: S.string('Message text') }, ['recipient_id', 'text']),
      summarize: (p) => `DM to ${p.recipient_id}: “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const ids: string[] = [];
        for (const part of splitForInstagram(String(p.text))) {
          const r = await graph(ctx, `${ctx.connection.accountId}/messages`, {
            method: 'POST',
            json: { recipient: { id: String(p.recipient_id) }, message: { text: part } },
          });
          ids.push(r.message_id);
        }
        return { sent: true, messageIds: ids, parts: ids.length };
      },
    },
    {
      key: 'reply_to_comment',
      title: 'Reply to a comment',
      description: 'Post a public reply under a comment on one of your posts.',
      risk: 'external',
      params: S.object({ comment_id: S.string('Comment id'), text: S.string('Reply text') }, ['comment_id', 'text']),
      summarize: (p) => `Public reply to comment ${p.comment_id}: “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const r = await graph(ctx, `${p.comment_id}/replies`, { method: 'POST', query: { message: String(p.text) } });
        return { sent: true, replyId: r.id };
      },
    },
    {
      key: 'private_reply',
      title: 'Reply to a commenter by DM',
      description: 'Send a private DM to someone who commented (allowed once, within 7 days of the comment).',
      risk: 'external',
      params: S.object({ comment_id: S.string('Comment id'), text: S.string('Message text') }, ['comment_id', 'text']),
      summarize: (p) => `Private DM to commenter (comment ${p.comment_id}): “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const r = await graph(ctx, `${ctx.connection.accountId}/messages`, {
          method: 'POST',
          json: { recipient: { comment_id: String(p.comment_id) }, message: { text: splitForInstagram(String(p.text))[0] } },
        });
        return { sent: true, messageId: r.message_id };
      },
    },
    {
      key: 'publish_photo',
      title: 'Publish a photo post',
      description: 'Publish a photo (public image URL) with a caption to the Instagram feed.',
      risk: 'external',
      params: S.object({ image_url: S.string('Public https URL of a JPEG image'), caption: S.string('Post caption') }, ['image_url']),
      summarize: (p) => `Publish photo post: “${clip(p.caption ?? '', 140)}” (${clip(p.image_url, 80)})`,
      run: async (ctx, p) => {
        const container = await graph(ctx, `${ctx.connection.accountId}/media`, { method: 'POST', json: { image_url: p.image_url, caption: p.caption ?? '' } });
        const pub = await graph(ctx, `${ctx.connection.accountId}/media_publish`, { method: 'POST', json: { creation_id: container.id } });
        return { published: true, mediaId: pub.id };
      },
    },
    {
      key: 'get_profile',
      title: 'Get account profile',
      description: 'Get this Instagram account’s username, follower count and number of posts.',
      risk: 'read',
      params: S.object({}),
      run: async (ctx) =>
        graph(ctx, instagramAccountPath(ctx), {
          query: {
            fields: usesUnifiedLogin(ctx)
              ? 'id,username,name,followers_count,follows_count,media_count,biography'
              : 'id,user_id,username,name,account_type,followers_count,follows_count,media_count,biography',
          },
        }),
    },
    {
      key: 'list_recent_posts',
      title: 'List recent posts',
      description: 'List the latest posts with captions, like and comment counts.',
      risk: 'read',
      params: S.object({ limit: S.integer('How many posts (1-25)') }),
      run: async (ctx, p) => {
        const r = await graph(ctx, `${instagramAccountPath(ctx)}/media`, {
          query: { fields: 'id,caption,media_type,permalink,timestamp,like_count,comments_count', limit: Math.min(Math.max(Number(p.limit) || 10, 1), 25) },
        });
        return { posts: r.data ?? [] };
      },
    },
    {
      key: 'get_user_profile',
      title: 'Look up a customer',
      description: 'Look up the name and username of a customer who messaged this account.',
      risk: 'read',
      params: S.object({ user_id: S.string('Instagram-scoped id') }, ['user_id']),
      run: async (ctx, p) => graph(ctx, String(p.user_id), { query: { fields: 'name,username,follower_count,is_verified_user' } }),
    },
  ],

  onConnect: async (ctx) => {
    // Messages sent from now on are answered; older chats are left alone.
    const meta: Record<string, unknown> = { pollSince: Date.now(), pollError: null };
    try {
      await subscribeWebhooks(ctx, ctx.connection.accountId);
      meta.webhookSubscribed = true;
      return { meta };
    } catch {
      // Not a problem: polling delivers the same messages without any webhook setup.
      meta.webhookSubscribed = false;
      return { meta, notice: 'Connected. New messages are checked every few seconds, so no webhook setup is needed.' };
    }
  },

  diagnose: diagnoseInstagram,

  poll: {
    intervalSec: 5,
    run: pollInstagram,
  },
};

export async function fetchInstagramUser(ctx: Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>, igsid: string): Promise<{ name?: string; username?: string } | null> {
  try {
    const r = await graph(ctx, igsid, { query: { fields: 'name,username' } });
    return { name: r.name, username: r.username };
  } catch {
    return null;
  }
}

export async function refreshInstagramToken(env: ConnectorEnv, creds: Credentials): Promise<Credentials> {
  return instagram.oauth!.refresh!({ env, clientId: '', clientSecret: '', credentials: creds });
}
