import { type Db, nowIso } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';

export interface NotificationRow {
  id: string;
  workspace_id: string;
  user_id: string | null;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export class NotificationService {
  constructor(private readonly db: Db) {}

  create(n: { workspaceId: string; userId?: string | null; kind: string; title: string; body?: string; link?: string; dedupe?: boolean }): string | null {
    if (n.dedupe) {
      const existing = this.db.get(
        `SELECT id FROM notifications WHERE workspace_id = ? AND kind = ? AND title = ? AND read_at IS NULL`,
        n.workspaceId,
        n.kind,
        n.title,
      );
      if (existing) return null;
    }
    const id = newId('ntf');
    this.db.run(
      'INSERT INTO notifications (id, workspace_id, user_id, kind, title, body, link, created_at) VALUES (?,?,?,?,?,?,?,?)',
      id,
      n.workspaceId,
      n.userId ?? null,
      n.kind,
      n.title,
      n.body ?? null,
      n.link ?? null,
      nowIso(),
    );
    return id;
  }

  list(workspaceId: string, userId: string, limit = 50): NotificationRow[] {
    return this.db.all<NotificationRow>(
      `SELECT * FROM notifications WHERE workspace_id = ? AND (user_id IS NULL OR user_id = ?) ORDER BY created_at DESC LIMIT ?`,
      workspaceId,
      userId,
      Math.min(limit, 200),
    );
  }

  unreadCount(workspaceId: string, userId: string): number {
    return (
      this.db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM notifications WHERE workspace_id = ? AND (user_id IS NULL OR user_id = ?) AND read_at IS NULL`,
        workspaceId,
        userId,
      )?.c ?? 0
    );
  }

  markRead(workspaceId: string, userId: string, id?: string): void {
    if (id) {
      this.db.run(
        `UPDATE notifications SET read_at = ? WHERE id = ? AND workspace_id = ? AND (user_id IS NULL OR user_id = ?)`,
        nowIso(),
        id,
        workspaceId,
        userId,
      );
    } else {
      this.db.run(
        `UPDATE notifications SET read_at = ? WHERE workspace_id = ? AND (user_id IS NULL OR user_id = ?) AND read_at IS NULL`,
        nowIso(),
        workspaceId,
        userId,
      );
    }
  }

  delete(workspaceId: string, userId: string, id: string): void {
    this.db.run(
      `DELETE FROM notifications WHERE id = ? AND workspace_id = ? AND (user_id IS NULL OR user_id = ?)`,
      id,
      workspaceId,
      userId,
    );
  }
}
