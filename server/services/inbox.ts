import { scrubSecrets } from '../lib/secret-scan.ts';
import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import { camel } from '../lib/rows.ts';
import { fetchInstagramUser } from '../connectors/instagram.ts';
import type { InboundEvent } from '../connectors/types.ts';
import type { Actor, AuditService } from './audit.ts';
import type { NotificationService } from './notifications.ts';
import type { PeopleService } from './people.ts';
import { assess, isOptOut, slaLimitMinutes } from './priority.ts';
import type { WsSettings } from './ws-settings.ts';
import type { ConnectionRow, ConnectionService } from './connections.ts';
import type { RouteReport } from './automations/service.ts';
import type { JobQueue } from './queue.ts';

/** Which connector action sends a plain-text reply on each channel. */
const SEND_ACTION: Record<string, string> = { instagram: 'send_dm', whatsapp: 'send_message', telegram: 'send_message' };

export interface InboundResult {
  conversationId: string;
  messageId: string;
  duplicate: boolean;
  handler: 'ai' | 'human';
}

type EventSink = {
  fireAppEvent(args: { workspaceId: string; connectionId: string; provider: string; event: string; payload: Record<string, unknown>; dedupeKey: string }): Promise<number>;
  /** Like fireAppEvent, but says which workflows listened, which were switched off and which skipped the message. */
  routeAppEvent?(args: { workspaceId: string; connectionId: string; provider: string; event: string; payload: Record<string, unknown>; dedupeKey: string }): RouteReport;
};

/** A person sent a reply from the Inbox. Used to learn from corrections. */
export interface HumanReplyEvent {
  workspaceId: string;
  conversationId: string;
  text: string;
  userId: string | null;
  /** The AI had handed this conversation over before this reply. */
  escalated: boolean;
  draftId?: string;
}

export class InboxService {
  /** Messages being resent right now, so a double click cannot send the same text twice. */
  private readonly resending = new Set<string>();
  private sink?: EventSink;
  private humanReplyListeners: Array<(e: HumanReplyEvent) => void> = [];

  onHumanReply(l: (e: HumanReplyEvent) => void): void {
    this.humanReplyListeners.push(l);
  }

  constructor(
    private readonly db: Db,
    private readonly connections: ConnectionService,
    private readonly queue: JobQueue,
    private readonly audit: AuditService,
    private readonly log: Logger,
    private readonly people: PeopleService,
    private readonly wsSettings: WsSettings,
    private readonly notifications: NotificationService,
  ) {
    this.queue.register('inbox.echo', async (p) => this.reconcileEcho(p));
  }

  setSink(sink: EventSink): void {
    this.sink = sink;
  }

  /** Values that must never appear in a message to a customer (checked on top of the usual key shapes). */
  private secrets: { appSecret?: string; platformAiKey?: string } = {};
  setSecrets(secrets: { appSecret?: string; platformAiKey?: string }): void {
    this.secrets = secrets;
  }

  /* --------------------------------- inbound --------------------------------- */

