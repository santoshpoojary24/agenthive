import type { Config } from '../config.ts';
import type { InboundEvent } from '../connectors/types.ts';
import { type Db, nowIso } from '../db/index.ts';
import { newId, randomToken, sha256Hex } from '../lib/crypto.ts';
import { AppError, badRequest, notFound, tooMany } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import { RateLimiter } from '../lib/rate-limit.ts';
import type { ApprovalService, ApprovalView } from './approvals.ts';
import type { AuditService } from './audit.ts';
import { addressProblem, type ConnectionRow, type ConnectionService } from './connections.ts';
import type { NotificationService } from './notifications.ts';

/** A linking code is typed once into Telegram, so it only needs to live a few minutes. */
const CODE_TTL_MS = 10 * 60_000;
/** A tap-link sits in a chat history, so it stops working after a day. The approval itself stays open in the app. */
const LINK_TTL_MS = 24 * 3_600_000;
const START = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{16,64})\s*$/;

export interface PhoneAlertStatus {
  /** Telegram bots that can carry alerts. */
  bots: { id: string; username: string }[];
  /** Whether a phone can open the Approve link (needs a public https address). */
  linksWork: boolean;
  link: { id: string; chatName: string | null; botUsername: string; linkedAt: string } | null;
}

export type TapView =
  | { state: 'invalid' }
  | { state: 'expired' }
  | { state: 'used' }
  | { state: 'decided'; businessName: string; title: string; decision: string }
  | { state: 'open'; businessName: string; agentName: string | null; title: string; summary: string | null; expiresAt: string };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isLive = (row: { expires_at: string; used_at: string | null }, now = nowIso()) => !row.used_at && row.expires_at > now;
const ROLES_THAT_DECIDE = ['owner', 'admin', 'member'];

/**
 * "Approve from your phone". A team member links their own Telegram chat once, with a one-time code. After that,
 * every request that needs a person is sent to that chat with a link that opens a tiny page with Approve and Reject.
 *
 * Safety: codes and links are random, stored only as hashes, work once, expire, belong to one person, and the person's
 * role is checked again when they tap. Opening a link changes nothing; only pressing a button does.
 */
