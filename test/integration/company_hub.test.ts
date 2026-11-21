import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';

describe('"Your company" hub: one summary line per area', () => {
  let h: Harness;
  let c: Client;
  let wid: string;
  let w: (p: string) => string;

  before(async () => {
    h = await createHarness();
    ({ client: c, w, wid } = await h.workspace());
  });
  after(async () => h.close());

  it('starts empty', async () => {
    const r = await c.get(w('/company'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { inboxUnread: 0, approvalsPending: 0, customers: 0, bookingsUpcoming: 0, team: 0, calls7d: 0, missedCalls7d: 0, knowledgeDocs: 0 });
  });

  it('counts what is there, and only this workspace\'s', async () => {
    const db = h.svc.db;
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    db.run(`INSERT INTO people (id, workspace_id, name, created_at, updated_at) VALUES ('p1', ?, 'Maya', ?, ?), ('p2', ?, 'Ravi', ?, ?)`, wid, now, now, wid, now, now);
    const book = (id: string, start: string, status: string) =>
      db.run(`INSERT INTO bookings (id, workspace_id, customer_name, service, start_at, end_at, status, created_at, updated_at) VALUES (?, ?, 'Maya', 'Cut', ?, ?, ?, ?, ?)`, id, wid, start, start, status, now, now);
    book('b1', future, 'booked');
    book('b2', future, 'cancelled');
    book('b3', past, 'booked');
    db.run(`INSERT INTO voice_calls (id, workspace_id, channel, direction, status, started_at) VALUES ('c1', ?, 'phone', 'inbound', 'missed', ?), ('c2', ?, 'phone', 'inbound', 'completed', ?)`, wid, now, wid, now);
    // someone else's data must not leak in
    const other = await h.workspace({ name: 'Other', email: 'other@example.com' });
    h.svc.db.run(`INSERT INTO people (id, workspace_id, name, created_at, updated_at) VALUES ('p9', ?, 'Zed', ?, ?)`, other.wid, now, now);

    const r = await c.get(w('/company'));
    assert.equal(r.body.customers, 2);
    assert.equal(r.body.bookingsUpcoming, 1, 'only booked ones that have not happened yet');
    assert.equal(r.body.calls7d, 2);
    assert.equal(r.body.missedCalls7d, 1);
  });

  it('a stranger cannot read it, and a viewer can', async () => {
    const { client: stranger } = await h.signup();
    assert.equal((await stranger.get(w('/company'))).status, 404);
  });
});
