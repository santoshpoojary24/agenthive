import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type CheckStep, type ConnectorDef, type InboundEvent } from './types.ts';

const VERSION = 'v23.0';

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const code = (e.body as any)?.error?.code;
  if (code === 131047 || /re-engagement|24 hour/i.test(e.message)) {
    return new AppError(409, 'wa_window_closed', 'WhatsApp only allows free-form replies within 24 hours of the customer’s last message. Send an approved template instead.');
  }
  if (code === 190 || e.status === 401) return new AppError(401, 'wa_token_invalid', 'WhatsApp rejected the access token. Reconnect WhatsApp in Apps.');
  if (e.status === 429 || code === 80007 || code === 130429) return new AppError(429, 'wa_rate_limited', 'WhatsApp is rate limiting this number. It will retry shortly.');
  return new AppError(502, 'wa_error', `WhatsApp error: ${e.message}`);
}

async function wa<T = any>(ctx: Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  try {
    return await api<T>(ctx.fetch, `${ctx.endpoints.facebookGraph}/${VERSION}/${path}`, {
      ...req,
      headers: { authorization: `Bearer ${ctx.credentials.accessToken}`, ...(req.headers || {}) },
    });
  } catch (e) {
    throw friendly(e);
  }
}

export interface ParsedWhatsAppEntry {
  phoneNumberId: string;
  events: InboundEvent[];
}

/** What to show in the Inbox for a message that is not plain text. */
function describe(m: any): { text: string; skip?: boolean } {
  const caption = (v: unknown) => (typeof v === 'string' && v.trim() ? ` ${v.trim()}` : '');
  switch (m.type) {
    case 'text':
      return { text: String(m.text?.body ?? '') };
    case 'button':
      return { text: String(m.button?.text ?? m.button?.payload ?? '') };
    case 'interactive':
      return { text: String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? m.interactive?.nfm_reply?.body ?? '') };
    case 'image':
      return { text: `[Customer sent a photo]${caption(m.image?.caption)}` };
    case 'video':
      return { text: `[Customer sent a video]${caption(m.video?.caption)}` };
    case 'audio':
      return { text: m.audio?.voice ? '[Customer sent a voice message]' : '[Customer sent an audio file]' };
    case 'document':
      return { text: `[Customer sent a document${m.document?.filename ? `: ${m.document.filename}` : ''}]${caption(m.document?.caption)}` };
    case 'sticker':
      return { text: '[Customer sent a sticker]' };
    case 'location': {
      const l = m.location ?? {};
      const where = [l.name, l.address].filter(Boolean).join(', ') || `${l.latitude}, ${l.longitude}`;
      return { text: `[Customer shared a location: ${where}]` };
    }
    case 'contacts':
      return { text: '[Customer shared a contact card]' };
    case 'order':
      return { text: '[Customer sent an order]' };
    case 'reaction': // an emoji on an earlier message, not a new message
    case 'system':
      return { text: '', skip: true };
    case 'unsupported':
      return { text: '[Customer sent something WhatsApp could not pass on]' };
    default:
      return { text: `[Customer sent ${m.type || 'an attachment'}]` };
  }
}

export function parseWhatsAppWebhook(body: any): ParsedWhatsAppEntry[] {
  if (!body || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return [];
  const out: ParsedWhatsAppEntry[] = [];
  for (const entry of body.entry) {
    for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
      const v = ch?.value;
      if (ch?.field !== 'messages' || !v?.metadata?.phone_number_id) continue;
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) names.set(String(c.wa_id), c.profile?.name ?? '');
      const events: InboundEvent[] = [];
      for (const m of v.messages ?? []) {
        const from = String(m.from ?? '');
        if (!from || !m.id) continue;
        const d = describe(m);
        if (d.skip || !d.text) continue;
        const media = m[m.type];
        events.push({
          kind: 'message',
          externalId: String(m.id),
          threadId: from,
          sender: { id: from, handle: `+${from}`, name: names.get(from) || undefined },
          text: d.text,
          receivedAt: new Date((Number(m.timestamp) || Date.now() / 1000) * 1000).toISOString(),
          payload: {
            type: m.type,
            attachments: media && typeof media === 'object' && media.id ? [{ type: m.type, id: String(media.id), mimeType: media.mime_type ?? null, voice: Boolean(media.voice) }] : undefined,
            replyTo: m.context?.id ?? null,
          },
        });
      }
      if (events.length) out.push({ phoneNumberId: String(v.metadata.phone_number_id), events });
    }
  }
  return out;
}

