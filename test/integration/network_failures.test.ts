import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Client, type Harness } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN } from '../fakes/world.ts';

/**
 * "Instagram error: Network error: fetch failed", shown as "Not delivered" under the AI's replies and the team's own messages.
 * The app's connection to Instagram is made to fail the way a real host does (DNS, reset), and we check what the customer
 * gets, what the team sees, and that nothing is ever sent twice.
 */
let h: Harness;
let c: Client;
let wid: string;
let w: (p: string) => string;
let connectionId: string;
let agentId: string;
let n = 0;

/** Failure to inject: `match` decides which outgoing calls it hits, `remaining` how many times. */
let outage: { code: string; remaining: number; match: 'send' | 'all' } | null = null;
let slowMs = 0;
const attempts: string[] = [];

const netError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`getaddrinfo ${code} graph.instagram.com`), { code }) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fetcher = (async (input: any, init?: RequestInit) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const isSend = (init?.method ?? 'GET').toUpperCase() === 'POST' && /\/messages$/.test(u.pathname);
  if (isSend) attempts.push(u.pathname);
  if (outage && outage.remaining > 0 && (outage.match === 'all' || isSend)) {
    outage.remaining--;
    throw netError(outage.code);
  }
  if (isSend && slowMs) await sleep(slowMs);
  return globalThis.fetch(input, init);
}) as typeof fetch;

const dm = (from: string, text: string) => ({
  object: 'instagram',
  entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid: `mid.nf${++n}`, text } }] }],
});
const deliver = (body: unknown) => {
  const raw = JSON.stringify(body);
  return c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
};
const igSends = () => h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST');
const chat = async (from: string) => {
  await deliver(dm(from, 'Hello'));
  await h.idle();
  const found = ((await c.get(w('/inbox'))).body.conversations as any[]).find((x) => x.contactExternalId === from);
  assert.ok(found, 'the conversation exists');
  return found.id as string;
};
const outgoing = async (id: string) => ((await c.get(w(`/inbox/${id}`))).body.messages as any[]).filter((m) => m.direction === 'out');

