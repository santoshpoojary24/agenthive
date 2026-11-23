import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from '../lib/sqlite.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { createLogger } from '../lib/logger.ts';
import { MediaService } from '../services/media.ts';

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function asParam(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) return value;
  throw new Error(`Unsupported SQLite value type during import: ${typeof value}`);
}

function importOrder(source: DatabaseSync, sourceNames: string[], targetTables: Set<string>, completed: Set<string>): string[] {
  const pending = sourceNames.filter((name) => !name.startsWith('_') && targetTables.has(name) && !completed.has(name));
  const pendingSet = new Set(pending);
  const dependencies = new Map<string, Set<string>>();
  for (const table of pending) {
    const foreignKeys = source.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all() as { table: string }[];
    dependencies.set(table, new Set(foreignKeys.map((fk) => fk.table).filter((parent) => parent !== table && pendingSet.has(parent))));
  }

  const ordered: string[] = [];
  const remaining = [...pending];
  while (remaining.length) {
    const index = remaining.findIndex((table) => [...dependencies.get(table)!].every((parent) => completed.has(parent) || ordered.includes(parent)));
    if (index < 0) throw new Error(`SQLite tables have a circular foreign-key dependency: ${remaining.join(', ')}`);
    ordered.push(remaining.splice(index, 1)[0]!);
  }
  return ordered;
}

async function main() {
  const sourcePath = path.resolve(process.argv[2] ?? '');
  if (!process.argv[2] || !fs.existsSync(sourcePath)) {
    throw new Error('Usage: npm run migrate:supabase -- <path-to-agenthive.db>');
  }
  const config = loadConfig();
  if (!config.supabaseDatabaseUrl) {
    throw new Error('Set SUPABASE_DB_URL, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before running this import.');
  }

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let target: ReturnType<typeof openDb> | undefined;
  try {
    const db = openDb(config.dbPath, config.supabaseDatabaseUrl);
    target = db;
    const logger = createLogger({ level: config.logLevel });
    const media = new MediaService(db, config, logger.child({ c: 'migration' }));
    db.exec('CREATE TABLE IF NOT EXISTS _sqlite_import (table_name TEXT PRIMARY KEY, imported_at TEXT NOT NULL)');
    db.exec('ALTER TABLE _sqlite_import ENABLE ROW LEVEL SECURITY');
    db.exec('REVOKE ALL ON TABLE _sqlite_import FROM anon, authenticated');
    const completed = new Set(db.all<{ table_name: string }>('SELECT table_name FROM _sqlite_import').map((row) => row.table_name));
    const targetTables = new Set(
      db.all<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
      ).map((row) => row.table_name),
    );
    const sourceTables = source
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid`)
      .all() as { name: string }[];
    const orderedTables = importOrder(source, sourceTables.map((table) => table.name), targetTables, completed);
    if (!completed.size) {
      for (const table of targetTables) {
        if (table.startsWith('_')) continue;
        const count = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}`)?.n ?? 0;
        if (count > 0) throw new Error(`Supabase table "${table}" is not empty. Import only into an unused AgentHive database.`);
      }
    }

    for (const table of orderedTables) {
      const rows = source.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all() as Record<string, unknown>[];
      const tableInfo = source.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string; pk: number }[];
      const columns = rows.length ? Object.keys(rows[0]!) : tableInfo.map((column) => column.name);
      const selfForeignColumns = [...new Set(
        (source.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all() as { table: string; from: string }[])
          .filter((foreignKey) => foreignKey.table === table)
          .map((foreignKey) => foreignKey.from),
      )];
      const primaryKeys = tableInfo.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
      if (selfForeignColumns.length && primaryKeys.length !== 1) {
        throw new Error(`Cannot safely import self-referencing table "${table}" without a single-column primary key.`);
      }
      const selfForeignColumnSet = new Set(selfForeignColumns);
      if (table === 'media_files') {
        for (const row of rows) {
          const localFile = path.join(path.dirname(sourcePath), 'media', path.basename(String(row.file)));
          if (!fs.existsSync(localFile)) throw new Error(`Media file referenced by SQLite is missing: ${localFile}`);
          const objectPath = `${String(row.workspace_id)}/${path.basename(String(row.file))}`;
          await media.importObject(objectPath, fs.readFileSync(localFile), String(row.mime));
          row.file = objectPath;
        }
      }
      db.tx(() => {
        const batchSize = Math.max(1, Math.floor(50_000 / Math.max(columns.length, 1)));
        for (let offset = 0; offset < rows.length; offset += batchSize) {
          const batch = rows.slice(offset, offset + batchSize);
          if (!batch.length) continue;
          const params: (string | number | bigint | null | Uint8Array)[] = [];
          const values = batch.map((row) => {
            const placeholders = columns.map((column) => {
              params.push(asParam(selfForeignColumnSet.has(column) ? null : row[column]));
              return `$${params.length}`;
            });
            return `(${placeholders.join(',')})`;
          });
          db.run(
            `INSERT INTO ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(',')}) VALUES ${values.join(',')} ON CONFLICT DO NOTHING`,
            ...params,
          );
        }
        for (const column of selfForeignColumns) {
          const refs = rows.filter((row) => row[column] !== null && row[column] !== undefined);
          const refBatchSize = 10_000;
          for (let offset = 0; offset < refs.length; offset += refBatchSize) {
            const batch = refs.slice(offset, offset + refBatchSize);
            const params: (string | number | bigint | null | Uint8Array)[] = [];
            const values = batch.map((row) => {
              params.push(asParam(row[primaryKeys[0]!.name]), asParam(row[column]));
              return `($${params.length - 1},$${params.length})`;
            });
            db.run(
              `UPDATE ${quoteIdentifier(table)} AS target SET ${quoteIdentifier(column)} = source.${quoteIdentifier(column)}
               FROM (VALUES ${values.join(',')}) AS source(${quoteIdentifier(primaryKeys[0]!.name)},${quoteIdentifier(column)})
               WHERE target.${quoteIdentifier(primaryKeys[0]!.name)} = source.${quoteIdentifier(primaryKeys[0]!.name)}`,
              ...params,
            );
          }
        }
        db.run('INSERT INTO _sqlite_import (table_name, imported_at) VALUES (?,?) ON CONFLICT (table_name) DO NOTHING', table, new Date().toISOString());
      });
      completed.add(table);
      console.log(`Imported ${table}: ${rows.length} row(s)`);
    }

    for (const table of ['audit_log', 'engineer_events']) {
      db.run(`SELECT setval(pg_get_serial_sequence('${table}','id'), COALESCE(MAX(id), 1), MAX(id) IS NOT NULL) FROM ${quoteIdentifier(table)}`);
    }
    console.log('SQLite data import completed. Keep the same APP_SECRET so encrypted connections remain readable.');
  } finally {
    source.close();
    target?.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`Supabase import failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
