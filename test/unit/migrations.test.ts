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