  async ingest(connection: ConnectionRow, ev: InboundEvent): Promise<InboundResult> {
    const ws = connection.workspace_id;
    const channel = connection.provider;
    const senderId = ev.sender?.id;
    if (!senderId) throw badRequest('Inbound message has no sender.');
    const now = nowIso();
    const threadId = ev.threadId || senderId;

    let resumedAfter = 0;
    const result = this.db.tx(() => {
      let contact = this.db.get<any>('SELECT * FROM contacts WHERE workspace_id = ? AND channel = ? AND external_id = ?', ws, channel, senderId);
      if (!contact) {
        const id = newId('cnt');
        this.db.run('INSERT INTO contacts (id, workspace_id, channel, external_id, handle, name, created_at) VALUES (?,?,?,?,?,?,?)', id, ws, channel, senderId, ev.sender?.handle ?? null, ev.sender?.name ?? null, now);
        contact = { id, name: ev.sender?.name ?? null, handle: ev.sender?.handle ?? null };
      } else if ((ev.sender?.name && !contact.name) || (ev.sender?.handle && !contact.handle)) {
        this.db.run('UPDATE contacts SET name = COALESCE(name, ?), handle = COALESCE(handle, ?) WHERE id = ?', ev.sender?.name ?? null, ev.sender?.handle ?? null, contact.id);
      }
      let conv = this.db.get<any>('SELECT * FROM conversations WHERE workspace_id = ? AND channel = ? AND external_thread_id = ?', ws, channel, threadId);
      if (!conv) {
        const id = newId('cnv');
        this.db.run(
          `INSERT INTO conversations (id, workspace_id, connection_id, channel, contact_id, external_thread_id, status, handler, last_message_at, last_inbound_at, last_preview, unread_count, created_at)
           VALUES (?,?,?,?,?,?,'open','ai',?,?,?,0,?)`,
          id,
          ws,
          connection.id,
          channel,
          contact.id,
          threadId,
          ev.receivedAt,
          ev.receivedAt,
          (ev.text ?? '').slice(0, 140),
          now,
        );
        conv = { id, handler: 'ai' };
      } else if (conv.handler === 'human' && !conv.escalated_at) {
        // A chat a person stepped into (typing in the Instagram app counts) comes back to the AI after a quiet spell, so one
        // reply from the team months ago does not silence the AI for ever. A chat the AI itself handed over never comes back by itself.
        const hours = this.wsSettings.section(ws, 'routing').aiResumeHours;
        if (hours > 0) {
          const lastTeam = this.db.get<{ at: string | null }>(`SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND direction = 'out' AND sender IN ('human','external')`, conv.id)?.at;
          const quietSince = Date.parse(lastTeam ?? conv.last_message_at ?? conv.created_at);
          if (Number.isFinite(quietSince) && Date.now() - quietSince > hours * 3_600_000) {
            this.db.run(`UPDATE conversations SET handler = 'ai', waiting_since = NULL, sla_alerted_at = NULL WHERE id = ?`, conv.id);
            conv = { ...conv, handler: 'ai', waiting_since: null };
            resumedAfter = hours;
          }
        }
      }
      // The same customer message can arrive twice by two routes (Meta's webhook and our own polling) under different
      // ids. Polled messages carry the same text at the same moment, so treat that as the same message.
      if (ev.payload?.via === 'poll') {
        const t = Date.parse(ev.receivedAt);
        const twin = Number.isFinite(t)
          ? this.db.get(`SELECT 1 AS x FROM messages WHERE conversation_id = ? AND direction = 'in' AND text = ? AND created_at BETWEEN ? AND ?`, conv.id, (ev.text ?? '').slice(0, 8000), new Date(t - 5000).toISOString(), new Date(t + 5000).toISOString())
          : undefined;
        if (twin) return { conversationId: conv.id as string, messageId: '', duplicate: true, handler: conv.handler as 'ai' | 'human', contact };
      }
      const msgId = newId('msg');
      try {
        this.db.run(
          `INSERT INTO messages (id, workspace_id, conversation_id, direction, sender, external_id, text, attachments_json, status, created_at)
           VALUES (?,?,?,'in','customer',?,?,?,'received',?)`,
          msgId,
          ws,
          conv.id,
          ev.externalId,
          (ev.text ?? '').slice(0, 8000),
          ev.payload?.attachments ? toJson(ev.payload.attachments) : null,
          ev.receivedAt,
        );
      } catch (e) {
        if (/UNIQUE/i.test(String((e as Error).message))) return { conversationId: conv.id as string, messageId: '', duplicate: true, handler: conv.handler as 'ai' | 'human', contact };
        throw e;
      }
      this.db.run(
        `UPDATE conversations SET status='open', connection_id=?, last_message_at=?, last_inbound_at=?, last_preview=?, unread_count = unread_count + 1, followups_sent = 0 WHERE id=?`,
        connection.id,
        ev.receivedAt,
        ev.receivedAt,
        (ev.text ?? '').slice(0, 140),
        conv.id,
      );
      // one customer, one profile; then work out how urgent this chat is
      const personId = this.people.ensureForContact(ws, contact.id);
      if (isOptOut(ev.text ?? '')) this.people.optOut(ws, personId);
      this.rank(conv.id, ws, personId, ev.text ?? '', ev.receivedAt);
      return { conversationId: conv.id as string, messageId: msgId, duplicate: false, handler: conv.handler as 'ai' | 'human', contact };
    });

    if (result.duplicate) return { conversationId: result.conversationId, messageId: '', duplicate: true, handler: result.handler };

    // Instagram only gives us an opaque id: look up the person's name/username so replies can be personal.
    // Best effort and bounded, so a slow Instagram never delays the reply by more than a moment.
    if (channel === 'instagram' && !result.contact.name) {
      const lookup = this.connections
        .withContext(connection.id, (ctx) => fetchInstagramUser(ctx, senderId))
        .then((u) => {
          if (u && (u.name || u.username)) {
            this.db.run('UPDATE contacts SET name = COALESCE(?, name), handle = COALESCE(?, handle) WHERE workspace_id = ? AND channel = ? AND external_id = ?', u.name ?? u.username ?? null, u.username ? `@${u.username}` : null, ws, channel, senderId);
          }
        })
        .catch(() => undefined);
      await Promise.race([lookup, new Promise((r) => setTimeout(r, 2000).unref())]);
    }

    // Work out, and write down, what happens to this message, so the Inbox can always say why nobody answered.
    let note: string;
    if (result.handler === 'ai' && this.sink) {
      const contact = this.db.get<any>('SELECT * FROM contacts WHERE workspace_id = ? AND channel = ? AND external_id = ?', ws, channel, senderId);
      const history = this.recentTranscript(result.conversationId, 12);
      const event = {
        workspaceId: ws,
        connectionId: connection.id,
        provider: channel,
        event: ev.kind,
        dedupeKey: `${connection.id}:${ev.externalId}`,
        payload: {
          text: ev.text,
          sender: { id: senderId, name: contact?.name ?? ev.sender?.name ?? '', handle: contact?.handle ?? ev.sender?.handle ?? '' },
          conversationId: result.conversationId,
          messageId: result.messageId,
          channel,
          receivedAt: ev.receivedAt,
          history,
        },
      };
      try {
        if (this.sink.routeAppEvent) {
          const r = this.sink.routeAppEvent(event);
          note = this.describeRouting(ws, channel, r, resumedAfter);
        } else {
          const n = await this.sink.fireAppEvent(event);
          note = n ? 'A workflow is answering this message.' : 'No workflow started for this message.';
        }
      } catch (e) {
        this.log.error('could not start workflows for a customer message', { conversation: result.conversationId, error: (e as Error).message });
        note = `The message arrived, but starting the workflow failed: ${(e as Error).message.slice(0, 160)}`;
      }
    } else {
      note = 'The AI is paused in this chat because a team member is handling it. Switch the chat back to AI (top right) and the AI answers the next message.';
    }
    this.db.run('UPDATE conversations SET routing_note = ?, routing_at = ? WHERE id = ?', note, nowIso(), result.conversationId);
    return { conversationId: result.conversationId, messageId: result.messageId, duplicate: false, handler: result.handler };
  }

