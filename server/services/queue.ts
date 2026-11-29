import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { UpstreamError } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import { LlmError } from './llm/types.ts';

export type JobHandler = (payload: any, job: { id: string; attempts: number; workspaceId: string | null }) => Promise<void>;

export function isRetryable(e: unknown): boolean {
  if (e instanceof LlmError) return e.retryable;
  if (e instanceof UpstreamError) return e.status === 0 || e.status === 429 || e.status >= 500;
  if (e instanceof AppError) return /rate_limited$/.test(e.code) || /unreachable$/.test(e.code) || (e.status === 503 && e.code === 'unavailable');
  if (e instanceof Error) {
    const msg = e.message;
    if (/SQLITE_BUSY|database is locked|Timed out waiting for Supabase PostgreSQL|Connection terminated|socket closed|ECONNRESET|ETIMEDOUT/i.test(msg)) {
      return true;
    }
  }
  return false;
}

interface JobRow {
  id: string;
  workspace_id: string | null;
  type: string;
  payload_json: string;
  attempts: number;
  max_attempts: number;
}

/**
 * Durable job queue on SQLite. Jobs survive restarts; a worker loop claims due jobs atomically.
 * Handlers must be idempotent: a job may run again after a crash.
 */
export class JobQueue {
  private handlers = new Map<string, JobHandler>();
  private timer?: NodeJS.Timeout;
  private running = 0;
  private stopping = false;
  private readonly workerId = newId('wrk', 8);
  private waiters: (() => void)[] = [];
  /** While the queue is empty it does not look again until this time (enqueue() and finished jobs reset it). */
  private sleepUntil = 0;

  constructor(
    private readonly db: Db,
    private readonly log: Logger,
    private readonly concurrency: number,
    private readonly pollMs = 400,
  ) {}

