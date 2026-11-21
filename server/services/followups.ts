import type { Db } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import type { Logger } from '../lib/logger.ts';
import type { AgentService } from './agents.ts';
import type { ApprovalService, ApprovalView } from './approvals.ts';
import type { AuditService } from './audit.ts';
import type { InboxService } from './inbox.ts';
import { buyingInterest, isOptOut } from './priority.ts';
import type { ReplyWriter } from './reply-writer.ts';
import { hm, localParts, type WsSettings } from './ws-settings.ts';

/** Instagram and WhatsApp only deliver free-form messages for 24 hours after the customer last wrote. We stop an hour short. */
const WINDOW_MS = 23 * 3_600_000;
const MAX_PER_RUN = 20;

/** True while it is "quiet time" in the workspace's own time zone. Start equal to end means there is no quiet time. */
export function inQuietHours(now: Date, tz: string, start: string, end: string): boolean {
  const s = hm(start);
  const e = hm(end);
  if (Number.isNaN(s) || Number.isNaN(e) || s === e) return false;
  const m = localParts(now, tz).minutes;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

export interface FollowupSummary {
  sent: number;
  replied: number;
  waitingForApproval: number;
  recent: { id: string; conversationId: string; customer: string; text: string; status: string; createdAt: string; replied: boolean }[];
}

/**
 * Sales follow-ups: a customer who showed interest and then went quiet gets one gentle nudge, written by the same
 * employee who was chatting. Only when they are not asked to stay away, only inside the 24-hour window and outside quiet hours.
 */
export class FollowupService {
  constructor(
    private readonly db: Db,
    private readonly settings: WsSettings,
    private readonly writer: ReplyWriter,
    private readonly inbox: InboxService,
    private readonly agents: AgentService,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditService,
    private readonly log: Logger,
  ) {
    this.approvals.onDecision((a, d) => this.onApproval(a, d));
  }

  /** One pass over every workspace that turned follow-ups on. Returns how many messages went out (or were queued for approval). */
  async run(now = new Date()): Promise<{ sent: number; asked: number; skipped: number }> {
    const totals = { sent: 0, asked: 0, skipped: 0 };
    const workspaces = this.db.all<{ id: string; timezone: string }>('SELECT id, timezone FROM workspaces WHERE paused = 0');
    for (const w of workspaces) {
      const f = this.settings.section(w.id, 'followups');
      if (!f.enabled) continue;
      const calls = this.settings.section(w.id, 'calls');
      if (inQuietHours(now, w.timezone, calls.quietStart, calls.quietEnd)) continue;
      try {
        const r = await this.runWorkspace(w.id, now);
        totals.sent += r.sent;
        totals.asked += r.asked;
        totals.skipped += r.skipped;
      } catch (e) {
        this.log.warn('follow-ups failed for a workspace', { workspaceId: w.id, error: String((e as Error)?.message || e) });
      }
    }
    return totals;
  }

  private async runWorkspace(ws: string, now: Date) {
    const f = this.settings.section(ws, 'followups');
    const out = { sent: 0, asked: 0, skipped: 0 };
    const quietFor = new Date(now.getTime() - f.afterHours * 3_600_000).toISOString();
    const recent = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const rows = this.db.all<any>(
      `SELECT c.*, ct.person_id AS person_id, ct.name AS contact_name
         FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
        WHERE c.workspace_id = ? AND c.status = 'open' AND c.handler = 'ai' AND c.followups_sent < ?
          AND c.last_message_at <= ? AND c.last_message_at >= ?
          AND (c.last_followup_at IS NULL OR c.last_followup_at <= ?)
          AND (SELECT direction || sender FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1) = 'outagent'
        ORDER BY c.last_message_at DESC LIMIT 80`,
      ws,
      f.max,
      quietFor,
      recent,
      quietFor,
    );
    for (const c of rows) {
      if (out.sent + out.asked >= MAX_PER_RUN) break;
      if (!this.eligible(c, now)) {
        out.skipped++;
        continue;
      }
      try {
        const r = await this.followUp(ws, c, f.agentId, now);
        if (r === 'sent') out.sent++;
        else if (r === 'asked') out.asked++;
        else out.skipped++;
      } catch (e) {
        // The employee could not write one right now (no key, over budget…). Try again on the next pass.
        this.log.warn('follow-up skipped', { conversationId: c.id, error: String((e as Error)?.message || e) });
        out.skipped++;
      }
    }
    return out;
  }

  /** The rules that keep follow-ups polite and legal-ish. */
  private eligible(c: any, now: Date): boolean {
    if (c.channel === 'instagram' || c.channel === 'whatsapp') {
      if (!c.last_inbound_at || now.getTime() - new Date(c.last_inbound_at).getTime() > WINDOW_MS) return false;
    }
    if (c.person_id) {
      const p = this.db.get<{ do_not_contact: number }>('SELECT do_not_contact FROM people WHERE id = ?', c.person_id);
      if (p?.do_not_contact) return false;
    }
    const said = this.db
      .all<{ text: string }>(`SELECT text FROM messages WHERE conversation_id = ? AND direction = 'in' ORDER BY created_at DESC, rowid DESC LIMIT 3`, c.id)
      .map((m) => m.text)
      .reverse();
    if (!said.length || said.some((t) => isOptOut(t))) return false;
    return buyingInterest(said);
  }

  private async followUp(ws: string, c: any, agentId: string | null, now: Date): Promise<'sent' | 'asked' | 'skipped'> {
    const w = await this.writer.compose(ws, c.id, 'followup', null, agentId);
    const stamp = now.toISOString();
    const mark = () => this.db.run('UPDATE conversations SET followups_sent = followups_sent + 1, last_followup_at = ? WHERE id = ?', stamp, c.id);
    const record = (status: string, approvalId?: string) =>
      this.db.run(`INSERT INTO followups (id, workspace_id, conversation_id, agent_id, text, status, approval_id, created_at) VALUES (?,?,?,?,?,?,?,?)`, newId('fup'), ws, c.id, w.agentId, w.text, status, approvalId ?? null, new Date().toISOString());
    // Not sure what to say? Better to stay quiet than to guess.
    if (w.escalate) {
      mark();
      record('skipped');
      return 'skipped';
    }
    const agent = this.agents.row(ws, w.agentId);
    if (agent.autonomy === 'ask') {
      const a = this.approvals.create({
        workspaceId: ws,
        kind: 'action',
        title: `Follow up with ${c.contact_name || 'a customer'}`,
        summary: w.text,
        agentId: w.agentId,
        payload: { type: 'followup', conversationId: c.id, text: w.text },
      });
      mark();
      record('pending_approval', a.id);
      return 'asked';
    }
    await this.inbox.sendReply(ws, c.id, w.text, { type: 'agent', id: agent.id, name: agent.name }, null);
    mark();
    record('sent');
    this.audit.log({ workspaceId: ws, actor: { type: 'agent', id: agent.id, name: agent.name }, action: 'followup.sent', target: { type: 'conversation', id: c.id } });
    return 'sent';
  }

  private async onApproval(a: ApprovalView, decision: 'approved' | 'rejected' | 'expired'): Promise<void> {
    if (a.payload?.type !== 'followup') return;
    const convId = String(a.payload.conversationId);
    const row = this.db.get<{ id: string }>('SELECT id FROM followups WHERE approval_id = ?', a.id);
    if (decision !== 'approved') {
      if (row) this.db.run(`UPDATE followups SET status = 'rejected' WHERE id = ?`, row.id);
      return;
    }
    const conv = this.db.get<any>('SELECT status, handler FROM conversations WHERE id = ? AND workspace_id = ?', convId, a.workspaceId);
    const last = this.db.get<{ direction: string }>('SELECT direction FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', convId);
    // If the customer wrote back, or a person took over, meanwhile, the nudge is no longer needed.
    if (!conv || conv.status !== 'open' || conv.handler !== 'ai' || last?.direction === 'in') {
      if (row) this.db.run(`UPDATE followups SET status = 'skipped' WHERE id = ?`, row.id);
      return;
    }
    const agent = a.agentId ? this.db.get<{ id: string; name: string }>('SELECT id, name FROM agents WHERE id = ?', a.agentId) : undefined;
    await this.inbox.sendReply(a.workspaceId, convId, String(a.payload.text), { type: 'agent', id: agent?.id, name: agent?.name ?? 'AI employee' }, null);
    if (row) this.db.run(`UPDATE followups SET status = 'sent' WHERE id = ?`, row.id);
    this.audit.log({ workspaceId: a.workspaceId, actor: { type: 'agent', id: agent?.id, name: agent?.name }, action: 'followup.sent', target: { type: 'conversation', id: convId } });
  }

  /** Last 7 days: how many nudges went out and how many customers wrote back afterwards. */
  summary(ws: string): FollowupSummary {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rows = this.db.all<any>(
      `SELECT f.id, f.conversation_id, f.text, f.status, f.created_at, COALESCE(ct.name, ct.handle, ct.external_id) AS customer,
              EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = f.conversation_id AND m.direction = 'in' AND m.created_at > f.created_at) AS replied
         FROM followups f JOIN conversations c ON c.id = f.conversation_id JOIN contacts ct ON ct.id = c.contact_id
        WHERE f.workspace_id = ? AND f.created_at >= ? AND f.status != 'skipped' ORDER BY f.created_at DESC LIMIT 100`,
      ws,
      since,
    );
    return {
      sent: rows.filter((r) => r.status === 'sent').length,
      replied: rows.filter((r) => r.status === 'sent' && r.replied).length,
      waitingForApproval: rows.filter((r) => r.status === 'pending_approval').length,
      recent: rows.slice(0, 8).map((r) => ({ id: r.id, conversationId: r.conversation_id, customer: r.customer ?? 'Customer', text: r.text, status: r.status, createdAt: r.created_at, replied: Boolean(r.replied) })),
    };
  }
}