  /** One plain sentence saying what became of a customer message; also warns the team when nothing is set up to answer. */
  private describeRouting(ws: string, channel: string, r: RouteReport, resumedAfter: number): string {
    const where = channel === 'instagram' ? 'Instagram' : channel === 'whatsapp' ? 'WhatsApp' : channel === 'telegram' ? 'Telegram' : channel;
    const back = resumedAfter ? `The AI took this chat back after ${resumedAfter} hours without a team reply. ` : '';
    if (r.started) return `${back}Workflow “${r.startedNames.join('”, “')}” is answering this message.`;
    if (r.duplicates && !r.skippedByKeyword.length) return `${back}This message was already handled.`;
    if (r.listening && r.skippedByKeyword.length === r.listening) return `${back}The workflow “${r.skippedByKeyword[0]}” only starts when the message contains certain words, and this one does not. Clear the “contains” box in its first step to answer everything.`;
    if (r.switchedOff.length) {
      this.notifications.create({ workspaceId: ws, kind: 'inbox', title: `A customer wrote on ${where}, but the workflow that answers is switched off`, body: `Switch on “${r.switchedOff[0]}” in Automations so the AI can reply.`, link: '/automations', dedupe: true });
      return `${back}Nothing answered: the workflow “${r.switchedOff[0]}” is switched off. Switch it on in Automations.`;
    }
    this.notifications.create({ workspaceId: ws, kind: 'inbox', title: `A customer wrote on ${where}, but nothing is set up to answer`, body: 'Open Automations and use the template “AI replies to customer messages” for this account.', link: '/automations', dedupe: true });
    return `${back}Nothing answered: no workflow listens for ${where} messages on this account. In Automations, use the template “AI replies to customer messages”.`;
  }