describe('the app cannot reach Instagram for a moment, or for a while', () => {
  before(async () => {
    h = await createHarness({ fetcher });
    ({ client: c, wid, w } = await h.workspace());
    connectionId = (await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } })).body.connection.id;
    const tpl = (await c.get(w('/agent-templates'))).body.templates.find((t: any) => t.key === 'customer_support');
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: tpl.title, roleKey: tpl.key, autonomy: 'auto' })).body.agent.id;
    await c.put(w(`/apps/${connectionId}/agents`), { agentIds: [agentId] });
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'We ship across India in 3-5 working days.' });
  });
  after(async () => h.close());

  it('a short DNS hiccup is retried and the team’s reply goes out exactly once', async () => {
    const id = await chat('NF_A');
    outage = { code: 'EAI_AGAIN', remaining: 2, match: 'send' };
    attempts.length = 0;
    const before = igSends().length;
    const r = await c.post(w(`/inbox/${id}/reply`), { text: 'Hi, how can we help?' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(attempts.length, 3, 'two failed tries, then the one that worked');
    assert.equal(igSends().length - before, 1, 'Instagram received the message once');
    const sent = (await outgoing(id)).at(-1);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.error, null);
  });

  it('a longer outage: saved as “Not delivered” with the real reason, nothing reaches Instagram', async () => {
    const id = await chat('NF_B');
    outage = { code: 'ENOTFOUND', remaining: 999, match: 'send' };
    attempts.length = 0;
    const before = igSends().length;
    const r = await c.post(w(`/inbox/${id}/reply`), { text: 'Are you still there?' });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /could not be reached/);
    assert.equal(attempts.length, 3);
    assert.equal(igSends().length, before);
    const failed = (await outgoing(id)).at(-1);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /could not look up the address of .+ \(DNS\) \[ENOTFOUND\]/);
    assert.match(failed.error, /not your account or token/);
    assert.doesNotMatch(failed.error, /^Instagram error: Network error: fetch failed$/);
  });

  it('Resend delivers that same message once the connection is back, and a second Resend is refused', async () => {
    outage = null;
    const row = h.svc.db.get<{ id: string; conversation_id: string }>(`SELECT id, conversation_id FROM messages WHERE status = 'failed' AND text = 'Are you still there?'`)!;
    const before = igSends().length;
    const countBefore = (await outgoing(row.conversation_id)).length;
    const r = await c.post(w(`/inbox/${row.conversation_id}/messages/${row.id}/resend`));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(igSends().length - before, 1);
    const msgs = await outgoing(row.conversation_id);
    assert.equal(msgs.length, countBefore, 'no duplicate in the thread');
    const same = msgs.find((m) => m.id === row.id);
    assert.equal(same.status, 'sent');
    assert.equal(same.error, null);
    const again = await c.post(w(`/inbox/${row.conversation_id}/messages/${row.id}/resend`));
    assert.equal(again.status, 409);
    assert.equal(igSends().length - before, 1, 'still just one');
  });

  it('Resend while Instagram is still unreachable keeps the message failed with the newest reason', async () => {
    const id = await chat('NF_C');
    outage = { code: 'ENOTFOUND', remaining: 999, match: 'send' };
    await c.post(w(`/inbox/${id}/reply`), { text: 'First try' });
    const row = (await outgoing(id)).at(-1);
    outage = { code: 'ENETUNREACH', remaining: 999, match: 'send' };
    const r = await c.post(w(`/inbox/${id}/messages/${row.id}/resend`));
    assert.equal(r.status, 503);
    const after = (await outgoing(id)).at(-1);
    assert.equal(after.status, 'failed');
    assert.match(after.error, /no network route/);
    assert.match(after.error, /ENETUNREACH/);
    outage = null;
  });

  it('two quick clicks on Resend send it once', async () => {
    const id = await chat('NF_D');
    outage = { code: 'ENOTFOUND', remaining: 999, match: 'send' };
    await c.post(w(`/inbox/${id}/reply`), { text: 'Double click me' });
    const row = (await outgoing(id)).at(-1);
    outage = null;
    slowMs = 300;
    const before = igSends().length;
    const [a, b] = await Promise.all([c.post(w(`/inbox/${id}/messages/${row.id}/resend`)), c.post(w(`/inbox/${id}/messages/${row.id}/resend`))]);
    slowMs = 0;
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(igSends().length - before, 1);
  });

  it('a connection that dropped midway is not repeated (it may have arrived), and the reason says so', async () => {
    const id = await chat('NF_E');
    outage = { code: 'ECONNRESET', remaining: 999, match: 'send' };
    attempts.length = 0;
    const r = await c.post(w(`/inbox/${id}/reply`), { text: 'Reset me' });
    assert.equal(r.status, 503);
    assert.equal(attempts.length, 1, 'sent once, not repeated');
    assert.match((await outgoing(id)).at(-1).error, /closed before it answered/);
    outage = null;
  });

  it('only messages we sent can be resent, and only if they failed', async () => {
    const id = await chat('NF_F');
    const inbound = ((await c.get(w(`/inbox/${id}`))).body.messages as any[]).find((m) => m.direction === 'in');
    assert.equal((await c.post(w(`/inbox/${id}/messages/${inbound.id}/resend`))).status, 404);
    assert.equal((await c.post(w(`/inbox/${id}/messages/msg_does_not_exist/resend`))).status, 404);
  });

  it('“Test the connection” says the server cannot reach Instagram, instead of blaming the token', async () => {
    outage = { code: 'ENOTFOUND', remaining: 999, match: 'all' };
    const r = await c.post(w(`/apps/${connectionId}/check`));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, false);
    const step = (r.body.steps as any[]).find((s) => s.key === 'network');
    assert.ok(step, JSON.stringify(r.body.steps));
    assert.equal(step.status, 'fail');
    assert.match(step.detail, /could not be reached from this server/);
    assert.match(step.fix, /Your token is not the problem/);
    assert.ok(!(r.body.steps as any[]).some((s) => /Access token/.test(s.title)));
    outage = null;
    const healthy = await c.post(w(`/apps/${connectionId}/check`));
    assert.equal(healthy.body.steps.find((s: any) => s.key === 'account')?.status, 'ok');
    assert.ok(!(healthy.body.steps as any[]).some((s) => s.key === 'network'));
  });

  it('the AI’s own reply survives a short outage and the customer gets one answer', async () => {
    const wf = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: true });
    assert.equal(wf.status, 201, JSON.stringify(wf.body));
    h.llm.reset();
    outage = { code: 'EAI_AGAIN', remaining: 2, match: 'send' };
    attempts.length = 0;
    const before = igSends().length;
    await deliver(dm('NF_G', 'Do you ship to Pune?'));
    await h.waitFor(() => igSends().length > before, 'the AI reply reaching Instagram');
    await h.idle();
    assert.equal(igSends().length - before, 1, 'exactly one reply');
    assert.equal(attempts.length, 3);
    const id = ((await c.get(w('/inbox'))).body.conversations as any[]).find((x) => x.contactExternalId === 'NF_G').id;
    const out = await outgoing(id);
    assert.equal(out.length, 1);
    assert.equal(out[0].status, 'sent');
    outage = null;
  });
});