const META_DEVX_1P_APP_ID = '2202427980234937';

/** Subscribe our Meta app to this WhatsApp Business Account so Meta starts sending its messages here. */
async function subscribeWaba(ctx: Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>, wabaId: string): Promise<void> {
  await wa(ctx, `${wabaId}/subscribed_apps`, { method: 'POST' });
}

function isAppSubscribed(subs: any, ourAppId?: string): boolean {
  const entries: any[] = Array.isArray(subs?.data) ? subs.data : [];
  const ids = entries.map((e) => String(e?.whatsapp_business_api_data?.id ?? e?.id ?? '')).filter(Boolean);
  if (ourAppId) return ids.includes(ourAppId);
  return entries.some((e) => String(e?.whatsapp_business_api_data?.id ?? e?.id ?? '') !== META_DEVX_1P_APP_ID);
}

async function diagnoseWhatsApp(ctx: ActionContext): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  try {
    const info = await wa<any>(ctx, ctx.connection.accountId, { query: { fields: 'display_phone_number,verified_name,quality_rating,code_verification_status' } });
    steps.push({ key: 'account', title: 'Your WhatsApp number', status: 'ok', detail: `${info.verified_name || 'WhatsApp'} ${info.display_phone_number ? `(${info.display_phone_number})` : ''} is reachable and the access token works.`.replace(/\s+/g, ' ') });
    if (info.quality_rating === 'RED') steps.push({ key: 'quality', title: 'Number quality', status: 'warn', detail: 'WhatsApp rates this number’s quality as low (red), which can limit how many people you may message.', fix: 'Open WhatsApp Manager → Phone numbers and read the quality notes.' });
  } catch (e) {
    steps.push({ key: 'account', title: 'Access token', status: 'fail', detail: (e as Error).message, fix: 'Create a new access token (a System User token does not expire) in Meta for Developers → WhatsApp → API Setup, then connect again.' });
    return steps;
  }

  const waba = String(ctx.credentials.extra?.wabaId ?? '');
  if (!waba) {
    steps.push({
      key: 'subscription',
      title: 'Subscribed to your WhatsApp Business Account',
      status: 'warn',
      detail: 'Meta only sends messages for a number once your app is subscribed to its WhatsApp Business Account. AgentHive does not know the account ID yet, so it could not do this for you.',
      fix: 'Connect WhatsApp again and fill in **WhatsApp Business Account ID** (WhatsApp → API Setup, above the phone number). AgentHive then subscribes for you.',
    });
  } else {
    try {
      const ourAppId = ctx.settings.get('meta.app_id')?.trim();
      let subs = await wa<any>(ctx, `${waba}/subscribed_apps`);
      let subscribed = isAppSubscribed(subs, ourAppId);
      if (!subscribed) {
        try {
          await subscribeWaba(ctx, waba);
          subs = await wa<any>(ctx, `${waba}/subscribed_apps`);
          subscribed = isAppSubscribed(subs, ourAppId);
        } catch {
          /* report missing subscription below */
        }
      }
      ctx.saveMeta({ wabaSubscribed: subscribed });
      steps.push(
        subscribed
          ? { key: 'subscription', title: 'Subscribed to your WhatsApp Business Account', status: 'ok', detail: 'Your Meta app is subscribed, so Meta sends this number’s messages to AgentHive.' }
          : { key: 'subscription', title: 'Subscribed to your WhatsApp Business Account', status: 'fail', detail: 'Your Meta app is not subscribed to this WhatsApp Business Account, so Meta will not send any messages.', fix: 'Connect WhatsApp again (AgentHive subscribes when you connect), or in Meta: WhatsApp → Configuration, add the webhook field **messages**.' },
      );
    } catch (e) {
      steps.push({ key: 'subscription', title: 'Subscribed to your WhatsApp Business Account', status: 'warn', detail: `Could not read the subscription: ${(e as Error).message}`, fix: 'Check that the account ID is the WhatsApp Business Account ID (not the phone number ID) and that the token has the whatsapp_business_management permission.' });
    }
  }
  return steps;
}