  /** Last N messages as plain text so employees see the conversation, not just the latest line. */
  recentTranscript(conversationId: string, limit = 12): string {
    const rows = this.db
      .all<{ direction: string; sender: string; text: string }>('SELECT direction, sender, text FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', conversationId, limit)
      .reverse();
    return rows.map((m) => `${m.direction === 'in' ? 'Customer' : m.sender === 'human' ? 'Team member' : 'Us'}: ${m.text}`).join('\n');
  }

  /** Messages sent from outside AgentHive (e.g. a person typing in the Instagram app) arrive as echoes. */
  recordEcho(connection: ConnectionRow, echo: { externalId: string; recipientId: string; text: string; at: string }): void {
    // Delay so our own API-sent messages (recorded a moment after the send call returns) are not mistaken for outside replies.
    this.queue.enqueue('inbox.echo', { connectionId: connection.id, ...echo }, { runAt: new Date(Date.now() + 4000), dedupeKey: `echo:${connection.id}:${echo.externalId}`, workspaceId: connection.workspace_id });
  }

  private reconcileEcho(p: { connectionId: string; externalId: string; recipientId: string; text: string; at: string }): void {
    const conn = this.connections.rowById(p.connectionId);
    if (!conn) return;
    const conv = this.db.get<any>('SELECT * FROM conversations WHERE workspace_id = ? AND channel = ? AND external_thread_id = ?', conn.workspace_id, conn.provider, p.recipientId);
    if (!conv) return;
    const known = this.db.get('SELECT 1 AS x FROM messages WHERE conversation_id = ? AND external_id = ?', conv.id, p.externalId);
    if (known) return;
    try {
      this.db.run(
        `INSERT INTO messages (id, workspace_id, conversation_id, direction, sender, external_id, text, status, created_at) VALUES (?,?,?,'out','external',?,?,'sent',?)`,
        newId('msg'),
        conn.workspace_id,
        conv.id,
        p.externalId,
        p.text.slice(0, 8000),
        p.at,
      );
    } catch {
      return;
    }
    // A person answered directly: stop the AI from talking over them.
    this.db.run(`UPDATE conversations SET handler='human', last_message_at=?, last_preview=? WHERE id=?`, p.at, p.text.slice(0, 140), conv.id);
    this.log.info('human reply detected, AI paused for conversation', { conversation: conv.id });
  }

  /** Priority, mood and "waiting for a person" bookkeeping for a conversation that just received a customer message. */
  private rank(conversationId: string, workspaceId: string, personId: string, text: string, at: string): void {
    const cur = this.db.get<any>('SELECT handler, priority, sentiment, priority_reason, waiting_since FROM conversations WHERE id = ?', conversationId);
    if (!cur) return;
    const vip = Boolean(this.db.get<{ vip: number }>('SELECT vip FROM people WHERE id = ?', personId)?.vip);
    const a = assess(text, { vip });
    if (cur.handler === 'human') {
      const stillWaiting = Boolean(cur.waiting_since);
      const priority = stillWaiting ? Math.max(cur.priority, a.priority) : a.priority;
      const sentiment = cur.sentiment === 'angry' || a.sentiment === 'angry' ? 'angry' : a.sentiment === 'neutral' ? cur.sentiment : a.sentiment;
      const reason = !stillWaiting || a.priority >= cur.priority ? a.reason || cur.priority_reason : cur.priority_reason;
      this.db.run(
        `UPDATE conversations SET priority = ?, sentiment = ?, priority_reason = ?, waiting_since = COALESCE(waiting_since, ?), sla_alerted_at = CASE WHEN waiting_since IS NULL THEN NULL ELSE sla_alerted_at END WHERE id = ?`,
        priority,
        sentiment,
        reason || null,
        at,
        conversationId,
      );
    } else {
      this.db.run('UPDATE conversations SET priority = ?, sentiment = ?, priority_reason = ? WHERE id = ?', a.priority, a.sentiment, a.reason || null, conversationId);
    }
  }

  /** The AI cannot (or should not) handle this: hand the chat to the team, near the top of the Inbox. */
  markNeedsHuman(workspaceId: string, conversationId: string, reason?: string): void {
    const now = nowIso();
    this.db.run(
      `UPDATE conversations SET handler = 'human', waiting_since = COALESCE(waiting_since, ?), priority = MAX(priority, 2), escalated_at = COALESCE(escalated_at, ?),
         priority_reason = COALESCE(NULLIF(?, ''), priority_reason, 'The AI asked for a person') WHERE id = ? AND workspace_id = ?`,
      now,
      now,
      (reason ?? '').slice(0, 140),
      conversationId,
      workspaceId,
    );
  }

