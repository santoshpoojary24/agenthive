import '../lib/silence.ts';
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import { DatabaseSync, type StatementSync } from '../lib/sqlite.ts';
import { MIGRATIONS } from './migrations.ts';

type Param = string | number | bigint | null | boolean | undefined | Uint8Array;
type DbKind = 'sqlite' | 'postgres';

function norm(p: Param): string | number | bigint | null | Uint8Array {
  if (p === undefined) return null;
  if (typeof p === 'boolean') return p ? 1 : 0;
  return p;
}

export function postgresQuery(sql: string): string {
  let query = sql;
  const ignoreConflict = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(query);
  if (ignoreConflict) query = query.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO').replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
  query = query
    .replace(/\b([a-zA-Z0-9_]+\.)?rowid\b/gi, '$1id')
    .replace("COALESCE(json_extract(context_json, '$.hidden'), 0) = 0", "COALESCE((context_json::jsonb ->> 'hidden') IN ('true','1'), false) = false")
    .replace("p.name NOT GLOB '+[0-9]*'", () => "p.name !~ '^\\+[0-9].*$'")
    .replace("p.name NOT GLOB '[0-9][0-9][0-9][0-9][0-9]*'", () => "p.name !~ '^[0-9]{5}.*$'")
    .replace(/GROUP_CONCAT\s*\(\s*DISTINCT\s+([\w.]+)\s*\)/gi, "STRING_AGG(DISTINCT $1, ',')")
    .replace(/MIN\s*\(\s*3\s*,\s*MAX\s*\(\s*priority\s*,\s*1\s*\)\s*\+\s*\?\s*\)/gi, 'LEAST(3, GREATEST(priority, 1) + ?)')
    .replace(/MAX\s*\(\s*priority\s*,\s*2\s*\)/gi, 'GREATEST(priority, 2)')
    .replace(/MAX\s*\(\s*vip\s*,\s*\?\s*\)/gi, 'GREATEST(vip, ?)')
    .replace(/MAX\s*\(\s*do_not_contact\s*,\s*\?\s*\)/gi, 'GREATEST(do_not_contact, ?)');

  let result = '';
  let parameter = 0;
  let state: 'sql' | 'single' | 'double' | 'line' | 'block' = 'sql';
  for (let i = 0; i < query.length; i++) {
    const c = query[i]!;
    const next = query[i + 1];
    if (state === 'single') {
      result += c;
      if (c === "'" && next === "'") result += query[++i]!;
      else if (c === "'") state = 'sql';
      continue;
    }
    if (state === 'double') {
      result += c;
      if (c === '"' && next === '"') result += query[++i]!;
      else if (c === '"') state = 'sql';
      continue;
    }
    if (state === 'line') {
      result += c;
      if (c === '\n') state = 'sql';
      continue;
    }
    if (state === 'block') {
      result += c;
      if (c === '*' && next === '/') {
        result += query[++i]!;
        state = 'sql';
      }
      continue;
    }
    if (c === "'") state = 'single';
    else if (c === '"') state = 'double';
    else if (c === '-' && next === '-') {
      result += c + next;
      i++;
      state = 'line';
      continue;
    } else if (c === '/' && next === '*') {
      result += c + next;
      i++;
      state = 'block';
      continue;
    } else if (query.slice(i).match(/^IS\s+\?/i)) {
      const nullSafeEquality = query.slice(i).match(/^IS\s+\?/i)!;
      result += 'IS NOT DISTINCT FROM ';
      i += nullSafeEquality[0].length - 2;
      continue;
    } else if (query.slice(i).match(/^LIKE\b/i)) {
      result += 'ILIKE';
      i += 3;
      continue;
    } else if (c === '?') {
      const nullCheck = query.slice(i + 1).match(/^\s+IS\s+(?:NOT\s+)?NULL\b/i);
      const placeholder = `$${++parameter}`;
      result += nullCheck ? `CAST(${placeholder} AS TEXT)` : placeholder;
      continue;
    }
    result += c;
  }
  return result;
}