export const whatsapp: ConnectorDef = {
  key: 'whatsapp',
  name: 'WhatsApp Business',
  category: 'Messaging',
  description: 'Answer customers on WhatsApp through the official WhatsApp Business Cloud API.',
  color: '#25D366',
  icon: 'MessageCircle',
  channel: true,

  token: {
    helpUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api/get-started',
    notes: [
      {
        tone: 'info',
        title: 'WhatsApp needs a webhook',
        body: 'Unlike Instagram and Telegram, WhatsApp only delivers messages to a public https address, so AgentHive must be reachable from the internet (see Settings, Server, for the callback URL to paste into Meta).',
      },
    ],
    instructions: [
      'In **developers.facebook.com** create (or open) an app and add the **WhatsApp** product.',
      'Open **WhatsApp → API Setup**. Copy the **Phone number ID** (a long number, not the phone number itself).',
      'For a quick test, press **Generate access token** on that page (it lasts 24 hours). For a permanent token create a **System User** in Meta Business Settings, give it the app and the **whatsapp_business_messaging** and **whatsapp_business_management** permissions and generate a token with no expiry.',
      'Also copy the **WhatsApp Business Account ID** (same page) and your **app secret** (App settings → Basic → App secret → Show). Paste all of them below.',
      'In **WhatsApp → Configuration** set the callback URL and verify token shown in AgentHive under Settings → Server, press **Verify and save**, and subscribe to the field **messages**.',
    ],
    troubleshooting: [
      { problem: 'Messages are not arriving in the Inbox', fix: 'Press **Test the connection** on the app. It checks, in order: the token, the subscription to your WhatsApp Business Account, that AgentHive has a public https address, that the Meta app secret is saved, and whether Meta has called AgentHive at all. The first line that is not a tick is the cause.' },
      { problem: 'The test token stopped working', fix: 'Temporary tokens expire after 24 hours. Create a System User token for a permanent one.' },
    ],
    fields: [
      { key: 'phoneNumberId', label: 'Phone number ID', placeholder: '1092837465…', help: 'WhatsApp → API Setup. A long number; it is not the phone number itself.' },
      { key: 'accessToken', label: 'Access token', secret: true, placeholder: 'EAAG…' },
      { key: 'wabaId', label: 'WhatsApp Business Account ID', placeholder: '2083746500…', optional: true, prominent: true, help: 'Also on WhatsApp → API Setup (Messaging account ID). AgentHive uses this to subscribe your app so Meta sends incoming messages here.' },
      { key: 'appSecret', label: 'Meta app secret', secret: true, optional: true, help: 'App settings → Basic → App secret → Show. Lets AgentHive check that messages really come from Meta. Not needed here if you saved it once in Settings → Server.' },
    ],
    verify: async (env, input) => {
      const phoneNumberId = (input.phoneNumberId || '').trim();
      const accessToken = (input.accessToken || '').trim();
      if (!/^\d{6,}$/.test(phoneNumberId)) throw new AppError(400, 'bad_request', 'The phone number ID should be a long number from WhatsApp → API Setup.');
      if (!accessToken) throw new AppError(400, 'bad_request', 'Paste your WhatsApp access token.');
      const info = await wa<any>({ fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken } }, phoneNumberId, {
        query: { fields: 'display_phone_number,verified_name,quality_rating' },
      });
      const extra: Record<string, string> = { phoneNumberId };
      if (input.appSecret?.trim()) extra.appSecret = input.appSecret.trim();
      const wabaId = (input.wabaId || '').trim();
      if (wabaId && !/^\d{6,}$/.test(wabaId)) throw new AppError(400, 'bad_request', 'The WhatsApp Business Account ID is a long number from WhatsApp → API Setup (it is not the phone number or the phone number ID).');
      if (wabaId) extra.wabaId = wabaId;
      return {
        credentials: { accessToken, extra },
        account: { id: phoneNumberId, name: `${info.verified_name || 'WhatsApp'} ${info.display_phone_number ? `(${info.display_phone_number})` : ''}`.trim(), meta: { display: info.display_phone_number } },
      };
    },
  },

  onConnect: async (ctx) => {
    const waba = String(ctx.credentials.extra?.wabaId ?? '');
    const hasSecret = Boolean(ctx.credentials.extra?.appSecret || ctx.settings.get('meta.app_secret'));
    const meta: Record<string, unknown> = { wabaSubscribed: false };
    const todo: string[] = [];
    if (waba) {
      try {
        await subscribeWaba(ctx, waba);
        meta.wabaSubscribed = true;
      } catch (e) {
        todo.push(`AgentHive could not subscribe to your WhatsApp Business Account (${(e as Error).message}).`);
      }
    } else {
      todo.push('Add the WhatsApp Business Account ID (reconnect) so AgentHive can subscribe, otherwise Meta may not send any messages.');
    }
    if (!hasSecret) todo.push('Add the Meta app secret (Settings → Server), otherwise every incoming message is rejected as unverified.');
    return { meta, notice: todo.length ? `Connected, but messages will not arrive yet. ${todo.join(' ')} Use “Test the connection” to check.` : 'Connected. Use “Test the connection” to confirm Meta can reach AgentHive, then send a WhatsApp message to this number.' };
  },

  diagnose: diagnoseWhatsApp,

  triggers: [
    {
      key: 'message',
      title: 'New message',
      description: 'Runs when a customer messages your WhatsApp number.',
      fields: [
        { name: 'text', description: 'Message text' },
        { name: 'sender.id', description: 'Customer phone number (digits)' },
        { name: 'sender.name', description: 'Customer profile name' },
        { name: 'conversationId', description: 'Inbox conversation id' },
      ],
    },
  ],

  actions: [
    {
      key: 'send_message',
      title: 'Send a message',
      description: 'Send a WhatsApp text message to a customer who wrote in the last 24 hours (recipient_id is their phone number with country code, digits only).',
      risk: 'external',
      params: S.object({ recipient_id: S.string('Customer phone number, digits only, with country code'), text: S.string('Message text') }, ['recipient_id', 'text']),
      summarize: (p) => `WhatsApp message to +${p.recipient_id}: “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const r = await wa<any>(ctx, `${ctx.connection.accountId}/messages`, {
          method: 'POST',
          json: { messaging_product: 'whatsapp', to: String(p.recipient_id).replace(/\D/g, ''), type: 'text', text: { body: String(p.text).slice(0, 4000), preview_url: true } },
        });
        return { sent: true, messageId: r.messages?.[0]?.id };
      },
    },
    {
      key: 'send_template',
      title: 'Send a template message',
      description: 'Send an approved WhatsApp template (required to start a conversation or reply after 24 hours).',
      risk: 'external',
      params: S.object(
        {
          recipient_id: S.string('Customer phone number, digits only'),
          template_name: S.string('Approved template name'),
          language: S.string('Template language code, e.g. en_US'),
          body_parameters: S.array({ type: 'string' }, 'Values for {{1}}, {{2}} … in the template body'),
        },
        ['recipient_id', 'template_name'],
      ),
      summarize: (p) => `WhatsApp template “${p.template_name}” to +${p.recipient_id}`,
      run: async (ctx, p) => {
        const params = Array.isArray(p.body_parameters) ? p.body_parameters.map((t: unknown) => ({ type: 'text', text: String(t) })) : [];
        const r = await wa<any>(ctx, `${ctx.connection.accountId}/messages`, {
          method: 'POST',
          json: {
            messaging_product: 'whatsapp',
            to: String(p.recipient_id).replace(/\D/g, ''),
            type: 'template',
            template: { name: p.template_name, language: { code: p.language || 'en_US' }, ...(params.length ? { components: [{ type: 'body', parameters: params }] } : {}) },
          },
        });
        return { sent: true, messageId: r.messages?.[0]?.id };
      },
    },
  ],
};
