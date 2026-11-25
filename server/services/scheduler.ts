import type { Db } from '../db/index.ts';
import { nowIso } from '../db/index.ts';
import type { Logger } from '../lib/logger.ts';
import { CONNECTORS } from '../connectors/registry.ts';
import type { ApprovalService } from './approvals.ts';
import type { AuthService } from './auth.ts';
import type { AutomationService } from './automations/service.ts';
import type { ConnectionRow, ConnectionService } from './connections.ts';
import type { JobQueue } from './queue.ts';
import type { WebhookService } from './webhooks.ts';

interface Deps {
  db: Db;
  log: Logger;
  queue: JobQueue;
  automations: AutomationService;
  connections: ConnectionService;
  webhooks: WebhookService;
  approvals: ApprovalService;
  auth: AuthService;
}

/**
 * The heartbeat of the server. Every few seconds it:
 *  - starts automations whose schedule is due (each firing is claimed atomically)
 *  - pulls new messages/emails from apps that cannot push (Telegram without HTTPS, Gmail)
 * and less often: expires old approvals, renews tokens, recovers stuck jobs, prunes old rows.
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private polling = new Set<string>();
  private lastPoll = new Map<string, number>();
  private lastMinute = 0;
  private lastHour = 0;
  private periodic: { name: string; everyMs: number; fn: (now: Date) => unknown; last: number }[] = [];

  constructor(private readonly d: Deps, private readonly tickMs = 5000) {}

  /** Register background work that should run about every `everyMs` (features add their own: follow-ups, reminders, reports). */
  every(name: string, everyMs: number, fn: (now: Date) => unknown): void {
    this.periodic.push({ name, everyMs, fn, last: 0 });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass. Safe to call manually (tests do). Never throws. */
  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      try {
        this.d.automations.fireDueSchedules(now);
      } catch (e) {
        this.d.log.error('schedule tick failed', { error: (e as Error).message });
      }
      await this.pollConnections(now.getTime());
      for (const job of this.periodic) {
        if (now.getTime() - job.last < job.everyMs) continue;
        job.last = now.getTime();
        await this.safely(job.name, () => job.fn(now));
      }

      if (now.getTime() - this.lastMinute >= 60_000) {
        this.lastMinute = now.getTime();
        await this.safely('approvals.expire', () => this.d.approvals.expireOld());
        this.safely('jobs.recover', () => this.d.queue.recoverStale());
      }
      if (now.getTime() - this.lastHour >= 3600_000) {
        this.lastHour = now.getTime();
        await this.safely('tokens.refresh', () => this.d.connections.refreshDueTokens());
        this.safely('housekeeping', () => this.housekeeping());
      }
    } finally {
      this.ticking = false;
    }
  }

  private async safely<T>(what: string, fn: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (e) {
      this.d.log.error(`${what} failed`, { error: (e as Error).message });
      return undefined;
    }
  }

  runHousekeeping(): void {
    this.housekeeping();
  }

  private housekeeping(): void {
    this.d.queue.prune(7);
    this.d.auth.pruneSessions();
    this.d.webhooks.prune(14);
    const d30 = new Date(Date.now() - 30 * 864e5).toISOString();
    const d90 = new Date(Date.now() - 90 * 864e5).toISOString();
    const d365 = new Date(Date.now() - 365 * 864e5).toISOString();
    this.d.db.run('DELETE FROM oauth_states WHERE expires_at < ?', nowIso());
    this.d.db.run('DELETE FROM invites WHERE expires_at < ? AND accepted_at IS NULL', d30);
    this.d.db.run('DELETE FROM notifications WHERE created_at < ?', d90);
    // Prune closed/expired device pairing requests, resolved followups, anonymous consents, and aged resolved tickets.
    this.d.db.run(`DELETE FROM device_codes WHERE status != 'pending' AND created_at < ?`, d30);
    this.d.db.run('DELETE FROM consent_records WHERE user_id IS NULL AND created_at < ?', d365);
    this.d.db.run('DELETE FROM dpdp_requests WHERE resolved_at IS NOT NULL AND resolved_at < ?', d365);
    this.d.db.run('DELETE FROM grievance_tickets WHERE resolved_at IS NOT NULL AND resolved_at < ?', d365);
    // keep run history bounded (but never touch runs that are still in flight)
    this.d.db.run(`DELETE FROM automation_runs WHERE finished_at IS NOT NULL AND finished_at < ?`, d90);
  }

  /* --------------------------------- polling --------------------------------- */

  private pollTargets(): ConnectionRow[] {
    const listened = new Set<string>();
    for (const a of this.d.db.all<{ trigger_config_json: string }>(`SELECT trigger_config_json FROM automations WHERE status = 'active' AND trigger_type = 'trigger.app_event'`)) {
      try {
        const id = JSON.parse(a.trigger_config_json)?.connectionId;
        if (id) listened.add(String(id));
      } catch {
        /* ignore */
      }
    }
    const providers = CONNECTORS.filter((c) => c.poll).map((c) => c.key);
    if (!providers.length) return [];
    const rows = this.d.db.all<ConnectionRow>(`SELECT * FROM connections WHERE status = 'connected' AND provider IN (${providers.map(() => '?').join(',')})`, ...providers);
    return rows.filter((r) => {
      const def = CONNECTORS.find((c) => c.key === r.provider)!;
      return def.channel || listened.has(r.id); // channels always feed the Inbox; others only when someone listens
    });
  }

  async pollConnections(nowMs = Date.now()): Promise<number> {
    let delivered = 0;
    const jobs: Promise<void>[] = [];
    for (const row of this.pollTargets()) {
      const def = CONNECTORS.find((c) => c.key === row.provider)!;
      const every = (def.poll!.intervalSec ?? 30) * 1000;
      if (this.polling.has(row.id) || nowMs - (this.lastPoll.get(row.id) ?? 0) < every) continue;
      this.lastPoll.set(row.id, nowMs);
      this.polling.add(row.id);
      jobs.push(
        (async () => {
          try {
            delivered += await this.pollOne(row.id);
          } catch (e) {
            this.d.log.warn('poll failed', { provider: row.provider, connection: row.id, error: (e as Error).message });
          } finally {
            this.polling.delete(row.id);
          }
        })(),
      );
    }
    await Promise.all(jobs);
    return delivered;
  }

  /** Pull once for one connection and deliver what is new. Returns the number of new events handled. */
  async pollOne(connectionId: string): Promise<number> {
    const row = this.d.connections.rowById(connectionId);
    if (!row) return 0;
    const def = CONNECTORS.find((c) => c.key === row.provider);
    if (!def?.poll) return 0;
    const out = await this.d.connections.withContext(connectionId, async (ctx) => {
      if (def.poll!.when && !def.poll!.when(ctx)) return null;
      const cursor = (ctx.connection.meta.pollCursor as string | undefined) ?? undefined;
      return def.poll!.run(ctx, cursor);
    });
    if (!out) return 0;
    // Save the cursor only after delivery so a crash re-delivers (events are de-duplicated).
    const n = await this.d.webhooks.deliver(row, out.events);
    if (out.cursor !== undefined) this.d.connections.setMeta(connectionId, { pollCursor: out.cursor });
    return n;
  }
}