export class AlertService {
  private readonly codeLimiter = new RateLimiter(3_600_000, 10);
  private readonly attempts = new RateLimiter(3_600_000, 12);

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly connections: ConnectionService,
    private readonly approvals: ApprovalService,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
    private readonly log: Logger,
  ) {}

  /** Starts watching: new requests are sent to linked phones, and linking codes sent to a bot are understood. */
  attach(approvals: ApprovalService, webhooks: { intercept(fn: (c: ConnectionRow, e: InboundEvent) => boolean | Promise<boolean>): void }): void {
    approvals.onCreated((a) => void this.onApprovalCreated(a).catch((e) => this.log.warn('phone alert failed', { error: (e as Error).message })));
    webhooks.intercept((conn, ev) => this.tryLink(conn, ev));
  }

  /* ------------------------------ for the settings screen ------------------------------ */

  private bots(workspaceId: string) {
    return this.db
      .all<ConnectionRow>(`SELECT * FROM connections WHERE workspace_id = ? AND provider = 'telegram' AND status = 'connected' ORDER BY created_at`, workspaceId)
      .map((r) => ({ id: r.id, username: String(this.connections.meta(r).username ?? '') }))
      .filter((b) => b.username);
  }

  status(workspaceId: string, userId: string): PhoneAlertStatus {
    const row = this.db.get<{ id: string; chat_name: string | null; created_at: string; connection_id: string }>('SELECT id, chat_name, created_at, connection_id FROM phone_links WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    const bots = this.bots(workspaceId);
    const link = row ? { id: row.id, chatName: row.chat_name, botUsername: bots.find((b) => b.id === row.connection_id)?.username ?? '', linkedAt: row.created_at } : null;
    return { bots, linksWork: !addressProblem(this.config.appUrl), link };
  }

  /** A one-time code, and the Telegram link that carries it to the bot. */
  createCode(workspaceId: string, userId: string, connectionId?: string): { deepLink: string; expiresAt: string; botUsername: string } {
    if (!this.codeLimiter.take(userId)) throw tooMany('You asked for several codes in the last hour. Please wait a little.');
    const bots = this.bots(workspaceId);
    const bot = connectionId ? bots.find((b) => b.id === connectionId) : bots[0];
    if (!bot) throw badRequest('Connect Telegram in Apps first. Your alerts are sent through your own Telegram bot.');
    const code = randomToken(12);
    const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
    this.db.run('DELETE FROM phone_link_codes WHERE user_id = ? AND workspace_id = ? AND used_at IS NULL', userId, workspaceId);
    this.db.run('INSERT INTO phone_link_codes (id, workspace_id, user_id, connection_id, code_hash, expires_at, created_at) VALUES (?,?,?,?,?,?,?)', newId('plc'), workspaceId, userId, bot.id, sha256Hex(code), expiresAt, nowIso());
    return { deepLink: `https://t.me/${bot.username}?start=${code}`, expiresAt, botUsername: bot.username };
  }

  unlink(workspaceId: string, userId: string): boolean {
    const r = this.db.run('DELETE FROM phone_links WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    // Links already sent to that phone stop working at once.
    this.db.run('UPDATE tap_links SET used_at = ? WHERE workspace_id = ? AND user_id = ? AND used_at IS NULL', nowIso(), workspaceId, userId);
    this.db.run('DELETE FROM phone_link_codes WHERE workspace_id = ? AND user_id = ? AND used_at IS NULL', workspaceId, userId);
    if (r.changes) this.audit.log({ workspaceId, actor: { type: 'user', id: userId }, action: 'phone_alerts.unlinked' });
    return r.changes > 0;
  }

  async sendTest(workspaceId: string, userId: string): Promise<void> {
    const link = this.db.get<{ connection_id: string; chat_id: string }>('SELECT connection_id, chat_id FROM phone_links WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    if (!link) throw badRequest('Link your phone first.');
    await this.send(link.connection_id, link.chat_id, 'This is a test from AgentHive. When your AI team needs your OK, the request arrives here with an Approve and Reject link.');
  }

  /* ------------------------------ linking from Telegram ------------------------------ */

  /** A message to the bot that carries a linking code. Returns true when it was one (so it is not treated as a customer message). */
  async tryLink(conn: ConnectionRow, ev: InboundEvent): Promise<boolean> {
    if (conn.provider !== 'telegram' || ev.kind !== 'message') return false;
    const m = START.exec(String(ev.text ?? ''));
    if (!m) return false;
    const code = this.db.get<{ id: string; workspace_id: string; user_id: string; connection_id: string; expires_at: string; used_at: string | null }>('SELECT * FROM phone_link_codes WHERE code_hash = ?', sha256Hex(m[1]!));
    // Not one of ours (a customer arriving through a campaign link, say): an ordinary message.
    if (!code || code.connection_id !== conn.id) return false;
    const chatId = String(ev.threadId ?? ev.sender?.id ?? '');
    if (!chatId) return true;
    if (!this.attempts.take(`${conn.id}:${chatId}`)) return true;
    if (!isLive(code)) {
      await this.send(conn.id, chatId, 'That code has expired or was already used. Make a new one in AgentHive (Settings → Account → Approve from your phone).').catch(() => undefined);
      return true;
    }
    const member = this.db.get<{ role: string; name: string }>('SELECT m.role, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?', code.workspace_id, code.user_id);
    if (!member || !ROLES_THAT_DECIDE.includes(member.role)) {
      await this.send(conn.id, chatId, 'That account can no longer approve requests, so nothing was linked.').catch(() => undefined);
      return true;
    }
    const claimed = this.db.run('UPDATE phone_link_codes SET used_at = ? WHERE id = ? AND used_at IS NULL', nowIso(), code.id);
    if (!claimed.changes) return true;
    const chatName = [ev.sender?.name, ev.sender?.handle].filter(Boolean).join(' ').slice(0, 120) || null;
    this.db.tx(() => {
      this.db.run('DELETE FROM phone_links WHERE workspace_id = ? AND user_id = ?', code.workspace_id, code.user_id);
      this.db.run('INSERT INTO phone_links (id, workspace_id, user_id, connection_id, chat_id, chat_name, created_at) VALUES (?,?,?,?,?,?,?)', newId('phl'), code.workspace_id, code.user_id, conn.id, chatId, chatName, nowIso());
    });
    const business = this.db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', code.workspace_id)?.name ?? 'your business';
    this.audit.log({ workspaceId: code.workspace_id, actor: { type: 'user', id: code.user_id, name: member.name }, action: 'phone_alerts.linked', detail: { chat: chatName } });
    this.notifications.create({ workspaceId: code.workspace_id, userId: code.user_id, kind: 'security', title: 'A phone was linked for approvals', body: `${chatName ?? 'A Telegram chat'} will now get approval requests. If that was not you, unlink it in Settings → Account.`, link: '/settings/account' });
    await this.send(conn.id, chatId, `Linked. ${member.name}, you will now get a message here when your AI team at ${business} needs your OK. You can unlink any time in AgentHive.`).catch(() => undefined);
    return true;
  }

  /* ------------------------------ sending alerts ------------------------------ */

  private async send(connectionId: string, chatId: string, text: string): Promise<void> {
    await this.connections.runAction(connectionId, 'send_message', { recipient_id: chatId, text, no_preview: true });
  }

  /** A fresh single-use link for one person and one request. The raw token exists only in the message sent to them. */
  private issueLink(approval: ApprovalView, userId: string): string {
    const token = randomToken(32);
    const expires = new Date(Math.min(Date.now() + LINK_TTL_MS, approval.expiresAt ? Date.parse(approval.expiresAt) : Infinity)).toISOString();
    this.db.run('INSERT INTO tap_links (id, workspace_id, approval_id, user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?,?,?)', newId('tap'), approval.workspaceId, approval.id, userId, sha256Hex(token), expires, nowIso());
    return token;
  }

  async onApprovalCreated(approval: ApprovalView): Promise<number> {
    const targets = this.db.all<{ user_id: string; connection_id: string; chat_id: string; role: string }>(
      `SELECT l.user_id, l.connection_id, l.chat_id, m.role FROM phone_links l JOIN members m ON m.workspace_id = l.workspace_id AND m.user_id = l.user_id WHERE l.workspace_id = ?`,
      approval.workspaceId,
    );
    const canLink = !addressProblem(this.config.appUrl);
    const base = (this.config.appUrl ?? '').replace(/\/+$/, '');
    let sent = 0;
    for (const t of targets) {
      if (!ROLES_THAT_DECIDE.includes(t.role)) continue;
      const lines = [`${approval.agentName ? `${approval.agentName} needs` : 'Your AI team needs'} your OK`, '', clip(approval.title, 200)];
      if (approval.summary) lines.push('', clip(approval.summary, 600));
      if (canLink) lines.push('', 'Approve or reject here (works once, for 24 hours):', `${base}/a/${this.issueLink(approval, t.user_id)}`);
      else lines.push('', 'Open AgentHive to approve or reject.');
      try {
        await this.send(t.connection_id, t.chat_id, lines.join('\n'));
        sent++;
      } catch (e) {
        this.log.warn('phone alert not delivered', { user: t.user_id, error: (e as Error).message });
      }
    }
    return sent;
  }

  /* ------------------------------ the page a link opens ------------------------------ */

  private tapRow(token: string) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return undefined;
    return this.db.get<{ id: string; workspace_id: string; approval_id: string; user_id: string; expires_at: string; used_at: string | null }>('SELECT * FROM tap_links WHERE token_hash = ?', sha256Hex(token));
  }

  /** What to show someone who opened a link. Never changes anything. */
  view(token: string): TapView {
    const row = this.tapRow(token);
    if (!row || !this.stillAllowed(row.workspace_id, row.user_id)) return { state: 'invalid' };
    if (row.used_at) return { state: 'used' };
    if (row.expires_at <= nowIso()) return { state: 'expired' };
    let approval: ApprovalView;
    try {
      approval = this.approvals.get(row.workspace_id, row.approval_id);
    } catch {
      return { state: 'invalid' };
    }
    const businessName = this.db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', row.workspace_id)?.name ?? 'AgentHive';
    if (approval.status !== 'pending') return { state: 'decided', businessName, title: approval.title, decision: approval.status };
    return { state: 'open', businessName, agentName: approval.agentName, title: approval.title, summary: approval.summary, expiresAt: row.expires_at };
  }

  /** The person must still be in the workspace with a role that may decide, and their phone must still be linked. */
  private stillAllowed(workspaceId: string, userId: string): boolean {
    const m = this.db.get<{ role: string }>('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    if (!m || !ROLES_THAT_DECIDE.includes(m.role)) return false;
    return Boolean(this.db.get('SELECT 1 AS x FROM phone_links WHERE workspace_id = ? AND user_id = ?', workspaceId, userId));
  }

  /** Approve or reject from a link. The link is used up first, so it can never decide twice. */
  async decide(token: string, decision: 'approved' | 'rejected'): Promise<{ ok: boolean; message: string }> {
    const row = this.tapRow(token);
    if (!row || !this.stillAllowed(row.workspace_id, row.user_id)) return { ok: false, message: 'This link is not valid any more.' };
    if (row.used_at) return { ok: false, message: 'This link was already used.' };
    if (row.expires_at <= nowIso()) return { ok: false, message: 'This link has expired. Open AgentHive to decide.' };
    const claimed = this.db.run('UPDATE tap_links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?', nowIso(), row.id, nowIso());
    if (!claimed.changes) return { ok: false, message: 'This link was already used.' };
    const user = this.db.get<{ name: string }>('SELECT name FROM users WHERE id = ?', row.user_id);
    try {
      const out = await this.approvals.decide(row.workspace_id, row.approval_id, decision, { type: 'user', id: row.user_id, name: user?.name }, 'Decided from a phone link');
      return { ok: true, message: out.status === 'approved' ? 'Approved. Your team will go ahead.' : 'Rejected. Your team will not go ahead.' };
    } catch (e) {
      if (e instanceof AppError && e.status === 409) return { ok: false, message: e.message };
      if (e instanceof AppError && e.status === 404) return { ok: false, message: 'This request no longer exists.' };
      throw e;
    }
  }

  /** Throws a clean 404 when a link is unknown, so nothing is learned about which links exist. */
  requireOpen(token: string): TapView {
    const v = this.view(token);
    if (v.state === 'invalid') throw notFound('Link');
    return v;
  }

  prune(): void {
    const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
    this.db.run('DELETE FROM tap_links WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)', cutoff, cutoff);
    this.db.run('DELETE FROM phone_link_codes WHERE expires_at < ?', cutoff);
  }
}