  /** Customers who have waited longer than the team's promise get one nudge to the team (and a red "overdue" tag in the Inbox). */
  checkSla(now = new Date()): number {
    const rows = this.db.all<any>(
      `SELECT c.id, c.workspace_id, c.waiting_since, c.priority, ct.name, ct.handle FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.status = 'open' AND c.handler = 'human' AND c.waiting_since IS NOT NULL AND c.sla_alerted_at IS NULL`,
    );
    let n = 0;
    for (const r of rows) {
      const limit = slaLimitMinutes(this.wsSettings.section(r.workspace_id, 'routing').slaMinutes, r.priority);
      const waited = (now.getTime() - Date.parse(r.waiting_since)) / 60_000;
      if (waited < limit) continue;
      this.db.run('UPDATE conversations SET sla_alerted_at = ? WHERE id = ?', now.toISOString(), r.id);
      this.notifications.create({
        workspaceId: r.workspace_id,
        kind: 'sla',
        title: `${r.name || r.handle || 'A customer'} has waited ${Math.round(waited)} minutes`,
        body: 'Nobody has answered yet. Open the chat to reply.',
        link: `/inbox?c=${r.id}`,
      });
      n++;
    }
    return n;
  }

  /* --------------------------------- reading --------------------------------- */

  list(workspaceId: string, opts: { status?: string; handler?: string; q?: string; limit?: number } = {}) {
    const q = opts.q ? `%${opts.q.replace(/[%_]/g, '')}%` : null;
    const rows = this.db.all<any>(
      `SELECT c.*, ct.name AS contact_name, ct.handle AS contact_handle, ct.external_id AS contact_external_id, ct.person_id AS person_id,
              (SELECT vip FROM people p WHERE p.id = ct.person_id) AS vip
       FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.workspace_id = ? AND (? IS NULL OR c.status = ?) AND (? IS NULL OR c.handler = ?)
         AND (? IS NULL OR ct.name LIKE ? OR ct.handle LIKE ? OR c.last_preview LIKE ?)
       ORDER BY CASE WHEN c.status = 'open' AND c.waiting_since IS NOT NULL THEN 0 ELSE 1 END,
                CASE WHEN c.status = 'open' AND c.waiting_since IS NOT NULL THEN c.priority ELSE 0 END DESC,
                c.last_message_at DESC LIMIT ?`,
      workspaceId,
      opts.status ?? null,
      opts.status ?? null,
      opts.handler ?? null,
      opts.handler ?? null,
      q,
      q,
      q,
      q,
      Math.min(opts.limit ?? 50, 200),
    );
    return rows.map((r) => this.withSla(r));
  }

  /** How long the customer has waited for a person, and whether that is past the team's promise. */
  private withSla(r: any) {
    const out: Record<string, any> = camel(r);
    out.vip = Boolean(r.vip);
    out.waitingMinutes = null;
    out.overdue = false;
    if (r.waiting_since && r.status === 'open') {
      out.waitingMinutes = Math.max(0, Math.round((Date.now() - Date.parse(r.waiting_since)) / 60_000));
      out.overdue = out.waitingMinutes >= slaLimitMinutes(this.wsSettings.section(r.workspace_id, 'routing').slaMinutes, r.priority);
    }
    return out;
  }

