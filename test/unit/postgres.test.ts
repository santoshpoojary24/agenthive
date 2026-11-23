import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../server/config.ts';
import { postgresMigration, postgresQuery } from '../../server/db/index.ts';
import { MIGRATIONS } from '../../server/db/migrations.ts';

test('PostgreSQL query conversion preserves quoted and commented question marks', () => {
  const sql = `SELECT '?' AS literal, ? AS value -- ?
    WHERE id = ? AND (? IS NULL OR status = ?) AND title LIKE ? AND conversation_id IS ?`;
  assert.equal(
    postgresQuery(sql),
    `SELECT '?' AS literal, $1 AS value -- ?
    WHERE id = $2 AND (CAST($3 AS TEXT) IS NULL OR status = $4) AND title ILIKE $5 AND conversation_id IS NOT DISTINCT FROM $6`,
  );
});

test('PostgreSQL query conversion handles SQLite-specific filters and ignore inserts', () => {
  assert.equal(
    postgresQuery("INSERT OR IGNORE INTO members (workspace_id, user_id) VALUES (?,?)"),
    'INSERT INTO members (workspace_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
  );
  assert.match(
    postgresQuery("SELECT COALESCE(json_extract(context_json, '$.hidden'), 0) = 0, p.name NOT GLOB '+[0-9]*'"),
    /context_json::jsonb/,
  );
  assert.match(
    postgresQuery("SELECT p.name NOT GLOB '[0-9][0-9][0-9][0-9][0-9]*'"),
    /p\.name !~ '\^\[0-9\]\{5\}\.\*\$'/,
  );
  assert.equal(postgresQuery('SELECT GROUP_CONCAT(DISTINCT c.channel)'), "SELECT STRING_AGG(DISTINCT c.channel, ',')");
  assert.equal(
    postgresQuery('SELECT MAX(priority, 2), MIN(3, MAX(priority, 1) + ?), MAX(vip, ?), MAX(do_not_contact, ?), MAX(created_at)'),
    'SELECT GREATEST(priority, 2), LEAST(3, GREATEST(priority, 1) + $1), GREATEST(vip, $2), GREATEST(do_not_contact, $3), MAX(created_at)',
  );
});

test('PostgreSQL schema conversion replaces SQLite-only types and FTS5', () => {
  const sql = postgresMigration(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE);
    CREATE TABLE chunks (id TEXT PRIMARY KEY, embedding BLOB);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE VIRTUAL TABLE knowledge_fts USING fts5(text, chunk_id UNINDEXED, doc_id UNINDEXED, workspace_id UNINDEXED);
  `);
  assert.match(sql, /email TEXT NOT NULL UNIQUE/);
  assert.doesNotMatch(sql, /COLLATE NOCASE|CREATE VIRTUAL TABLE|BLOB|AUTOINCREMENT/);
  assert.match(sql, /embedding BYTEA/);
  assert.match(sql, /id BIGSERIAL PRIMARY KEY/);
  assert.match(sql, /USING GIN/);
});

test('the application schema is PostgreSQL-compatible after conversion', () => {
  const sql = MIGRATIONS.map((migration) => postgresMigration(migration.sql)).join('\n');
  assert.doesNotMatch(sql, /\bAUTOINCREMENT\b|\bBLOB\b|COLLATE NOCASE|CREATE VIRTUAL TABLE/i);
  assert.match(sql, /CREATE TABLE knowledge_fts/);
  assert.match(sql, /CREATE TABLE users/);
  assert.match(sql, /CREATE TABLE media_files/);
});

test('Supabase configuration requires both database and server-side Storage credentials', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'test', SUPABASE_DB_URL: 'postgresql://user:pass@localhost:5432/db' }),
    /SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required/,
  );
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-supabase-config-'));
  try {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      APP_SECRET: 'test-secret-with-more-than-thirty-two-characters',
      SUPABASE_DB_URL: 'postgresql://user:pass@localhost:5432/db',
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    });
    assert.equal(config.supabaseDatabaseUrl, 'postgresql://user:pass@localhost:5432/db');
    assert.equal(config.supabaseStorageBucket, 'agenthive-media');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
