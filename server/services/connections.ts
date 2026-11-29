import type { Config } from '../config.ts';
import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId, type SecretBox } from '../lib/crypto.ts';
import { AppError, badRequest, notFound } from '../lib/errors.ts';
import { isPrivateAddress } from '../lib/ssrf.ts';
import net from 'node:net';
import { UpstreamError, type Fetcher } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import { CONNECTORS, getConnector, OAUTH_FAMILIES } from '../connectors/registry.ts';
import {
  coerceParams,
  validateParams,
  type AccountInfo,
  type ActionContext,
  type CheckStep,
  type ConnectorDef,
  type ConnectorEnv,
  type Credentials,
} from '../connectors/types.ts';
import type { AuditService, Actor } from './audit.ts';
import type { NotificationService } from './notifications.ts';
import type { PlatformSettings } from './settings.ts';

export interface ConnectionRow {
  id: string;
  workspace_id: string;
  provider: string;
  label: string;
  external_account_id: string;
  external_account_name: string | null;
  auth_type: 'oauth2' | 'token';
  credentials_enc: string;
  scopes: string | null;
  status: 'connected' | 'error' | 'expired';
  status_detail: string | null;
  expires_at: string | null;
  meta_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

export interface ConnectionView {
  id: string;
  provider: string;
  label: string;
  accountId: string;
  accountName: string | null;
  authType: 'oauth2' | 'token';
  status: ConnectionRow['status'];
  statusDetail: string | null;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  meta: Record<string, unknown>;
}

/** Meta keys that are safe to show in the UI (never secrets). */
const SAFE_META = ['mode', 'authMode', 'facebookPageId', 'webhookSubscribed', 'username', 'accountType', 'picture', 'display', 'email', 'notice', 'lastWebhookAt', 'lastPollAt', 'pollError', 'callChannel', 'phoneNumber', 'voiceWebhookSet', 'style', 'voiceAgentId'];

/** Why Meta (or anyone on the internet) could not call this server, in words a business owner can act on. Null if the address looks fine. */
export function addressProblem(url: string | undefined): string | null {
  if (!url) return 'AgentHive does not know its own public address. Set APP_URL to the https address that people reach it on.';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `APP_URL (${url}) is not a valid web address.`;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || (net.isIP(host) && isPrivateAddress(host))) {
    return `AgentHive’s address is ${u.host}, which only works on this computer or your own network. Meta cannot reach it.`;
  }
  if (u.protocol !== 'https:') return `AgentHive’s address is ${u.protocol}//${u.host}. Meta only sends messages to https addresses.`;
  return null;
}

export class ConnectionService {
  /** How this server calls its own public address. Replaceable so that tests do not need a real domain. */
  selfFetch: typeof fetch = (input, init) => fetch(input, init);
  /** Lets connector actions use files made inside AgentHive (set once at start-up). */
  mediaFor?: (workspaceId: string) => import('../connectors/types.ts').MediaAccess;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: Config,
    private readonly settings: PlatformSettings,
    private readonly fetcher: Fetcher,
    private readonly log: Logger,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  env(): ConnectorEnv {
    return { fetch: this.fetcher, config: this.config, endpoints: this.config.endpoints, settings: this.settings, log: this.log, publicUrl: this.config.appUrl };
  }

  /* ----------------------------- catalog & views ----------------------------- */

  catalog() {
    return CONNECTORS.map((c) => {
      const oauthReady = Boolean(c.oauth && this.settings.get(c.oauth.platformKeys.id) && this.settings.get(c.oauth.platformKeys.secret));
      return {
        key: c.key,
        name: c.name,
        category: c.category,
        description: c.description,
        color: c.color,
        icon: c.icon,
        channel: Boolean(c.channel),
        connect: {
          oauth: c.oauth ? { family: c.oauth.family, ready: oauthReady, familyLabel: OAUTH_FAMILIES[c.oauth.family]?.label ?? c.oauth.family } : null,
          token: c.token ? { fields: c.token.fields, instructions: c.token.instructions, helpUrl: c.token.helpUrl ?? null, notes: c.token.notes ?? [], troubleshooting: c.token.troubleshooting ?? [] } : null,
        },
        actions: c.actions.map((a) => ({ key: a.key, title: a.title, description: a.description, risk: a.risk, params: a.params })),
        triggers: c.triggers,
      };
    });
  }

