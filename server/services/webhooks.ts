import { type Db, nowIso } from '../db/index.ts';
import type { Config } from '../config.ts';
import { hmacSha256Hex, newId, safeEqual } from '../lib/crypto.ts';
import type { Logger } from '../lib/logger.ts';
import { parseInstagramWebhook } from '../connectors/instagram.ts';
import { parseTelegramUpdate } from '../connectors/telegram.ts';
import { parseWhatsAppWebhook } from '../connectors/whatsapp.ts';
import type { InboundEvent } from '../connectors/types.ts';
import type { ConnectionRow, ConnectionService } from './connections.ts';
import type { InboxService } from './inbox.ts';
import type { AutomationService } from './automations/service.ts';
import type { PlatformSettings } from './settings.ts';

export interface WebhookOutcome {
  status: number;
  ok: boolean;
  processed: number;
  reason?: string;
}

/**
 * Receives events from the outside world (Instagram, WhatsApp, Telegram) and turns them into
 * Inbox messages and automation triggers. Every request is authenticated:
 *  - Meta (Instagram/WhatsApp): HMAC-SHA256 signature over the raw body using the app secret
 *  - Telegram: the secret token we registered with setWebhook
 */
export type MessageInterceptor = (conn: ConnectionRow, ev: InboundEvent) => boolean | Promise<boolean>;

export class WebhookService {
  private interceptors: MessageInterceptor[] = [];