export function postgresMigration(sql: string): string {
  return sql
    .replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bBLOB\b/gi, 'BYTEA')
    .replace(/\s+COLLATE\s+NOCASE\b/gi, '')
    // Drop SQLite-style triggers — PostgreSQL equivalents are created in hardenPostgresSchema().
    .replace(/CREATE\s+TRIGGER\s+\w+\s+BEFORE\s+\w+\s+ON\s+\w+\s+BEGIN[\s\S]*?END\s*;/gi, '')
    .replace(
      /CREATE VIRTUAL TABLE knowledge_fts USING fts5\([\s\S]*?\);/i,
      `CREATE TABLE knowledge_fts (
  text TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL
);
CREATE INDEX idx_knowledge_fts_workspace ON knowledge_fts(workspace_id);
CREATE INDEX idx_knowledge_fts_search ON knowledge_fts USING GIN (to_tsvector('simple', text));`,
    );
}

interface PostgresWorkerResponse {
  seq: number;
  value?: {
    rows?: Record<string, unknown>[];
    rowCount?: number | null;
    command?: string;
    error?: { message: string; code?: string; detail?: string; constraint?: string };
    ready?: boolean;
    closed?: boolean;
  };
}

function waitForWorker(port: MessagePort, state: Int32Array, seq: number, timeoutMs = 30_000): PostgresWorkerResponse['value'] {
  const until = Date.now() + timeoutMs;
  while (Atomics.load(state, 0) < seq) {
    const remaining = until - Date.now();
    if (remaining <= 0) throw new Error('Timed out waiting for Supabase PostgreSQL.');
    Atomics.wait(state, 0, Atomics.load(state, 0), remaining);
  }
  for (;;) {
    const received = receiveMessageOnPort(port)?.message as PostgresWorkerResponse | undefined;
    if (!received) {
      if (Date.now() >= until) throw new Error('Supabase PostgreSQL signaled a response but did not return it.');
      Atomics.wait(state, 0, Atomics.load(state, 0), 10);
      continue;
    }
    if (received.seq !== seq) continue;
    if (received.value?.error) {
      const error = new Error(received.value.error.message) as Error & { code?: string; detail?: string; constraint?: string };
      error.code = received.value.error.code;
      error.detail = received.value.error.detail;
      error.constraint = received.value.error.constraint;
      throw error;
    }
    return received.value;
  }
}

/** Synchronous data facade for SQLite or Supabase PostgreSQL, with nested transaction support. */
export class Db {
  readonly raw: DatabaseSync | null;
  readonly kind: DbKind;
  private cache = new Map<string, StatementSync>();
  private depth = 0;
  private worker?: Worker;
  private workerPort?: MessagePort;
  private workerState?: Int32Array;
  private workerSeq = 0;
  /** Running totals, so the request log can show how much of a slow request was spent waiting on the database. */
  private queryCount = 0;
  private queryMs = 0;
  /** Goes up on every write. Cached reads stay valid only while it has not moved. */
  private writes = 0;
  private memoStore = new Map<string, { version: number; at: number; value: unknown }>();