  unreadCount(workspaceId: string): number {
    return this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM conversations WHERE workspace_id = ? AND unread_count > 0 AND status = 'open'`, workspaceId)?.c ?? 0;
  }

  get(workspaceId: string, id: string) {
    const c = this.db.get<any>(
      `SELECT c.*, ct.name AS contact_name, ct.handle AS contact_handle, ct.external_id AS contact_external_id, ct.notes AS contact_notes, ct.person_id AS person_id,
              (SELECT vip FROM people p WHERE p.id = ct.person_id) AS vip
       FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = ? AND c.workspace_id = ?`,
      id,
      workspaceId,
    );
    if (!c) throw notFound('Conversation');
    const messages = this.db
      .all<any>(
        `SELECT m.*, a.name AS agent_name FROM messages m LEFT JOIN agents a ON a.id = m.agent_id WHERE m.conversation_id = ? ORDER BY m.created_at, m.rowid LIMIT 500`,
        id,
      )
      .map((m) => ({ ...camel(m), attachments: parseJson(m.attachments_json, null) }));
    return { conversation: this.withSla(c), messages };
  }

  markRead(workspaceId: string, id: string): void {
    this.db.run('UPDATE conversations SET unread_count = 0 WHERE id = ? AND workspace_id = ?', id, workspaceId);
  }

  setHandler(workspaceId: string, id: string, handler: 'ai' | 'human', actor: Actor): void {
    const r = this.db.run('UPDATE conversations SET handler = ? WHERE id = ? AND workspace_id = ?', handler, id, workspaceId);
    if (!r.changes) throw notFound('Conversation');
    if (handler === 'ai') this.db.run('UPDATE conversations SET waiting_since = NULL, sla_alerted_at = NULL, escalated_at = NULL WHERE id = ?', id);
    else {
      const last = this.db.get<{ direction: string; created_at: string }>('SELECT direction, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', id);
      if (last?.direction === 'in') this.db.run('UPDATE conversations SET waiting_since = COALESCE(waiting_since, ?) WHERE id = ?', last.created_at, id);
    }
    this.audit.log({ workspaceId, actor, action: handler === 'human' ? 'inbox.taken_over' : 'inbox.handed_to_ai', target: { type: 'conversation', id } });
  }

  setStatus(workspaceId: string, id: string, status: 'open' | 'resolved'): void {
    const r = this.db.run('UPDATE conversations SET status = ? WHERE id = ? AND workspace_id = ?', status, id, workspaceId);
    if (!r.changes) throw notFound('Conversation');
    if (status === 'resolved') this.db.run('UPDATE conversations SET waiting_since = NULL, sla_alerted_at = NULL WHERE id = ?', id);
  }

  /* --------------------------------- replying --------------------------------- */

  async sendReply(
    workspaceId: string,
    conversationId: string,
    text: string,
    by: { type: 'agent' | 'human'; id?: string; name?: string },
    runId?: string | null,
    opts: { draftId?: string } = {},
  ) {
    let clean = String(text ?? '').trim();
    if (!clean) throw badRequest('The reply is empty.');
    if (by.type === 'agent') {
      // The AI must never pass a key or password to a customer, however it was asked.
      const scrubbed = scrubSecrets(clean, [this.secrets.appSecret, this.secrets.platformAiKey]);
      if (scrubbed.found.length) {
        clean = scrubbed.text.trim();
        this.audit.log({ workspaceId, actor: { type: 'agent', id: by.id, name: by.name }, action: 'security.secret_blocked', target: { type: 'conversation', id: conversationId }, detail: { kinds: scrubbed.found } });
        this.log.warn('a reply contained a secret and was cleaned before sending', { conversationId, kinds: scrubbed.found });
        if (!clean.replace(/\[removed\]/g, '').trim()) throw badRequest('That reply contained only a secret, so it was not sent.');
      }
    }
    const conv = this.db.get<any>(
      `SELECT c.*, ct.external_id AS contact_external_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = ? AND c.workspace_id = ?`,
      conversationId,
      workspaceId,
    );
    if (!conv) throw notFound('Conversation');
    const action = SEND_ACTION[conv.channel];
    if (!action) throw badRequest(`Replies are not supported on ${conv.channel}.`);
    if (!conv.connection_id) throw conflict('The app connection for this conversation was removed. Reconnect it to reply.');
    const msgId = newId('msg');
    const now = nowIso();
    try {
      const result: any = await this.connections.runAction(conv.connection_id, action, { recipient_id: conv.contact_external_id, text: clean });
      const externalId = result?.messageIds?.[0] ?? result?.messageId ?? null;
      this.db.run(
        `INSERT INTO messages (id, workspace_id, conversation_id, direction, sender, agent_id, external_id, text, status, run_id, created_at)
         VALUES (?,?,?,'out',?,?,?,?,'sent',?,?)`,
        msgId,
        workspaceId,
        conversationId,
        by.type === 'agent' ? 'agent' : 'human',
        by.type === 'agent' ? (by.id ?? null) : null,
        externalId ? String(externalId) : null,
        clean.slice(0, 8000),
        runId ?? null,
        now,
      );
      this.db.run(
        `UPDATE conversations SET last_message_at = ?, last_preview = ?, unread_count = 0, waiting_since = NULL, sla_alerted_at = NULL,
           priority = CASE WHEN priority > 1 THEN 1 ELSE priority END, priority_reason = NULL WHERE id = ?`,
        now,
        clean.slice(0, 140),
        conversationId,
      );
      this.audit.log({
        workspaceId,
        actor: by.type === 'agent' ? { type: 'agent', id: by.id, name: by.name } : { type: 'user', id: by.id, name: by.name },
        action: 'inbox.reply_sent',
        target: { type: 'conversation', id: conversationId },
        detail: { channel: conv.channel, chars: clean.length },
      });
      if (conv.escalated_at) this.db.run('UPDATE conversations SET escalated_at = NULL WHERE id = ?', conversationId);
      if (by.type === 'human') {
        for (const l of this.humanReplyListeners) {
          try {
            l({ workspaceId, conversationId, text: clean, userId: by.id ?? null, escalated: Boolean(conv.escalated_at), draftId: opts.draftId });
          } catch (e) {
            this.log.warn('reply listener failed', { error: String((e as Error)?.message || e) });
          }
        }
      }
      return { messageId: msgId, externalId, sent: true };
    } catch (e) {
      this.db.run(
        `INSERT INTO messages (id, workspace_id, conversation_id, direction, sender, agent_id, text, status, error, run_id, created_at)
         VALUES (?,?,?,'out',?,?,?,'failed',?,?,?)`,
        msgId,
        workspaceId,
        conversationId,
        by.type === 'agent' ? 'agent' : 'human',
        by.type === 'agent' ? (by.id ?? null) : null,
        clean.slice(0, 8000),
        (e as Error).message.slice(0, 500),
        runId ?? null,
        now,
      );
      throw e;
    }
  }
  /**
   * Sends a reply that failed ("Not delivered") again, using the saved text. The same message turns into "sent" on success,
   * or keeps its failed state with the newest reason, so nothing is duplicated in the thread.
   */
  async resendFailed(workspaceId: string, conversationId: string, messageId: string, by: { type: 'agent' | 'human'; id?: string; name?: string }) {
    const msg = this.db.get<{ id: string; text: string; status: string; direction: string }>(
      `SELECT id, text, status, direction FROM messages WHERE id = ? AND conversation_id = ? AND workspace_id = ?`,
      messageId,
      conversationId,
      workspaceId,
    );
    if (!msg || msg.direction !== 'out') throw notFound('Message');
    if (msg.status !== 'failed') throw conflict('This message was already delivered.');
    if (this.resending.has(messageId)) throw conflict('This message is already being sent.');
    const conv = this.db.get<any>(
      `SELECT c.*, ct.external_id AS contact_external_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = ? AND c.workspace_id = ?`,
      conversationId,
      workspaceId,
    );
    if (!conv) throw notFound('Conversation');
    const action = SEND_ACTION[conv.channel];
    if (!action) throw badRequest(`Replies are not supported on ${conv.channel}.`);
    if (!conv.connection_id) throw conflict('The app connection for this conversation was removed. Reconnect it to reply.');
    this.resending.add(messageId);
    try {
      const result: any = await this.connections.runAction(conv.connection_id, action, { recipient_id: conv.contact_external_id, text: msg.text });
      const externalId = result?.messageIds?.[0] ?? result?.messageId ?? null;
      const now = nowIso();
      this.db.run(`UPDATE messages SET status = 'sent', error = NULL, external_id = ?, created_at = ? WHERE id = ?`, externalId ? String(externalId) : null, now, messageId);
      this.db.run(`UPDATE conversations SET last_message_at = ?, last_preview = ?, unread_count = 0, waiting_since = NULL, sla_alerted_at = NULL WHERE id = ?`, now, msg.text.slice(0, 140), conversationId);
      this.audit.log({ workspaceId, actor: { type: 'user', id: by.id, name: by.name }, action: 'inbox.reply_resent', target: { type: 'conversation', id: conversationId }, detail: { channel: conv.channel, chars: msg.text.length } });
      return { messageId, externalId, sent: true };
    } catch (e) {
      this.db.run(`UPDATE messages SET error = ? WHERE id = ?`, (e as Error).message.slice(0, 500), messageId);
      throw e;
    } finally {
      this.resending.delete(messageId);
    }
  }
}
