import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { camel } from '../lib/rows.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import type { Actor, AuditService } from './audit.ts';
import type { NotificationService } from './notifications.ts';

export interface ApprovalRow {
  id: string;
  workspace_id: string;
  kind: 'action' | 'gate';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  title: string;
  summary: string | null;
  agent_id: string | null;
  task_id: string | null;
  run_id: string | null;
  node_id: string | null;
  payload_json: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface ApprovalView {
  id: string;
  workspaceId: string;
  kind: 'action' | 'gate';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  title: string;
  summary: string | null;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  runId: string | null;
  nodeId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  expiresAt: string | null;
  payload: Record<string, any>;
}

export type DecisionHandler = (approval: ApprovalView, decision: 'approved' | 'rejected' | 'expired') => Promise<void>;
export type CreatedHandler = (approval: ApprovalView) => void;

const EXPIRY_DAYS = 7;

export class ApprovalService {
  private handlers: DecisionHandler[] = [];
  private createdHandlers: CreatedHandler[] = [];

  constructor(private readonly db: Db, private readonly audit: AuditService, private readonly notifications: NotificationService) {}

  onDecision(h: DecisionHandler): void {
    this.handlers.push(h);
  }

  /** Be told whenever a new request is waiting for a person (used to alert phones). Must not throw. */
  onCreated(h: CreatedHandler): void {
    this.createdHandlers.push(h);
  }

  private view(r: ApprovalRow & { agent_name?: string | null }): ApprovalView {
    const { payload_json, ...rest } = r;
    return { ...(camel(rest) as Omit<ApprovalView, 'payload'>), payload: parseJson(payload_json, {}) };
  }

  create(a: {
    workspaceId: string;
    kind: 'action' | 'gate';
    title: string;
    summary?: string;
    agentId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    nodeId?: string | null;
    payload: Record<string, unknown>;
  }): ApprovalView {
    const id = newId('apr');
    const now = nowIso();
    this.db.run(
      `INSERT INTO approvals (id, workspace_id, kind, status, title, summary, agent_id, task_id, run_id, node_id, payload_json, created_at, expires_at)
       VALUES (?,?,?,'pending',?,?,?,?,?,?,?,?,?)`,
      id,
      a.workspaceId,
      a.kind,
      a.title.slice(0, 300),
      a.summary?.slice(0, 2000) ?? null,
      a.agentId ?? null,
      a.taskId ?? null,
      a.runId ?? null,
      a.nodeId ?? null,
      toJson(a.payload),
      now,
      new Date(Date.now() + EXPIRY_DAYS * 864e5).toISOString(),
    );
    this.notifications.create({ workspaceId: a.workspaceId, kind: 'approval', title: `Approval needed: ${a.title}`, body: a.summary, link: '/approvals' });
    const created = this.get(a.workspaceId, id);
    for (const h of this.createdHandlers) {
      try {
        h(created);
      } catch {
        /* an alert problem must never stop the request from being created */
      }
    }
    return created;
  }

  get(workspaceId: string, id: string): ApprovalView {
    const r = this.db.get<ApprovalRow & { agent_name: string | null }>(
      `SELECT p.*, a.name AS agent_name FROM approvals p LEFT JOIN agents a ON a.id = p.agent_id WHERE p.id = ? AND p.workspace_id = ?`,
      id,
      workspaceId,
    );
    if (!r) throw notFound('Approval');
    return this.view(r);
  }

  list(workspaceId: string, status?: string, limit = 100): ApprovalView[] {
    const rows = this.db.all<ApprovalRow & { agent_name: string | null }>(
      `SELECT p.*, a.name AS agent_name FROM approvals p LEFT JOIN agents a ON a.id = p.agent_id
       WHERE p.workspace_id = ? AND (? IS NULL OR p.status = ?) ORDER BY p.created_at DESC LIMIT ?`,
      workspaceId,
      status ?? null,
      status ?? null,
      Math.min(limit, 200),
    );
    return rows.map((r) => this.view(r));
  }

  pendingCount(workspaceId: string): number {
    return this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM approvals WHERE workspace_id = ? AND status = 'pending'`, workspaceId)?.c ?? 0;
  }

  async decide(workspaceId: string, id: string, decision: 'approved' | 'rejected', actor: Actor & { id: string }, note?: string): Promise<ApprovalView> {
    if (decision !== 'approved' && decision !== 'rejected') throw badRequest('Decision must be approved or rejected.');
    const before = this.get(workspaceId, id);
    // Atomic transition guards against double-clicks and races
    const r = this.db.run(
      `UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND workspace_id = ? AND status = 'pending'`,
      decision,
      actor.id,
      nowIso(),
      note?.slice(0, 2000) ?? null,
      id,
      workspaceId,
    );
    if (r.changes === 0) throw conflict(`This request was already ${before.status}.`);
    const after = this.get(workspaceId, id);
    this.audit.log({ workspaceId, actor, action: `approval.${decision}`, target: { type: 'approval', id }, detail: { title: after.title, note } });
    for (const h of this.handlers) await h(after, decision);
    return after;
  }

  /** Expire stale requests so waiting tasks and runs never hang forever. */
  async expireOld(): Promise<number> {
    const rows = this.db.all<ApprovalRow>(`SELECT * FROM approvals WHERE status = 'pending' AND expires_at < ?`, nowIso());
    for (const r of rows) {
      const changed = this.db.run(`UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'`, nowIso(), r.id).changes;
      if (!changed) continue;
      const v = this.get(r.workspace_id, r.id);
      for (const h of this.handlers) await h(v, 'expired');
    }
    return rows.length;
  }
}