  constructor(file: string, databaseUrl?: string) {
    if (databaseUrl) {
      this.kind = 'postgres';
      this.raw = null;
      this.openPostgres(databaseUrl);
      return;
    }
    this.kind = 'sqlite';
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    // Only the account running AgentHive may read the database (the -wal and -shm files copy this mode).
    if (file !== ':memory:') {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* not every file system supports modes */
      }
    }
    this.raw.exec('PRAGMA journal_mode = WAL');
    this.raw.exec('PRAGMA foreign_keys = ON');
    this.raw.exec('PRAGMA busy_timeout = 5000');
    this.raw.exec('PRAGMA synchronous = NORMAL');
  }

  private openPostgres(databaseUrl: string): void {
    const { port1, port2 } = new MessageChannel();
    const stateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    this.workerPort = port1;
    this.workerState = new Int32Array(stateBuffer);
    Atomics.store(this.workerState, 0, -1);
    const isSource = import.meta.url.endsWith('/db/index.ts') || import.meta.url.endsWith('\\db\\index.ts');
    const workerUrl = new URL(isSource ? './postgres-worker.ts' : './postgres-worker.js', import.meta.url);
    this.worker = new Worker(workerUrl, {
      workerData: { databaseUrl, port: port2, state: stateBuffer },
      transferList: [port2],
      execArgv: isSource ? process.execArgv : [],
    });
    const ready = waitForWorker(port1, this.workerState, 0);
    if (!ready?.ready) {
      port1.close();
      void this.worker.terminate();
      throw new Error(ready?.error?.message ?? 'Could not establish a Supabase PostgreSQL connection.');
    }
  }

  private stmt(sql: string): StatementSync {
    if (!this.raw) throw new Error('SQLite statement cache is unavailable for PostgreSQL.');
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  get<T = Record<string, unknown>>(sql: string, ...params: Param[]): T | undefined {
    return this.timed(() => {
      if (this.kind === 'postgres') {
        const result = this.query(sql, params);
        return result.rows?.[0] as T | undefined;
      }
      return this.stmt(sql).get(...params.map(norm)) as T | undefined;
    });
  }
  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): T[] {
    return this.timed(() => {
      if (this.kind === 'postgres') return (this.query(sql, params).rows ?? []) as T[];
      return this.stmt(sql).all(...params.map(norm)) as T[];
    });
  }
  run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number | bigint } {
    this.writes++;
    return this.timed(() => {
      if (this.kind === 'postgres') {
        const result = this.query(sql, params);
        const id = result.rows?.[0]?.id;
        return { changes: result.rowCount ?? 0, lastInsertRowid: typeof id === 'number' || typeof id === 'bigint' ? id : 0 };
      }
      const r = this.stmt(sql).run(...params.map(norm));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    });
  }
  exec(sql: string): void {
    // Opening or closing a transaction changes nothing by itself; the writes inside it are counted where they happen.
    if (!/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) this.writes++;
    this.timed(() => {
      if (this.kind === 'postgres') {
        this.query(sql, []);
        return;
      }
      this.raw!.exec(sql);
    });
  }

  private timed<T>(fn: () => T): T {
    const t = performance.now();
    try {
      return fn();
    } finally {
      this.queryCount++;
      this.queryMs += performance.now() - t;
    }
  }

  /** Totals since start. Subtract two readings to see what one request cost. */
  stats(): { queries: number; ms: number } {
    return { queries: this.queryCount, ms: this.queryMs };
  }

  /**
   * Returns a remembered answer for `key` while nothing has been written to the database since it was computed and it is
   * younger than `maxAgeMs`; otherwise runs `compute`. For read-only summaries that screens refresh every few seconds,
   * so a quiet system costs no queries at all and a busy one is never shown stale data for more than a moment.
   */
  memo<T>(key: string, maxAgeMs: number, compute: () => T): T {
    const hit = this.memoStore.get(key);
    const now = Date.now();
    if (hit && hit.version === this.writes && now - hit.at < maxAgeMs) return hit.value as T;
    const version = this.writes;
    const value = compute();
    if (this.memoStore.size > 2000) this.memoStore.clear();
    this.memoStore.set(key, { version, at: now, value });
    return value;
  }

  private query(sql: string, params: Param[]) {
    if (!this.workerPort || !this.workerState) throw new Error('Supabase PostgreSQL connection is closed.');
    const seq = ++this.workerSeq;
    this.workerPort.postMessage({ seq, sql: postgresQuery(sql), params: params.map(norm) });
    return waitForWorker(this.workerPort, this.workerState, seq)!;
  }

  /** Send raw SQL to PostgreSQL without any SQLite→PG rewriting (used for migration DDL). */
  private rawExec(sql: string): void {
    if (!this.workerPort || !this.workerState) throw new Error('Supabase PostgreSQL connection is closed.');
    const seq = ++this.workerSeq;
    this.workerPort.postMessage({ seq, sql, params: [] });
    waitForWorker(this.workerPort, this.workerState, seq);
  }

  /** Runs fn inside a transaction (savepoints when nested). fn must be synchronous. */
  tx<T>(fn: () => T): T {
    const name = `sp_${this.depth}`;
    if (this.depth === 0) this.exec(this.kind === 'postgres' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    else this.exec(`SAVEPOINT ${name}`);
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      if (this.depth === 0) this.exec('COMMIT');
      else this.exec(`RELEASE ${name}`);
      return out;
    } catch (e) {
      this.depth--;
      if (this.depth === 0) this.exec('ROLLBACK');
      else this.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    }
  }

  migrate(): number {
    if (this.kind === 'postgres') {
      this.rawExec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    } else {
      this.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    }
    const applied = new Set(this.all<{ id: number }>('SELECT id FROM _migrations').map((r) => r.id));
    let count = 0;
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) continue;
      // Run the migration DDL — for PostgreSQL we bypass postgresQuery() entirely
      // because migration SQL is already valid DDL (no ? params, no SQLite runtime quirks).
      if (this.kind === 'postgres') {
        this.rawExec('BEGIN');
        try {
          if (m.sql.trim()) this.rawExec(postgresMigration(m.sql));
          m.run?.(this);
          this.query('INSERT INTO _migrations (id, name, applied_at) VALUES ($1,$2,$3)', [m.id, m.name, new Date().toISOString()]);
          this.rawExec('COMMIT');
        } catch (e) {
          this.rawExec('ROLLBACK');
          throw e;
        }
      } else {
        this.tx(() => {
          if (m.sql.trim()) this.exec(m.sql);
          m.run?.(this);
          this.run('INSERT INTO _migrations (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, new Date().toISOString());
        });
      }
      count++;
    }
    if (this.kind === 'postgres') {
      this.rawExec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email))');
      this.hardenPostgresSchema();
    }
    return count;
  }

  private hardenPostgresSchema(): void {
    const schema = this.get<{ schema: string }>('SELECT current_schema() AS schema')?.schema;
    if (!schema) throw new Error('Could not determine the Supabase database schema.');
    const quotedSchema = `"${schema.replace(/"/g, '""')}"`;
    // Use rawExec for all DDL here — these statements must never go through postgresQuery()
    // because that function rewrites ? → $n and LIKE → ILIKE, which corrupts DO blocks
    // and dollar-quoted PL/pgSQL bodies.
    this.rawExec(`DO $agenthive$
      DECLARE item record;
      BEGIN
        FOR item IN SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
        LOOP
          EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', current_schema(), item.table_name);
        END LOOP;
      END;
      $agenthive$`);
    // Audit-log immutability triggers (idempotent — safe to run on every deploy)
    this.rawExec(`CREATE OR REPLACE FUNCTION agenthive_app.audit_log_immutable()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'audit_log is append-only'; END;
      $$`);
    this.rawExec(`DO $agenthive$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_log_no_update') THEN
          CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
            FOR EACH ROW EXECUTE FUNCTION agenthive_app.audit_log_immutable();
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_log_no_delete') THEN
          CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
            FOR EACH ROW EXECUTE FUNCTION agenthive_app.audit_log_immutable();
        END IF;
      END;
      $agenthive$`);
    this.rawExec(`REVOKE ALL ON SCHEMA ${quotedSchema} FROM PUBLIC, anon, authenticated`);
    this.rawExec(`REVOKE ALL ON ALL TABLES IN SCHEMA ${quotedSchema} FROM PUBLIC, anon, authenticated`);
    this.rawExec(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${quotedSchema} FROM PUBLIC, anon, authenticated`);
    this.rawExec(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${quotedSchema} REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated`);
    this.rawExec(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${quotedSchema} REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated`);
  }

  close(): void {
    this.cache.clear();
    if (this.kind === 'postgres') {
      if (this.workerPort && this.workerState) {
        const seq = ++this.workerSeq;
        this.workerPort.postMessage({ seq, op: 'close' });
        waitForWorker(this.workerPort, this.workerState, seq);
        this.workerPort.close();
      }
      void this.worker?.terminate();
    } else {
      this.raw!.close();
    }
  }
}

export const nowIso = () => new Date().toISOString();

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
export const toJson = (v: unknown) => JSON.stringify(v ?? null);

export function openDb(file: string, databaseUrl?: string): Db {
  const db = new Db(file, databaseUrl);
  try {
    db.migrate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
