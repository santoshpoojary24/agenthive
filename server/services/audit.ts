import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';

export interface Actor {
  type: 'user' | 'agent' | 'system' | 'webhook';
  id?: string;
  name?: string;
}

export interface AuditEntry {
  id: number;
  workspaceId: string | null;
  actorType: Actor['type'];
  actorId: string | null;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: unknown;
  ip: string | null;
  createdAt: string;
}

/** Append-only audit trail (the table itself rejects UPDATE/DELETE via triggers). */
export class AuditService {
  constructor(private readonly db: Db) {}

  log(entry: {
    workspaceId?: string | null;
    actor: Actor;
    action: string;
    target?: { type: string; id?: string };
    detail?: unknown;
    ip?: string;
  }): void {
    this.db.run(
      `INSERT INTO audit_log (workspace_id, actor_type, actor_id, actor_name, action, target_type, target_id, detail_json, ip, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      entry.workspaceId ?? null,
      entry.actor.type,
      entry.actor.id ?? null,
      entry.actor.name ?? null,
      entry.action,
      entry.target?.type ?? null,
      entry.target?.id ?? null,
      entry.detail === undefined ? null : toJson(entry.detail),
      entry.ip ?? null,
      nowIso(),
    );
  }

  list(workspaceId: string, opts: { limit?: number; beforeId?: number; actionPrefix?: string } = {}): AuditEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = this.db.all<any>(
      `SELECT * FROM audit_log WHERE workspace_id = ? AND (? IS NULL OR id < ?) AND (? IS NULL OR action LIKE ?)
       ORDER BY id DESC LIMIT ?`,
      workspaceId,
      opts.beforeId ?? null,
      opts.beforeId ?? null,
      opts.actionPrefix ?? null,
      opts.actionPrefix ? `${opts.actionPrefix}%` : null,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      actorType: r.actor_type,
      actorId: r.actor_id,
      actorName: r.actor_name,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      detail: parseJson(r.detail_json, null),
      ip: r.ip,
      createdAt: r.created_at,
    }));
  }
}