  private view(r: ConnectionRow): ConnectionView {
    const meta = parseJson<Record<string, unknown>>(r.meta_json, {});
    const safe: Record<string, unknown> = {};
    for (const k of SAFE_META) if (meta[k] !== undefined) safe[k] = meta[k];
    return {
      id: r.id,
      provider: r.provider,
      label: r.label,
      accountId: r.external_account_id,
      accountName: r.external_account_name,
      authType: r.auth_type,
      status: r.status,
      statusDetail: r.status_detail,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      meta: safe,
    };
  }

  list(workspaceId: string): ConnectionView[] {
    return this.db.all<ConnectionRow>('SELECT * FROM connections WHERE workspace_id = ? ORDER BY created_at', workspaceId).map((r) => this.view(r));
  }

  row(workspaceId: string, id: string): ConnectionRow {
    const r = this.db.get<ConnectionRow>('SELECT * FROM connections WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!r) throw notFound('App connection');
    return r;
  }

  rowById(id: string): ConnectionRow | undefined {
    return this.db.get<ConnectionRow>('SELECT * FROM connections WHERE id = ?', id);
  }

  getView(workspaceId: string, id: string): ConnectionView {
    return this.view(this.row(workspaceId, id));
  }

  meta(row: ConnectionRow): Record<string, any> {
    return parseJson<Record<string, any>>(row.meta_json, {});
  }

  credentials(row: ConnectionRow): Credentials {
    return this.box.decryptJson<Credentials>(row.credentials_enc, `conn:${row.id}`);
  }

  /** Providers whose webhooks are verified by app secrets: connection-specific one (if provided) or the platform secret. */
  appSecretCandidates(row: ConnectionRow, platformKey: 'meta.app_secret' = 'meta.app_secret'): string[] {
    const list: string[] = [];
    const own = this.credentials(row).extra?.appSecret;
    if (own) list.push(own);
    const platform = this.settings.get(platformKey);
    if (platform) list.push(platform);
    return list;
  }

  findByAccount(provider: string, externalAccountId: string): ConnectionRow[] {
    return this.db.all<ConnectionRow>('SELECT * FROM connections WHERE provider = ? AND external_account_id = ?', provider, externalAccountId);
  }

  /* -------------------------------- connecting -------------------------------- */

  private async persist(
    workspaceId: string,
    userId: string | null,
    def: ConnectorDef,
    authType: 'oauth2' | 'token',
    credentials: Credentials,
    account: AccountInfo,
    scopes: string[] | undefined,
    actor: Actor,
  ): Promise<{ connection: ConnectionView; notice?: string }> {
    const now = nowIso();
    const existing = this.db.get<ConnectionRow>(
      'SELECT * FROM connections WHERE workspace_id = ? AND provider = ? AND external_account_id = ?',
      workspaceId,
      def.key,
      account.id,
    );
    const id = existing?.id ?? newId('con');
    const baseMeta = existing ? this.meta(existing) : {};
    if (def.key === 'instagram') {
      delete baseMeta.authMode;
      delete baseMeta.facebookPageId;
    }
    Object.assign(baseMeta, account.meta ?? {});
    const label = `${def.name} · ${account.name}`;
    if (existing) {
      this.db.run(
        `UPDATE connections SET label=?, external_account_name=?, auth_type=?, credentials_enc=?, scopes=?, status='connected', status_detail=NULL,
         expires_at=?, meta_json=?, updated_at=? WHERE id=?`,
        label,
        account.name,
        authType,
        this.box.encryptJson(credentials, `conn:${id}`),
        scopes?.join(' ') ?? null,
        credentials.expiresAt ?? null,
        toJson(baseMeta),
        now,
        id,
      );
    } else {
      this.db.run(
        `INSERT INTO connections (id, workspace_id, provider, label, external_account_id, external_account_name, auth_type, credentials_enc, scopes, status, expires_at, meta_json, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,'connected',?,?,?,?,?)`,
        id,
        workspaceId,
        def.key,
        label,
        account.id,
        account.name,
        authType,
        this.box.encryptJson(credentials, `conn:${id}`),
        scopes?.join(' ') ?? null,
        credentials.expiresAt ?? null,
        toJson(baseMeta),
        userId,
        now,
        now,
      );
    }
    let notice: string | undefined;
    if (def.onConnect) {
      try {
        const row = this.row(workspaceId, id);
        const out = await def.onConnect(this.ctxFor(row, credentials));
        if (out?.meta) this.patchMeta(id, out.meta);
        notice = out?.notice;
        if (notice) this.patchMeta(id, { notice });
      } catch (e) {
        notice = `Connected, but the follow-up setup failed: ${(e as Error).message}`;
        this.patchMeta(id, { notice });
        this.log.warn('connector onConnect failed', { provider: def.key, error: (e as Error).message });
      }
    }
    this.audit.log({
      workspaceId,
      actor,
      action: existing ? 'app.reconnected' : 'app.connected',
      target: { type: 'connection', id },
      detail: { provider: def.key, account: account.name, method: authType },
    });
    return { connection: this.getView(workspaceId, id), notice };
  }

  async connectWithToken(workspaceId: string, userId: string, provider: string, fields: Record<string, string>, actor: Actor) {
    const def = getConnector(provider);
    if (!def) throw notFound('App');
    if (!def.token) throw badRequest(`${def.name} connects with a one-click sign-in, not a token.`);
    for (const f of def.token.fields) {
      if (!f.optional && !String(fields[f.key] ?? '').trim()) throw badRequest(`Please fill in “${f.label}”.`);
    }
    let verified;
    try {
      verified = await def.token.verify(this.env(), fields);
    } catch (e) {
      if (e instanceof UpstreamError) {
        if (e.isAuth) throw badRequest(`${def.name} rejected those credentials. Double-check them and try again.`);
        throw new AppError(502, 'upstream_error', `Could not reach ${def.name}: ${e.message}`);
      }
      // A 401 here means "your token is wrong", never "you are signed out of AgentHive".
      if (e instanceof AppError && e.status === 401) throw new AppError(400, 'invalid_credentials', e.message);
      throw e;
    }
    return this.persist(workspaceId, userId, def, 'token', verified.credentials, verified.account, undefined, actor);
  }

  async saveOAuthConnection(workspaceId: string, userId: string, provider: string, result: { credentials: Credentials; account: AccountInfo }, scopes: string[], actor: Actor) {
    const def = getConnector(provider);
    if (!def) throw notFound('App');
    return this.persist(workspaceId, userId, def, 'oauth2', result.credentials, result.account, scopes, actor);
  }

  async disconnect(workspaceId: string, id: string, actor: Actor): Promise<void> {
    const row = this.row(workspaceId, id);
    const def = getConnector(row.provider);
    if (def?.onDisconnect) {
      try {
        await def.onDisconnect(this.ctxFor(row, this.credentials(row)));
      } catch (e) {
        this.log.warn('connector onDisconnect failed', { provider: row.provider, error: (e as Error).message });
      }
    }
    this.rememberAppOfRemovedConnection(workspaceId, id, row.provider);
    this.db.run('DELETE FROM connections WHERE id = ? AND workspace_id = ?', id, workspaceId);
    this.audit.log({ workspaceId, actor, action: 'app.disconnected', target: { type: 'connection', id }, detail: { provider: row.provider, account: row.external_account_name } });
  }

  /**
   * Once a connection is gone, nothing says which app it belonged to. Workflows that listened to it keep that fact
   * (`connectionProvider`), so that when the same app is connected again they can follow it, and never follow another app.
   */
  private rememberAppOfRemovedConnection(workspaceId: string, connectionId: string, provider: string): void {
    const rows = this.db.all<{ id: string; trigger_config_json: string }>(
      `SELECT id, trigger_config_json FROM automations WHERE workspace_id = ? AND trigger_type = 'trigger.app_event' AND trigger_config_json LIKE ?`,
      workspaceId,
      `%${connectionId}%`,
    );
    for (const a of rows) {
      const cfg = parseJson<Record<string, unknown>>(a.trigger_config_json, {});
      if (cfg.connectionId !== connectionId) continue;
      this.db.run('UPDATE automations SET trigger_config_json = ? WHERE id = ?', toJson({ ...cfg, connectionProvider: provider }), a.id);
    }
  }

  /**
   * "Test the connection": checks each thing that has to be true for the app to work and says what to do about
   * anything that is not. Falls back to one harmless read for apps without a deeper check.
   */
  async diagnose(workspaceId: string, id: string): Promise<{ ok: boolean; note: string; steps: CheckStep[] | null }> {
    const row = this.row(workspaceId, id);
    const def = getConnector(row.provider);
    if (!def?.diagnose) return { ok: true, note: '', steps: null };
    let steps: CheckStep[];
    try {
      steps = await this.withContext(id, (ctx) => def.diagnose!(ctx));
    } catch (e) {
      steps = [{ key: 'connection', title: `${def.name} connection`, status: 'fail', detail: e instanceof Error ? e.message : 'The check could not run.', fix: `Connect ${def.name} again from the Apps page.` }];
    }
    if (def.channel) {
      const last = this.db.get<{ at: string }>(
        `SELECT m.created_at AS at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.connection_id = ? AND m.direction = 'in' ORDER BY m.created_at DESC LIMIT 1`,
        id,
      );
      steps.push(
        last
          ? { key: 'received', title: 'Messages received', status: 'ok', detail: `The last customer message arrived ${last.at.replace('T', ' ').slice(0, 16)} UTC.` }
          : { key: 'received', title: 'Messages received', status: 'info', detail: `Nothing has arrived yet. Send a message to this ${def.name} account from a different account to see the whole flow work.` },
      );
    }
    if (row.provider === 'whatsapp' || row.provider === 'instagram') steps.push(...(await this.deliveryChecks(row, row.provider === 'whatsapp')));
    if (row.provider === 'twilio' || row.provider === 'voiceline') steps.push(...this.voiceChecks(row));
    const bad = steps.find((s) => s.status === 'fail');
    const warn = steps.find((s) => s.status === 'warn');
    return { ok: !bad, note: bad ? `${bad.title}: ${bad.detail}` : warn ? `Working, with one thing to look at: ${warn.detail}` : 'Everything checks out.', steps };
  }

  /** What has to be true on our side for a phone line to answer: a public address, an AI key, an employee who answers, and that employee allowed to take calls. */
  private voiceChecks(row: ConnectionRow): CheckStep[] {
    const steps: CheckStep[] = [];
    const problem = addressProblem(this.config.appUrl);
    steps.push(
      problem
        ? { key: 'address', title: 'Public https address', status: 'fail', detail: problem.replace('Meta cannot reach it.', 'Your phone provider cannot reach it.').replace('Meta only sends messages to https addresses.', 'Phone providers only call https addresses.'), fix: 'Run AgentHive on a server with a domain and https, or start a tunnel such as `cloudflared tunnel --url http://localhost:3000`, set `APP_URL` to the https address and restart.' }
        : { key: 'address', title: 'Public https address', status: 'ok', detail: `${this.config.appUrl} is a public https address.` },
    );
    const ws = this.db.get<{ gemini_key_enc: string | null }>('SELECT gemini_key_enc FROM workspaces WHERE id = ?', row.workspace_id);
    steps.push(
      ws?.gemini_key_enc || this.config.gemini.apiKey
        ? { key: 'ai', title: 'Gemini API key', status: 'ok', detail: 'A Gemini key is available for the live voice.' }
        : { key: 'ai', title: 'Gemini API key', status: 'fail', detail: 'No Gemini API key is saved, so the AI cannot speak.', fix: 'Add one in Settings → AI. Keys starting with AQ. and AIza both work.' },
    );
    const agentId = this.meta(row).voiceAgentId as string | undefined;
    const agent = agentId ? this.db.get<{ name: string; status: string }>('SELECT name, status FROM agents WHERE id = ?', agentId) : undefined;
    if (!agent) {
      steps.push({ key: 'agent', title: 'AI employee on this line', status: 'fail', detail: 'No AI employee answers this line yet.', fix: 'Open Team, pick an AI employee, open the Voice tab and choose this line.' });
    } else {
      const v = this.db.get<{ enabled: number }>('SELECT enabled FROM agent_voice WHERE agent_id = ?', agentId);
      steps.push(
        v?.enabled && agent.status !== 'paused'
          ? { key: 'agent', title: 'AI employee on this line', status: 'ok', detail: `${agent.name} answers calls on this line.` }
          : { key: 'agent', title: 'AI employee on this line', status: 'fail', detail: agent.status === 'paused' ? `${agent.name} is paused.` : `${agent.name} is chosen for this line, but “Answer calls” is off.`, fix: `Open Team → ${agent.name} → Voice and turn on “Answer calls”.` },
      );
    }
    const last = this.db.get<{ started_at: string; status: string }>('SELECT started_at, status FROM voice_calls WHERE connection_id = ? ORDER BY started_at DESC LIMIT 1', row.id);
    steps.push(
      last
        ? { key: 'received', title: 'Calls received', status: last.status === 'failed' ? 'warn' : 'ok', detail: `The last call arrived ${last.started_at.replace('T', ' ').slice(0, 16)} UTC and ${last.status === 'completed' ? 'was answered' : `ended as “${last.status}”`}.` }
        : { key: 'received', title: 'Calls received', status: 'info', detail: 'No call has arrived yet. Call the number from another phone to test it.' },
    );
    return steps;
  }

  /**
   * Can Meta's messages reach this server, and are they being accepted? For WhatsApp this is the only route in, so a
   * problem is a failure; Instagram also polls, so the same problem is only a note.
   */
  private async deliveryChecks(row: ConnectionRow, required: boolean): Promise<CheckStep[]> {
    const steps: CheckStep[] = [];
    const bad = required ? 'fail' : 'info';
    const name = row.provider === 'whatsapp' ? 'WhatsApp' : 'Instagram';
    const base = this.config.appUrl;
    const callback = `${(base ?? '').replace(/\/+$/, '')}/webhooks/${row.provider}`;

    // 1. Is there a public https address at all, and does it answer?
    const problem = addressProblem(base);
    if (problem) {
      steps.push({
        key: 'address',
        title: 'Public https address',
        status: bad,
        detail: required ? problem : `${problem} That is fine for Instagram, because AgentHive checks for new messages itself.`,
        fix: required
          ? 'Run AgentHive on a server with a domain and https (see the README), or start a tunnel such as `cloudflared tunnel --url http://localhost:3000`, set `APP_URL` to the https address it prints and restart. Then use that address as the callback URL in Meta.'
          : undefined,
      });
    } else {
      try {
        const token = encodeURIComponent(this.settings.metaVerifyToken());
        const res = await this.selfFetch(`${callback}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=agenthive-check`, { signal: AbortSignal.timeout(7000) });
        const body = (await res.text()).trim();
        steps.push(
          res.ok && body === 'agenthive-check'
            ? { key: 'address', title: 'Public https address', status: 'ok', detail: `${callback} answers correctly, so Meta can reach it.` }
            : { key: 'address', title: 'Public https address', status: bad, detail: `${callback} answered with ${res.status}, not the expected reply.`, fix: 'Check that your reverse proxy forwards /webhooks/* to AgentHive without changing the body, and that APP_URL is exactly the address you use.' },
        );
      } catch (e) {
        steps.push({ key: 'address', title: 'Public https address', status: bad, detail: `AgentHive could not open ${callback} (${(e as Error).message}).`, fix: 'Check DNS, the https certificate and your reverse proxy or tunnel.' });
      }
    }

    // 2. Can the signature be checked?
    const hasSecret = this.appSecretCandidates(row).length > 0;
    steps.push(
      hasSecret
        ? { key: 'secret', title: 'Meta app secret', status: 'ok', detail: 'Saved. AgentHive uses it to check that incoming messages really come from Meta.' }
        : {
            key: 'secret',
            title: 'Meta app secret',
            status: bad,
            detail: required ? 'Not saved. Every message Meta sends is rejected because it cannot be verified as genuine.' : 'Not saved. Only needed for instant delivery through a webhook; polling does not need it.',
            fix: 'In Meta for Developers: App settings → Basic → App secret → Show. Paste it into **Settings → Server** (Meta app secret), or reconnect and fill in the field under More options.',
          },
    );

    // 3. What has actually happened when Meta called?
    const since = row.created_at;
    const lastOk = this.db.get<{ created_at: string; detail: string | null }>(
      `SELECT created_at, detail FROM webhook_events WHERE provider = ? AND ok = 1 AND kind = 'delivery' AND (workspace_id = ? OR workspace_id IS NULL) AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
      row.provider,
      row.workspace_id,
      since,
    );
    const lastBad = this.db.get<{ created_at: string; detail: string | null }>(
      `SELECT created_at, detail FROM webhook_events WHERE provider = ? AND ok = 0 AND kind = 'delivery' AND (workspace_id = ? OR workspace_id IS NULL) AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
      row.provider,
      row.workspace_id,
      since,
    );
    const handshake = this.db.get<{ created_at: string }>(`SELECT created_at FROM webhook_events WHERE provider = 'meta' AND kind = 'handshake' AND ok = 1 ORDER BY created_at DESC LIMIT 1`);
    if (lastBad && (!lastOk || lastBad.created_at > lastOk.created_at)) {
      steps.push({ key: 'webhook', title: `Messages from ${name}`, status: bad === 'fail' ? 'fail' : 'warn', detail: `${name} did call AgentHive, but the message was refused: ${lastBad.detail ?? 'unknown reason'}`, fix: hasSecret ? 'Compare the saved app secret with the one in Meta, then send another message.' : 'Save the Meta app secret (see above), then send another message.' });
    } else if (lastOk) {
      steps.push({ key: 'webhook', title: `Messages from ${name}`, status: 'ok', detail: `${name} last delivered something to AgentHive at ${lastOk.created_at.replace('T', ' ').slice(0, 16)} UTC.` });
    } else {
      steps.push({
        key: 'webhook',
        title: `Messages from ${name}`,
        status: required ? 'warn' : 'info',
        detail: handshake
          ? `Meta has verified the callback URL, but ${name} has not delivered a message yet. Send one from another account.`
          : `Meta has never called AgentHive${required ? '' : ' (not needed: messages are fetched by AgentHive)'}.`,
        fix: required && !handshake ? `In Meta → ${name === 'WhatsApp' ? 'WhatsApp → Configuration' : 'Instagram → API setup → Configure webhooks'}: Callback URL **${callback}**, Verify token **${this.settings.metaVerifyToken()}**, press Verify and save, then subscribe to **messages**.` : undefined,
      });
    }
    return steps;
  }

  /**
   * One line per connected messaging app for the top of the Inbox: is it receiving, waiting for a first message, or
   * stuck on something the owner can fix. Cheap (no calls to Meta); the full checklist lives behind "Test the connection".
   */
  channelHealth(workspaceId: string) {
    const rows = this.db.all<ConnectionRow>(`SELECT * FROM connections WHERE workspace_id = ? AND status = 'connected' ORDER BY created_at`, workspaceId);
    const out: { id: string; provider: string; name: string; mode: 'webhook' | 'polling'; state: 'receiving' | 'waiting' | 'problem'; headline: string; detail: string; lastInboundAt: string | null }[] = [];
    for (const row of rows) {
      const def = getConnector(row.provider);
      if (!def?.channel) continue;
      const meta = this.meta(row);
      const last = this.db.get<{ at: string }>(`SELECT m.created_at AS at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.connection_id = ? AND m.direction = 'in' ORDER BY m.created_at DESC LIMIT 1`, row.id);
      const label = row.external_account_name ?? def.name;
      const base = { id: row.id, provider: row.provider, name: label, lastInboundAt: last?.at ?? null };
      const hasSecret = this.appSecretCandidates(row).length > 0;
      const lastBad = this.db.get<{ created_at: string; detail: string | null }>(`SELECT created_at, detail FROM webhook_events WHERE provider = ? AND ok = 0 AND kind = 'delivery' AND workspace_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`, row.provider, workspaceId, row.created_at);
      const lastOk = this.db.get<{ created_at: string }>(`SELECT created_at FROM webhook_events WHERE provider = ? AND ok = 1 AND kind = 'delivery' AND workspace_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`, row.provider, workspaceId, row.created_at);
      const rejected = lastBad && (!lastOk || lastBad.created_at > lastOk.created_at) ? lastBad : null;

      if (row.provider === 'whatsapp') {
        const addr = addressProblem(this.config.appUrl);
        if (rejected) out.push({ ...base, mode: 'webhook', state: 'problem', headline: 'WhatsApp messages are being refused', detail: rejected.detail ?? 'AgentHive refused a message from WhatsApp.' });
        else if (!hasSecret) out.push({ ...base, mode: 'webhook', state: 'problem', headline: 'Meta app secret missing', detail: 'WhatsApp messages cannot be checked as genuine, so they are rejected. Add the app secret in Settings → Server.' });
        else if (!last && addr) out.push({ ...base, mode: 'webhook', state: 'problem', headline: 'WhatsApp cannot reach AgentHive yet', detail: addr });
        else if (!last && !meta.wabaSubscribed) out.push({ ...base, mode: 'webhook', state: 'problem', headline: 'Not subscribed to your WhatsApp Business Account', detail: 'Reconnect WhatsApp and add the Business Account ID so Meta sends messages here.' });
        else if (!last) out.push({ ...base, mode: 'webhook', state: 'waiting', headline: 'Ready for the first WhatsApp message', detail: 'Send a message to the number from another phone. If nothing shows up, press Test the connection.' });
        else out.push({ ...base, mode: 'webhook', state: 'receiving', headline: 'Receiving WhatsApp messages', detail: `Last message ${last.at.replace('T', ' ').slice(0, 16)} UTC.` });
        continue;
      }
      if (row.provider === 'instagram') {
        const webhookAlive = Date.now() - (Number(meta.lastWebhookAt) || 0) < 10 * 60_000;
        const pollError = String(meta.pollError ?? '');
        if (rejected && !webhookAlive && !pollError) out.push({ ...base, mode: 'polling', state: last ? 'receiving' : 'waiting', headline: last ? 'Receiving Instagram messages' : 'Ready for the first Instagram message', detail: last ? `Fetching new messages every few seconds. (Meta’s instant delivery is refused: ${rejected.detail})` : 'AgentHive fetches new messages every few seconds. Send a DM from another account to try it.' });
        else if (pollError && !webhookAlive) out.push({ ...base, mode: 'polling', state: 'problem', headline: 'Instagram is not letting AgentHive read messages', detail: pollError });
        else if (!last) out.push({ ...base, mode: webhookAlive ? 'webhook' : 'polling', state: 'waiting', headline: 'Ready for the first Instagram message', detail: webhookAlive ? 'Meta is delivering instantly. Send a DM from another account to try it.' : 'AgentHive fetches new messages every few seconds. Send a DM from another account to try it.' });
        else out.push({ ...base, mode: webhookAlive ? 'webhook' : 'polling', state: 'receiving', headline: 'Receiving Instagram messages', detail: `Last message ${last.at.replace('T', ' ').slice(0, 16)} UTC.` });
        continue;
      }
      out.push({ ...base, mode: 'polling', state: last ? 'receiving' : 'waiting', headline: last ? `Receiving ${def.name} messages` : `Ready for the first ${def.name} message`, detail: last ? `Last message ${last.at.replace('T', ' ').slice(0, 16)} UTC.` : `Send a message to this ${def.name} account to see it here.` });
    }
    return out;
  }

  /* ---------------------------- running connector code ---------------------------- */

  private patchMeta(id: string, patch: Record<string, unknown>): void {
    const r = this.rowById(id);
    if (!r) return;
    this.db.run('UPDATE connections SET meta_json = ?, updated_at = ? WHERE id = ?', toJson({ ...this.meta(r), ...patch }), nowIso(), id);
  }

  setMeta(id: string, patch: Record<string, unknown>): void {
    this.patchMeta(id, patch);
  }

  private ctxFor(row: ConnectionRow, credentials: Credentials): ActionContext {
    return {
      ...this.env(),
      credentials,
      media: this.mediaFor?.(row.workspace_id),
      connection: {
        id: row.id,
        workspaceId: row.workspace_id,
        provider: row.provider,
        accountId: row.external_account_id,
        accountName: row.external_account_name ?? row.external_account_id,
        meta: this.meta(row),
      },
      saveMeta: (patch) => this.patchMeta(row.id, patch),
    };
  }

  private markStatus(row: ConnectionRow, status: ConnectionRow['status'], detail: string | null) {
    this.db.run('UPDATE connections SET status = ?, status_detail = ?, updated_at = ? WHERE id = ?', status, detail, nowIso(), row.id);
    if (status !== 'connected') {
      this.notifications.create({
        workspaceId: row.workspace_id,
        kind: 'connection',
        title: `${row.label} needs to be reconnected`,
        body: detail ?? 'The connection stopped working.',
        link: '/apps',
        dedupe: true,
      });
    }
  }

  private async refreshCredentials(row: ConnectionRow, creds: Credentials): Promise<Credentials | null> {
    const def = getConnector(row.provider);
    if (!def?.oauth?.refresh && !def?.renewSession) return null;
    try {
      let fresh: Credentials;
      if (def.oauth?.refresh) {
        const id = this.settings.get(def.oauth.platformKeys.id) ?? '';
        const secret = this.settings.get(def.oauth.platformKeys.secret) ?? '';
        fresh = await def.oauth.refresh({ env: this.env(), clientId: id, clientSecret: secret, credentials: creds });
      } else fresh = await def.renewSession!({ env: this.env(), credentials: creds });
      this.db.run('UPDATE connections SET credentials_enc = ?, expires_at = ?, updated_at = ? WHERE id = ?', this.box.encryptJson(fresh, `conn:${row.id}`), fresh.expiresAt ?? null, nowIso(), row.id);
      return fresh;
    } catch (e) {
      this.log.warn('token refresh failed', { provider: row.provider, connection: row.id, error: (e as Error).message });
      return null;
    }
  }

  /** Runs fn with a ready-to-use context. Refreshes expiring tokens and retries once on auth failures. */
  async withContext<T>(connectionId: string, fn: (ctx: ActionContext) => Promise<T>): Promise<T> {
    const row = this.rowById(connectionId);
    if (!row) throw notFound('App connection');
    let creds = this.credentials(row);
    if (creds.expiresAt && new Date(creds.expiresAt).getTime() - Date.now() < 60_000) {
      const fresh = await this.refreshCredentials(row, creds);
      if (fresh) creds = fresh;
    }
    const attempt = async (c: Credentials) => fn(this.ctxFor(this.rowById(connectionId) ?? row, c));
    try {
      const out = await attempt(creds);
      if (row.status !== 'connected') this.markStatus(row, 'connected', null);
      return out;
    } catch (e) {
      const authFail =
        (e instanceof UpstreamError && e.isAuth) || (e instanceof AppError && (e.status === 401 || /_token_invalid$/.test(e.code)));
      if (!authFail) throw e;
      const fresh = await this.refreshCredentials(row, creds);
      if (fresh) {
        try {
          return await attempt(fresh);
        } catch (e2) {
          if (!(e2 instanceof AppError && e2.status === 401) && !(e2 instanceof UpstreamError && e2.isAuth)) throw e2;
        }
      }
      this.markStatus(row, 'expired', `${row.provider} rejected the saved access. Reconnect the app to continue.`);
      throw new AppError(401, 'connection_expired', `${row.label} needs to be reconnected (the access was revoked or expired).`);
    }
  }

  actionDef(provider: string, actionKey: string) {
    const def = getConnector(provider);
    const action = def?.actions.find((a) => a.key === actionKey);
    if (!def || !action) throw notFound(`Action “${provider}.${actionKey}”`);
    return { def, action };
  }

  /** Executes a connector action. Policy/approval is the caller's job; this validates input and records usage. */
  async runAction(connectionId: string, actionKey: string, rawParams: Record<string, unknown>): Promise<unknown> {
    const row = this.rowById(connectionId);
    if (!row) throw notFound('App connection');
    const { action } = this.actionDef(row.provider, actionKey);
    const params = coerceParams(action.params, rawParams ?? {});
    const problem = validateParams(action.params, params);
    if (problem) throw badRequest(problem);
    const result = await this.withContext(connectionId, (ctx) => action.run(ctx, params));
    this.db.run('UPDATE connections SET last_used_at = ? WHERE id = ?', nowIso(), connectionId);
    return result;
  }

  /** Renew long-lived tokens that expire soon (Instagram tokens last 60 days and can be refreshed). */
  async refreshDueTokens(): Promise<number> {
    const soon = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
    const rows = this.db.all<ConnectionRow>(`SELECT * FROM connections WHERE provider = 'instagram' AND expires_at IS NOT NULL AND expires_at < ? AND status = 'connected'`, soon);
    let n = 0;
    for (const r of rows) {
      const fresh = await this.refreshCredentials(r, this.credentials(r));
      if (fresh) n++;
      else this.markStatus(r, 'expired', 'Instagram access could not be renewed automatically. Reconnect to keep replying to customers.');
    }
    return n;
  }
}