  /** Messages an interceptor claims (returns true) never reach the Inbox, for example a one-time linking code. */
  intercept(fn: MessageInterceptor): void {
    this.interceptors.push(fn);
  }

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly settings: PlatformSettings,
    private readonly connections: ConnectionService,
    private readonly inbox: InboxService,
    private readonly automations: AutomationService,
    private readonly log: Logger,
  ) {}

  /* --------------------------------- bookkeeping --------------------------------- */

  private record(provider: string, kind: string, ok: boolean, workspaceId: string | null, detail?: string): void {
    try {
      this.db.run('INSERT INTO webhook_events (id, provider, kind, ok, workspace_id, detail, created_at) VALUES (?,?,?,?,?,?,?)', newId('whe'), provider, kind, ok ? 1 : 0, workspaceId, detail?.slice(0, 500) ?? null, nowIso());
    } catch (e) {
      this.log.warn('could not record webhook event', { error: (e as Error).message });
    }
  }

  recentEvents(limit = 30) {
    return this.db
      .all<{ provider: string; kind: string; ok: number; detail: string | null; created_at: string }>('SELECT provider, kind, ok, detail, created_at FROM webhook_events ORDER BY created_at DESC LIMIT ?', limit)
      .map((e) => ({ provider: e.provider, kind: e.kind, ok: Boolean(e.ok), detail: e.detail, at: e.created_at }));
  }

  /** What an admin needs to see to know whether inbound messages can reach the app. */
  health(requestBase: string) {
    const base = (this.config.appUrl ?? requestBase).replace(/\/+$/, '');
    const last = (provider: string, ok: boolean) =>
      this.db.get<{ created_at: string; detail: string | null }>('SELECT created_at, detail FROM webhook_events WHERE provider = ? AND ok = ? ORDER BY created_at DESC LIMIT 1', provider, ok ? 1 : 0);
    const mk = (provider: string) => ({ lastOkAt: last(provider, true)?.created_at ?? null, lastError: last(provider, false) ? { at: last(provider, false)!.created_at, detail: last(provider, false)!.detail } : null });
    return {
      publicUrl: base,
      https: base.startsWith('https://'),
      metaVerifyToken: this.settings.metaVerifyToken(),
      metaAppSecretConfigured: Boolean(this.settings.get('meta.app_secret')),
      instagramCallbackUrl: `${base}/webhooks/instagram`,
      whatsappCallbackUrl: `${base}/webhooks/whatsapp`,
      instagram: mk('instagram'),
      whatsapp: mk('whatsapp'),
      telegram: mk('telegram'),
    };
  }

  /* ---------------------------------- Meta ---------------------------------- */

  /** Handles Meta's GET handshake. Returns the challenge to echo, or null if the token is wrong. */
  verifyHandshake(query: Record<string, unknown>): string | null {
    if (query['hub.mode'] !== 'subscribe') return null;
    const given = String(query['hub.verify_token'] ?? '');
    const expected = this.settings.metaVerifyToken();
    if (!given || !safeEqual(given, expected)) {
      this.record('meta', 'handshake', false, null, 'wrong verify token');
      return null;
    }
    this.record('meta', 'handshake', true, null, 'verified');
    return String(query['hub.challenge'] ?? '');
  }

  private signatureOk(raw: Buffer, header: string | undefined, secrets: string[]): boolean {
    const m = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '');
    if (!m) return false;
    const given = m[1].toLowerCase();
    return secrets.some((s) => safeEqual(hmacSha256Hex(s, raw), given));
  }

  async handleMeta(provider: 'instagram' | 'whatsapp', raw: Buffer, signature: string | undefined): Promise<WebhookOutcome> {
    let body: any;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      this.record(provider, 'delivery', false, null, 'body is not JSON');
      return { status: 400, ok: false, processed: 0, reason: 'Invalid JSON' };
    }

    // Collect the connections this payload claims to be for; their secrets are the candidates for the signature.
    const targets: { conn: ConnectionRow; events: InboundEvent[]; echoes: any[] }[] = [];
    const entries = provider === 'instagram' ? parseInstagramWebhook(body) : parseWhatsAppWebhook(body);
    const accountIds = new Set<string>();
    for (const e of entries as any[]) accountIds.add(provider === 'instagram' ? e.accountId : e.phoneNumberId);
    // Also look at raw entry ids so that signature failures can be attributed even when nothing parses (e.g. read receipts).
    for (const e of Array.isArray(body?.entry) ? body.entry : []) if (e?.id) accountIds.add(String(e.id));

    const platform = this.settings.get('meta.app_secret');
    // A signature only vouches for the account whose own app secret (or the server-wide one) produced it. Using one
    // valid signature to vouch for every account named in the body would let anyone with their own Meta app send
    // messages "from customers" into somebody else's inbox, so each entry is checked against its own account's secrets.
    const secretsFor = (accountId: string): string[] => {
      const list = new Set<string>();
      if (platform) list.add(platform);
      for (const c of this.connections.findByAccount(provider, accountId)) for (const s of this.connections.appSecretCandidates(c)) list.add(s);
      return [...list];
    };
    // The workspace a rejected delivery belongs to (if its account is connected here), so that the Inbox can explain it.
    let attributedTo: string | null = null;
    for (const id of accountIds) {
      for (const c of this.connections.findByAccount(provider, id)) {
        attributedTo ??= c.workspace_id;
      }
    }
    const everySecret = new Set<string>(platform ? [platform] : []);
    for (const id of accountIds) for (const s of secretsFor(id)) everySecret.add(s);

    if (everySecret.size === 0) {
      this.record(provider, 'delivery', false, attributedTo, `${provider === 'whatsapp' ? 'WhatsApp' : 'Instagram'} sent a message, but it was rejected because no Meta app secret is saved, so it cannot be checked as genuine. Add the app secret in Settings → Server, or in the connect form under More options.`);
      return { status: 401, ok: false, processed: 0, reason: 'No app secret configured' };
    }
    const entryAccount = (e: any): string => String(provider === 'instagram' ? e.accountId : e.phoneNumberId);
    const genuine = (entries as any[]).filter((e) => this.signatureOk(raw, signature, secretsFor(entryAccount(e))));
    // Entries that parse into nothing (read receipts and the like) are still vouched for by the raw entry ids.
    const rawIds = (Array.isArray(body?.entry) ? body.entry : []).map((e: any) => String(e?.id ?? '')).filter(Boolean);
    const anyRawOk = rawIds.some((id: string) => this.signatureOk(raw, signature, secretsFor(id)));
    if (!genuine.length && !anyRawOk) {
      this.record(provider, 'delivery', false, attributedTo, `A ${provider === 'whatsapp' ? 'WhatsApp' : 'Instagram'} message was rejected: its signature does not match the app secret saved here. Copy the app secret again from your Meta app (App settings → Basic → App secret → Show).`);
      return { status: 401, ok: false, processed: 0, reason: 'Bad signature' };
    }
    const dropped = (entries as any[]).length - genuine.length;
    if (dropped > 0) this.record(provider, 'delivery', false, attributedTo, `${dropped} item(s) in a delivery were ignored because their signature did not match the account they claimed to be for.`);

    let processed = 0;
    let unmatched = 0;
    for (const entry of genuine) {
      const accountId: string = entryAccount(entry);
      const conns = this.connections.findByAccount(provider, accountId);
      if (!conns.length) {
        unmatched++;
        continue;
      }
      for (const conn of conns) {
        targets.push({ conn, events: entry.events ?? [], echoes: entry.echoes ?? [] });
      }
    }
    for (const t of targets) {
      for (const echo of t.echoes) this.inbox.recordEcho(t.conn, echo);
      processed += await this.deliver(t.conn, t.events);
      // Remember that Meta is pushing to us, so the polling fallback stays quiet and any prior poll error clears.
      if (provider === 'instagram') this.connections.setMeta(t.conn.id, { lastWebhookAt: Date.now(), pollError: null });
    }
    const noteUnmatched = unmatched && !targets.length ? `Meta delivered a message for ${[...accountIds].join(', ') || 'an account'} which is not connected here. Connect the account (or check the phone number ID) on the Apps page.` : '';
    this.record(provider, 'delivery', !noteUnmatched, targets[0]?.conn.workspace_id ?? null, noteUnmatched || `${processed} event(s) processed${unmatched ? `, ${unmatched} for accounts not connected here` : ''}`);
    return { status: 200, ok: true, processed };
  }

  /* --------------------------------- Telegram --------------------------------- */

  async handleTelegram(connectionId: string, secretHeader: string | undefined, body: unknown): Promise<WebhookOutcome> {
    const conn = this.connections.rowById(connectionId);
    if (!conn || conn.provider !== 'telegram') {
      this.record('telegram', 'delivery', false, null, 'unknown connection');
      return { status: 404, ok: false, processed: 0, reason: 'Unknown bot' };
    }
    const expected = String(this.connections.meta(conn).webhookSecret ?? '');
    if (!expected || !secretHeader || !safeEqual(secretHeader, expected)) {
      this.record('telegram', 'delivery', false, conn.workspace_id, 'secret token mismatch');
      return { status: 401, ok: false, processed: 0, reason: 'Bad secret' };
    }
    const ev = parseTelegramUpdate(body);
    const processed = ev ? await this.deliver(conn, [ev]) : 0;
    this.record('telegram', 'delivery', true, conn.workspace_id, `${processed} event(s) processed`);
    return { status: 200, ok: true, processed };
  }

  /* ---------------------------------- shared ---------------------------------- */

  /** Hand events to the Inbox (conversations) or to automations (comments, emails…). Returns how many were new. */
  async deliver(conn: ConnectionRow, events: InboundEvent[]): Promise<number> {
    let n = 0;
    for (const ev of events) {
      try {
        if (ev.kind === 'message') {
          let claimed = false;
          for (const fn of this.interceptors) {
            if (await fn(conn, ev)) {
              claimed = true;
              break;
            }
          }
          if (claimed) continue;
          const r = await this.inbox.ingest(conn, ev);
          if (!r.duplicate) n++;
        } else {
          const started = await this.automations.fireAppEvent({
            workspaceId: conn.workspace_id,
            connectionId: conn.id,
            provider: conn.provider,
            event: ev.kind,
            dedupeKey: `${conn.id}:${ev.externalId}`,
            payload: {
              ...ev.payload,
              text: ev.text ?? '',
              sender: { id: ev.sender?.id ?? '', handle: ev.sender?.handle ?? '', name: ev.sender?.name ?? '' },
              commentId: ev.kind === 'comment' ? ev.externalId : undefined,
              channel: conn.provider,
              receivedAt: ev.receivedAt,
            },
          });
          if (started) n++;
        }
      } catch (e) {
        // One bad event must not drop the rest of the batch.
        this.log.error('could not process inbound event', { provider: conn.provider, connection: conn.id, kind: ev.kind, error: (e as Error).message });
      }
    }
    return n;
  }

  prune(days = 14): void {
    this.db.run('DELETE FROM webhook_events WHERE created_at < ?', new Date(Date.now() - days * 864e5).toISOString());
  }
}

