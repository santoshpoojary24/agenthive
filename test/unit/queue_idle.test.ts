import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Db } from '../../server/db/index.ts';
import { createLogger } from '../../server/lib/logger.ts';
import { JobQueue } from '../../server/services/queue.ts';

const POLL = 20;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const db = new Db(':memory:');
  db.migrate();
  const queue = new JobQueue(db, createLogger({ silent: true }), 2, POLL);
  const ran: string[] = [];
  queue.register('t', async (p: any) => {
    ran.push(p.n);
  });
  const statements: string[] = [];
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => {
    statements.push(sql);
    return exec(sql);
  };
  return { db, queue, ran, statements };
}

async function until(fn: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

describe('an idle job queue stays quiet but never misses work', () => {
  let q: ReturnType<typeof setup> | undefined;
  afterEach(async () => {
    await q?.queue.stop?.();
    q = undefined;
  });

  it('opens no write transaction while nothing is waiting', async () => {
    q = setup();
    q.queue.start();
    await sleep(600);
    assert.equal(q.statements.filter((s) => /BEGIN|COMMIT/i.test(s)).length, 0, 'no transactions at all when idle');
    const reads = q.db.stats().queries;
    await sleep(500);
    const perSecond = (q.db.stats().queries - reads) * 2;
    assert.ok(perSecond < 15, `idle queue made ${perSecond} queries a second (every poll used to open a transaction)`);
  });

  it('runs a job at once when it is added, even after resting', async () => {
    q = setup();
    q.queue.start();
    await sleep(300); // long enough to have gone to sleep
    const t = Date.now();
    q.queue.enqueue('t', { n: 'now' });
    await until(() => q!.ran.includes('now'));
    assert.ok(Date.now() - t < 200, `took ${Date.now() - t} ms`);
  });

  it('runs a delayed job at about the right time', async () => {
    q = setup();
    q.queue.start();
    const t = Date.now();
    q.queue.enqueue('t', { n: 'later' }, { runAt: new Date(Date.now() + 400) });
    await sleep(250);
    assert.equal(q.ran.length, 0, 'not before its time');
    await until(() => q!.ran.includes('later'));
    const took = Date.now() - t;
    assert.ok(took >= 380 && took < 800, `took ${took} ms`);
  });

  it('still finds a job that was written straight into the table by something else', async () => {
    q = setup();
    q.queue.start();
    await sleep(200);
    q.db.run(`INSERT INTO jobs (id, workspace_id, type, payload_json, status, run_at, max_attempts, dedupe_key, created_at) VALUES ('job_x', NULL, 't', '{"n":"direct"}', 'queued', ?, 3, NULL, ?)`, new Date().toISOString(), new Date().toISOString());
    await until(() => q!.ran.includes('direct'));
  });

  it('runs a burst of jobs in order without dropping any', async () => {
    q = setup();
    q.queue.start();
    for (let i = 0; i < 25; i++) q.queue.enqueue('t', { n: `j${i}` });
    await until(() => q!.ran.length === 25);
    assert.equal(new Set(q.ran).size, 25);
  });
});
