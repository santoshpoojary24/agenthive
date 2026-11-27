import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../../server/db/index.ts';

test('credit migration repairs missing wallet and top-up tables without replacing transactions', () => {
  const db = openDb(':memory:');
  try {
    db.exec('DROP TABLE credit_wallets; DROP TABLE credit_topups;');
    db.run('DELETE FROM _migrations WHERE id = ?', 23);

    assert.equal(db.migrate(), 1);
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
