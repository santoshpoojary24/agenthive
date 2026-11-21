import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Harness, type Client } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN } from '../fakes/world.ts';

let h: Harness;
let c: Client;
let wid: string;
let w: (p: string) => string;
let connectionId: string;
let agentId: string;
let automationId: string;

const dm = (mid: string, from: string, text: string) => ({
  object: 'instagram',
  entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid, text } }] }],
});
const deliver = (body: unknown, sig?: string | null) => {
  const raw = JSON.stringify(body);
  return c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', ...(sig === null ? {} : { 'x-hub-signature-256': sig ?? metaSignature(raw) }) });
};
const igSends = () => h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST');

describe('Instagram: customer DM → AI employee → real reply', () => {
  before(async () => {
    h = await createHarness();
    const ctx = await h.workspace();
    ({ client: c, wid, w } = ctx);
  });
  after(async () => h.close());

  it('connects an Instagram account by pasting a token, verifying it against Instagram', async () => {
    const bad = await c.post(w('/apps/instagram/token'), { fields: { accessToken: 'nope' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /token|access/i);

    const ok = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    connectionId = ok.body.connection.id;
    assert.equal(ok.body.connection.accountName, '@acme_candles');
    assert.equal(ok.body.connection.status, 'connected');
    // webhook subscription was requested from Instagram
    assert.ok(h.world.to('ig', '/subscribed_apps').length >= 1);
    // credentials never leak through the API
    assert.ok(!JSON.stringify(ok.body).includes(IG_TOKEN));
    const apps = await c.get(w('/apps'));
    assert.ok(!JSON.stringify(apps.body).includes(IG_TOKEN));
  });

  it('hires a support employee, gives them the Instagram app and teaches them the business', async () => {
    const tpls = (await c.get(w('/agent-templates'))).body.templates;
    const support = tpls.find((t: any) => t.key === 'customer_support');
    const a = await c.post(w('/agents'), { name: 'Maya', title: support.title, roleKey: support.key, autonomy: 'auto' });
    assert.equal(a.status, 201);
    agentId = a.body.agent.id;
    const grant = await c.put(w(`/apps/${connectionId}/agents`), { agentIds: [agentId] });
    assert.equal(grant.status, 200);
    assert.deepEqual(grant.body.agents.map((x: any) => x.agentId), [agentId]);
    const doc = await c.post(w('/knowledge'), { name: 'Shipping', content: 'Shipping policy: we ship across India including Bangalore in 3-5 working days. Orders above ₹999 ship free.' });
    assert.equal(doc.status, 201);
  });

  it('creates the AI-reply automation from a template and switches it on', async () => {
    const r = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.automation.status, 'active');
    assert.deepEqual(r.body.automation.issues, []);
    automationId = r.body.automation.id;
  });

  it('rejects unsigned and wrongly signed webhooks, and starts nothing', async () => {
    const before = igSends().length;
    const unsigned = await deliver(dm('mid.bad1', 'IGSID_ASHA', 'hello'), null);
    assert.equal(unsigned.status, 401);
    const forged = await deliver(dm('mid.bad2', 'IGSID_ASHA', 'hello'), metaSignature('{}', 'wrong-secret'));
    assert.equal(forged.status, 401);
    await h.idle();
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 0);
    assert.equal(igSends().length, before);
  });

  it('answers the Meta verification handshake only with the right verify token', async () => {
    const token = h.svc.settings.metaVerifyToken();
    const ok = await c.get(`/webhooks/instagram?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=12345`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 12345);
    const bad = await c.get('/webhooks/instagram?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345');
    assert.equal(bad.status, 403);
  });

  it('REPLIES to a real customer DM: signed webhook → AI employee → Instagram Graph send', async () => {
    h.llm.reset();
    const res = await deliver(dm('mid.cust1', 'IGSID_ASHA', 'Hi! Do you ship to Bangalore and how long does it take?'));
    assert.equal(res.status, 200);

    const sent = await h.waitFor(() => igSends()[0], 'the reply to reach Instagram');
    assert.equal(sent.body.recipient.id, 'IGSID_ASHA');
    assert.match(sent.body.message.text, /3-5 working days/);
    assert.equal(sent.headers.authorization, `Bearer ${IG_TOKEN}`);
    assert.ok(sent.path.includes(`/${IG_ACCOUNT_ID}/messages`));

    // the model really looked the answer up in the knowledge base, rather than replying from a template
    const toolNames = h.llm.calls.flatMap((x) => x.tools?.map((t) => t.name) ?? []);
    assert.ok(toolNames.includes('search_knowledge'));
    assert.ok(h.llm.calls.length >= 2);

    await h.idle();
    const list = (await c.get(w('/inbox'))).body.conversations;
    assert.equal(list.length, 1);
    const conv = (await c.get(w(`/inbox/${list[0].id}`))).body;
    assert.deepEqual(conv.messages.map((m: any) => [m.direction, m.sender]), [['in', 'customer'], ['out', 'agent']]);
    assert.equal(conv.messages[1].status, 'sent');
    assert.equal(conv.conversation.handler, 'ai');
    // contact enrichment from Instagram
    assert.equal(conv.conversation.contactName, 'Asha Rao');
  });

  it('does not reply twice when Meta delivers the same message again', async () => {
    const count = igSends().length;
    await deliver(dm('mid.cust1', 'IGSID_ASHA', 'Hi! Do you ship to Bangalore and how long does it take?'));
    await h.idle();
    assert.equal(igSends().length, count);
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 1);
  });

  it('shows what the AI did in the run history, step by step', async () => {
    const runs = (await c.get(w('/runs'))).body.runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'succeeded');
    const detail = (await c.get(w(`/runs/${runs[0].id}`))).body.run;
    const names = detail.steps.map((s: any) => s.nodeName);
    assert.ok(names.includes('Send the reply'));
    assert.ok(detail.steps.every((s: any) => s.status === 'succeeded'));
    assert.ok(detail.costUsd > 0, 'AI cost is tracked per run');
  });

  it('hands an upset customer to a human and then stays quiet in that thread', async () => {
    h.llm.reset();
    await deliver(dm('mid.cust2', 'IGSID_RAVI', 'This is a scam, I want a refund right now'));
    const holding = await h.waitFor(() => igSends().find((s) => s.body.recipient.id === 'IGSID_RAVI'), 'holding reply');
    assert.match(holding.body.message.text, /teammate/i);
    await h.idle();
    const convs = (await c.get(w('/inbox?handler=human'))).body.conversations;
    assert.equal(convs.length, 1);
    const notes = (await c.get(w('/notifications'))).body.notifications;
    assert.ok(notes.some((n: any) => /needs you|human|hand/i.test(`${n.title} ${n.body}`)), JSON.stringify(notes.map((n: any) => n.title)));

    const sendsBefore = igSends().length;
    await deliver(dm('mid.cust3', 'IGSID_RAVI', 'Hello? Anyone there?'));
    await h.idle();
    assert.equal(igSends().length, sendsBefore, 'AI must not talk over a human-handled thread');
    const conv = (await c.get(w(`/inbox/${convs[0].id}`))).body;
    assert.equal(conv.messages.filter((m: any) => m.direction === 'in').length, 2, 'the customer message is still recorded');
  });

  it('lets a person reply from the inbox, which really sends on Instagram', async () => {
    const convs = (await c.get(w('/inbox?handler=human'))).body.conversations;
    const r = await c.post(w(`/inbox/${convs[0].id}/reply`), { text: 'Hi Ravi, this is Priya. I have processed your refund.' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sent = igSends().find((s) => /Priya/.test(s.body.message.text));
    assert.ok(sent);
    assert.equal(r.body.messages.at(-1).sender, 'human');
  });

  it('records a failed send honestly when Instagram refuses (24-hour window)', async () => {
    h.world.igFailSend = { code: 10, message: 'This message is sent outside of allowed window.' };
    h.llm.reset();
    await deliver(dm('mid.cust4', 'IGSID_NEHA', 'Do you ship to Bangalore?'));
    const run = await h.waitFor(async () => (await c.get(w('/runs?status=failed'))).body.runs[0], 'failed run');
    const detail = (await c.get(w(`/runs/${run.id}`))).body.run;
    assert.match(detail.error, /24|window|reply/i);
    const conv = (await c.get(w('/inbox'))).body.conversations.find((x: any) => x.contactExternalId === 'IGSID_NEHA');
    const msgs = (await c.get(w(`/inbox/${conv.id}`))).body.messages;
    assert.equal(msgs.at(-1).status, 'failed');
    h.world.igFailSend = null;
  });

  it('pauses the AI team instantly with the kill switch', async () => {
    await c.post(w('/pause'));
    const before = igSends().length;
    h.llm.reset();
    await deliver(dm('mid.cust5', 'IGSID_KIRAN', 'Do you ship to Bangalore?'));
    await h.idle();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(igSends().length, before);
    assert.equal(h.llm.calls.length, 0, 'no AI calls while paused');
    await c.post(w('/resume'));
  });

  it('a person typing in the Instagram app (echo) hands that thread to a human', async () => {
    const body = { object: 'instagram', entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: IG_ACCOUNT_ID }, recipient: { id: 'IGSID_ASHA' }, timestamp: Date.now(), message: { mid: 'mid.echo1', text: 'Typing from my phone', is_echo: true } }] }] };
    const r = await deliver(body);
    assert.equal(r.status, 200);
    await h.waitFor(async () => (await c.get(w('/inbox?handler=human'))).body.conversations.some((x: any) => x.contactExternalId === 'IGSID_ASHA'), 'echo to flip handler', 12_000);
  });
});