  register(type: string, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  enqueue(type: string, payload: unknown, opts: { runAt?: Date; dedupeKey?: string; workspaceId?: string | null; maxAttempts?: number } = {}): string | null {
    const id = newId('job');
    try {
      this.db.run(
        `INSERT INTO jobs (id, workspace_id, type, payload_json, status, run_at, max_attempts, dedupe_key, created_at)
         VALUES (?,?,?,?,'queued',?,?,?,?)`,
        id,
        opts.workspaceId ?? null,
        type,
        toJson(payload),
        (opts.runAt ?? new Date()).toISOString(),
        opts.maxAttempts ?? 4,
        opts.dedupeKey ?? null,
        nowIso(),
      );
    } catch (e) {
      if (opts.dedupeKey && /UNIQUE/i.test(String((e as Error).message))) return null; // already queued/processed
      throw e;
    }
    this.kick();
    return id;
  }

  /** Wake the loop right away (so triggers fire instantly instead of waiting for the next poll). */
  kick(): void {
    this.sleepUntil = 0;
    if (this.stopping || !this.timer) return;
    setImmediate(() => void this.tick());
  }

  start(): void {
    if (this.timer) return;
    this.recoverStale(0);
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref();
    void this.tick();
  }

  /** Re-queue jobs stuck in "running" (e.g. the process crashed mid-job). */
  recoverStale(olderThanMs = 10 * 60_000): number {
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    const r = this.db.run(`UPDATE jobs SET status = 'queued', locked_by = NULL, locked_at = NULL WHERE status = 'running' AND locked_at <= ?`, cutoff);
    if (r.changes) {
      this.log.warn('recovered stale jobs', { count: r.changes });
      this.kick();
    }
    return r.changes;
  }

  private claim(): JobRow | undefined {
    // One cheap read first. An empty queue used to open a write transaction on every poll (and on a network database that
    // is several blocking round trips, several times a second). Now an idle queue costs one query, and then rests.
    const next = this.db.get<{ next: string | null }>(`SELECT MIN(run_at) AS next FROM jobs WHERE status = 'queued'`)?.next ?? null;
    const idleMs = this.pollMs * 5;
    if (!next) {
      this.sleepUntil = Date.now() + idleMs;
      return undefined;
    }
    const wait = new Date(next).getTime() - Date.now();
    if (wait > 0) {
      this.sleepUntil = Date.now() + Math.min(idleMs, wait);
      return undefined;
    }
    return this.db.tx(() => {
      const now = nowIso();
      const row = this.db.get<JobRow>(`SELECT * FROM jobs WHERE status = 'queued' AND run_at <= ? ORDER BY run_at, created_at LIMIT 1`, now);
      if (!row) return undefined;
      this.db.run(`UPDATE jobs SET status='running', locked_by=?, locked_at=?, attempts = attempts + 1 WHERE id=?`, this.workerId, now, row.id);
      return { ...row, attempts: row.attempts + 1 };
    });
  }

  private async tick(): Promise<void> {
    if (this.stopping || Date.now() < this.sleepUntil) return;
    while (this.running < this.concurrency && !this.stopping) {
      const job = this.claim();
      if (!job) return;
      this.running++;
      void this.execute(job).finally(() => {
        this.running--;
        if (this.running === 0) this.waiters.splice(0).forEach((w) => w());
        this.kick();
      });
    }
  }

  private async execute(job: JobRow): Promise<void> {
    const handler = this.handlers.get(job.type);
    const log = this.log.child({ job: job.id, type: job.type });
    if (!handler) {
      this.db.run(`UPDATE jobs SET status='failed', last_error=?, finished_at=? WHERE id=?`, `No handler for ${job.type}`, nowIso(), job.id);
      log.error('job has no handler');
      return;
    }
    try {
      await handler(parseJson(job.payload_json, {}), { id: job.id, attempts: job.attempts, workspaceId: job.workspace_id });
      this.db.run(`UPDATE jobs SET status='done', finished_at=?, last_error=NULL WHERE id=?`, nowIso(), job.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isRetryable(e) && job.attempts < job.max_attempts) {
        const delay = Math.min(5 * 60_000, 2000 * 2 ** (job.attempts - 1)) + Math.random() * 500;
        this.db.run(`UPDATE jobs SET status='queued', run_at=?, last_error=?, locked_by=NULL, locked_at=NULL WHERE id=?`, new Date(Date.now() + delay).toISOString(), msg.slice(0, 500), job.id);
        log.warn('job failed, will retry', { attempt: job.attempts, retryInMs: Math.round(delay), error: msg });
      } else {
        this.db.run(`UPDATE jobs SET status='failed', last_error=?, finished_at=? WHERE id=?`, msg.slice(0, 500), nowIso(), job.id);
        log.error('job failed', { attempt: job.attempts, error: msg });
      }
    }
  }

  /** Stop taking new jobs and wait (up to timeoutMs) for in-flight ones. */
  async stop(timeoutMs = 15_000): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.running === 0) return;
    await Promise.race([new Promise<void>((r) => this.waiters.push(r)), new Promise<void>((r) => setTimeout(r, timeoutMs).unref())]);
  }

  /** Resolves when no job is queued-and-due or running. Useful in tests. */
  async idle(timeoutMs = 10_000): Promise<void> {
    const start = Date.now();
    for (;;) {
      const pending = this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM jobs WHERE status = 'running' OR (status = 'queued' AND run_at <= ?)`, nowIso())?.c ?? 0;
      if (pending === 0 && this.running === 0) return;
      if (Date.now() - start > timeoutMs) throw new Error('Queue did not become idle in time');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  stats() {
    return this.db.all<{ status: string; c: number }>(`SELECT status, COUNT(*) AS c FROM jobs GROUP BY status`);
  }

  /** Housekeeping: drop finished jobs older than N days. */
  prune(days = 7): void {
    this.db.run(`DELETE FROM jobs WHERE status IN ('done','failed') AND finished_at < ?`, new Date(Date.now() - days * 864e5).toISOString());
  }
}
