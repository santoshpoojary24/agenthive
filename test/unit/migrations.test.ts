import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../../server/db/index.ts';
import { CreditsService } from '../../server/services/credits.ts';
import { loadConfig } from '../../server/config.ts';

test('credit migration repairs missing wallet and top-up tables without replacing transactions', () => {
  const db = openDb(':memory:');
  try {
    db.exec('DROP TABLE credit_wallets; DROP TABLE credit_topups;');
    db.run('DELETE FROM _migrations WHERE id IN (?, ?)', 23, 24);

    assert.equal(db.migrate(), 2);
    const tables = db.all<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN ('credit_wallets', 'credit_transactions', 'credit_topups')
       ORDER BY name`,
    ).map((row) => row.name);
    assert.deepEqual(tables, ['credit_topups', 'credit_transactions', 'credit_wallets'].sort());
  } finally {
    db.close();
  }
});

test('migration 24 replaces legacy razorpay_credits_wallet schema and preserves valid credit_transactions', () => {
  const db = openDb(':memory:');
  try {
    const now = new Date().toISOString();
    db.run('INSERT INTO users (id, email, name, created_at) VALUES (?,?,?,?)', 'u1', 'a@b.com', 'User', now);
    db.run(
      'INSERT INTO workspaces (id, name, timezone, ai_tier, monthly_budget_usd, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      'ws1',
      'Workspace',
      'UTC',
      'balanced',
      10,
      'u1',
      now,
      now,
    );

    // Simulate a database that applied the reverted razorpay_credits_wallet migration 22 and then migration 23
    db.exec(`
      DROP TABLE credit_transactions;
      ALTER TABLE workspaces ADD COLUMN credit_balance_usd REAL NOT NULL DEFAULT 0;
      CREATE TABLE credit_orders (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE credit_transactions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        order_id TEXT NULL,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        balance_after_usd REAL NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_credit_transactions_ws ON credit_transactions(workspace_id, created_at);
    `);
    db.run('DELETE FROM _migrations WHERE id = ?', 24);
    assert.equal(db.migrate(), 1);

    const txCols = db.all<{ name: string }>('PRAGMA table_info(credit_transactions)').map((row) => row.name);
    assert.ok(txCols.includes('type'));
    assert.ok(txCols.includes('amount_paise'));
    assert.ok(txCols.includes('balance_paise'));
    assert.ok(txCols.includes('reference_id'));
    assert.equal(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='credit_orders'"), undefined);
    const wsCols = db.all<{ name: string }>('PRAGMA table_info(workspaces)').map((row) => row.name);
    assert.equal(wsCols.includes('credit_balance_usd'), false);

    const credits = new CreditsService(db, loadConfig({ NODE_ENV: 'test', APP_SECRET: 'x'.repeat(32) }), globalThis.fetch);
    const overview = credits.overview('ws1');
    assert.equal(overview.balancePaise, 0);
    assert.deepEqual(overview.transactions, []);

    // Re-running on an already-valid schema preserves existing credit_transactions rows
    db.run(
      'INSERT INTO credit_transactions (id, workspace_id, type, amount_paise, balance_paise, reference_id, description, created_at) VALUES (?,?,?,?,?,?,?,?)',
      'ctx1',
      'ws1',
      'topup',
      50000,
      50000,
      'payment:pay_1',
      'Razorpay wallet top-up',
      now,
    );
    db.run('DELETE FROM _migrations WHERE id = ?', 24);
    assert.equal(db.migrate(), 1);
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM credit_transactions')?.n, 1);
  } finally {
    db.close();
  }
});

test('migration 28 lets the one-time code table take "password_reset" and keeps the codes already in it', () => {
  const db = openDb(':memory:');
  try {
    // Put the table back the way it was before: three purposes only, with a code in flight.
    db.exec(`
      DROP TABLE auth_otp_challenges;
      CREATE TABLE auth_otp_challenges (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK (purpose IN ('signup','phone_setup','password_change')),
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL, phone TEXT NOT NULL, email_code_hash TEXT NOT NULL, phone_code_hash TEXT NOT NULL,
        email_attempts INTEGER NOT NULL DEFAULT 0, phone_attempts INTEGER NOT NULL DEFAULT 0,
        email_verified_at TEXT, phone_verified_at TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT
      );
      CREATE INDEX idx_auth_otp_user ON auth_otp_challenges(user_id, purpose, created_at);
      CREATE INDEX idx_auth_otp_expiry ON auth_otp_challenges(expires_at);
    `);
    const now = new Date().toISOString();
    db.run(`INSERT INTO auth_otp_challenges (id, purpose, email, phone, email_code_hash, phone_code_hash, email_attempts, created_at, expires_at) VALUES ('otp_keep','signup','a@b.com','','h','',2,?,?)`, now, now);
    assert.throws(() => db.run(`INSERT INTO auth_otp_challenges (id, purpose, email, phone, email_code_hash, phone_code_hash, created_at, expires_at) VALUES ('x','password_reset','a@b.com','','h','',?,?)`, now, now), /CHECK|constraint/i);
    db.run('DELETE FROM _migrations WHERE id = ?', 28);

    assert.equal(db.migrate(), 1);
    const kept = db.get<{ purpose: string; email_attempts: number }>("SELECT purpose, email_attempts FROM auth_otp_challenges WHERE id = 'otp_keep'");
    assert.deepEqual({ ...kept }, { purpose: 'signup', email_attempts: 2 });
    db.run(`INSERT INTO auth_otp_challenges (id, purpose, email, phone, email_code_hash, phone_code_hash, created_at, expires_at) VALUES ('ok','password_reset','a@b.com','','h','',?,?)`, now, now);
    assert.throws(() => db.run(`INSERT INTO auth_otp_challenges (id, purpose, email, phone, email_code_hash, phone_code_hash, created_at, expires_at) VALUES ('bad','something_else','a@b.com','','h','',?,?)`, now, now), /CHECK|constraint/i);
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='auth_otp_challenges' AND name LIKE 'idx_%' ORDER BY name").map((r) => r.name);
    assert.deepEqual(indexes, ['idx_auth_otp_expiry', 'idx_auth_otp_user']);
    assert.equal(db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'auth_otp_challenges_old'"), undefined, 'no leftover table');
    assert.equal(db.migrate(), 0, 'running it again changes nothing');
  } finally {
    db.close();
  }
});
