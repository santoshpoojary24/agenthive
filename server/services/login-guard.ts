import type { Db } from '../db/index.ts';
import { sha256Hex } from '../lib/crypto.ts';

/** [failures so far, seconds locked]. The last row that applies wins. */
export type Schedule = readonly (readonly [number, number])[];

/** A person guessing a password or a code: five misses trigger progressively longer account pauses. */
export const PER_ACCOUNT: Schedule = [
  [5, 60],
  [6, 120],
  [7, 300],
  [8, 600],
  [9, 1200],
  [10, 1800],
  [11, 3600],
];
/** One network address (an office can share one, so this is far looser than per account). */
export const PER_ADDRESS: Schedule = [
  [30, 900],
  [60, 3600],
];
/** Misses are forgotten after an hour of quiet. */
const FORGET_AFTER_MS = 3_600_000;

/**
 * Brute-force protection that survives restarts. Keys are hashes, and an email that has no account is counted and
 * locked exactly like one that does, so the behaviour never reveals whether an account exists.
 */
export class LoginGuard {
  constructor(private readonly db: Db) {}

  static key(kind: 'acct' | 'ip' | 'mfa', value: string): string {
    return `${kind}:${sha256Hex(`${kind}|${String(value).trim().toLowerCase()}`).slice(0, 32)}`;
  }

  /** Whole seconds until the longest lock among these keys ends, or 0 when none applies. */
  lockedFor(keys: string[], now = Date.now()): number {
    let wait = 0;
    for (const k of keys) {
      const row = this.db.get<{ locked_until: string | null }>('SELECT locked_until FROM login_attempts WHERE key = ?', k);
      if (row?.locked_until) wait = Math.max(wait, Math.ceil((new Date(row.locked_until).getTime() - now) / 1000));
    }
    return Math.max(0, wait);
  }

  /** Counts one miss. Returns the lock it caused, in seconds (0 if none). */
  fail(key: string, schedule: Schedule, now = Date.now()): number {
    const row = this.db.get<{ failures: number; updated_at: string }>('SELECT failures, updated_at FROM login_attempts WHERE key = ?', key);
    const stale = !row || now - new Date(row.updated_at).getTime() > FORGET_AFTER_MS;
    const failures = (stale ? 0 : row!.failures) + 1;
    let lock = 0;
    for (const [n, sec] of schedule) if (failures >= n) lock = sec;
    this.db.run(
      `INSERT INTO login_attempts (key, failures, locked_until, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
      key,
      failures,
      lock ? new Date(now + lock * 1000).toISOString() : null,
      new Date(now).toISOString(),
    );
    return lock;
  }

  clear(key: string): void {
    this.db.run('DELETE FROM login_attempts WHERE key = ?', key);
  }

  prune(now = Date.now()): void {
    this.db.run('DELETE FROM login_attempts WHERE updated_at < ? AND (locked_until IS NULL OR locked_until < ?)', new Date(now - FORGET_AFTER_MS).toISOString(), new Date(now).toISOString());
  }
}

export const minutesWord = (sec: number) => {
  const m = Math.max(1, Math.ceil(sec / 60));
  return m === 1 ? 'a minute' : `${m} minutes`;
};
