import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Client, type Harness } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN } from '../fakes/world.ts';
import { LlmError } from '../../server/services/llm/types.ts';

/**
 * "The message shows in the Inbox, but workflows do not start and the AI does not answer."
 * Each test is one way that really happens, and checks both what the customer gets and what the team is told.
 */
let h: Harness;
let c: Client;
let wid: string;
let w: (p: string) => string;
let connectionId: string;
let agentId: string;
let automationId: string;
let n = 0;

const dm = (from: string, text: string) => ({
  object: 'instagram',
  entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid: `mid.rt${++n}`, text } }] }],
});
const deliver = (body: unknown) => {
  const raw = JSON.stringify(body);
  return c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
};
const igSends = () => h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST');
const convOf = async (from: string) => {
  const list = (await c.get(w('/inbox'))).body.conversations as any[];
  const found = list.find((x) => x.contactExternalId === from);
  return found ? ((await c.get(w(`/inbox/${found.id}`))).body.conversation as any) : undefined;
};
const setAutomation = (patch: string) => h.svc.db.run(`UPDATE automations SET ${patch} WHERE id = ?`, automationId);
const notes = (kind = 'inbox') => h.svc.db.all<{ title: string }>(`SELECT title FROM notifications WHERE workspace_id = ? AND kind = ?`, wid, kind).map((x) => x.title);

describe('Instagram message that shows in the Inbox: why nothing answers, and how that is fixed', () => {
  before(async () => {
    h = await createHarness();
    ({ client: c, wid, w } = await h.workspace());
    connectionId = (await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } })).body.connection.id;
    const tpl = (await c.get(w('/agent-templates'))).body.templates.find((t: any) => t.key === 'customer_support');
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: tpl.title, roleKey: tpl.key, autonomy: 'auto' })).body.agent.id;
    await c.put(w(`/apps/${connectionId}/agents`), { agentIds: [agentId] });
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'We ship across India in 3-5 working days.' });
  });
  after(async () => h.close());

  it('no workflow is set up: the message is kept, the chat says why nothing answered, and the team gets one alert', async () => {
    h.llm.reset();
    assert.equal((await deliver(dm('IG_A', 'Hello, do you ship?'))).status, 200);
    await h.idle();
    const conv = await convOf('IG_A');
    assert.match(conv.routingNote, /Nothing answered: no workflow listens for Instagram/);
    assert.equal(igSends().length, 0);
    assert.equal(notes().filter((t) => /nothing is set up to answer/.test(t)).length, 1);
    await deliver(dm('IG_A', 'Anyone there?'));
    await h.idle();
    assert.equal(notes().filter((t) => /nothing is set up to answer/.test(t)).length, 1, 'the same alert is not repeated');
  });

  it('the workflow exists but is switched off: the chat names it', async () => {
    const r = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: false });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    automationId = r.body.automation.id;
    await deliver(dm('IG_B', 'Hi'));
    await h.idle();
    assert.match((await convOf('IG_B')).routingNote, /workflow “.+” is switched off/);
    assert.equal(igSends().length, 0);
  });

  it('switched on, the same kind of message is answered, and the chat says a workflow handled it', async () => {
    setAutomation(`status = 'active'`);
    h.llm.reset();
    await deliver(dm('IG_C', 'Do you ship to Pune?'));
    await h.waitFor(() => igSends().length >= 1, 'the AI reply');
    await h.idle();
    assert.match((await convOf('IG_C')).routingNote, /is answering this message/);
  });

  it('a workflow that only reacts to some words says so when a message has none of them', async () => {
    const cfg = JSON.parse(h.svc.db.get<{ trigger_config_json: string }>('SELECT trigger_config_json FROM automations WHERE id = ?', automationId)!.trigger_config_json);
    setAutomation(`trigger_config_json = '${JSON.stringify({ ...cfg, contains: 'price, order' })}'`);
    const before = igSends().length;
    await deliver(dm('IG_D', 'hello there'));
    await h.idle();
    assert.equal(igSends().length, before);
    assert.match((await convOf('IG_D')).routingNote, /only starts when the message contains certain words/);
    setAutomation(`trigger_config_json = '${JSON.stringify(cfg)}'`);
  });

  it('a chat a person stepped into stays quiet, says so, and the AI answers again once it is handed back', async () => {
    await deliver(dm('IG_E', 'First message'));
    await h.waitFor(() => convOf('IG_E').then(Boolean), 'chat');
    await h.idle();
    const conv = await convOf('IG_E');
    await c.patch(w(`/inbox/${conv.id}`), { handler: 'human' });
    const before = igSends().length;
    await deliver(dm('IG_E', 'Are you there?'));
    await h.idle();
    assert.equal(igSends().length, before, 'the AI does not talk over the team');
    assert.match((await convOf('IG_E')).routingNote, /AI is paused in this chat/);
    await c.patch(w(`/inbox/${conv.id}`), { handler: 'ai' });
    h.llm.reset();
    await deliver(dm('IG_E', 'Hello again'));
    await h.waitFor(() => igSends().length > before, 'AI answers after hand-back');
  });

  it('a chat the team answered long ago goes back to the AI by itself; one the AI handed over does not', async () => {
    await deliver(dm('IG_F', 'Hi from F'));
    await h.idle();
    const f = await convOf('IG_F');
    const old = new Date(Date.now() - 20 * 3_600_000).toISOString();
    h.svc.db.run(`UPDATE conversations SET handler = 'human', escalated_at = NULL, waiting_since = NULL, last_message_at = ? WHERE id = ?`, old, f.id);
    h.svc.db.run(`INSERT INTO messages (id, workspace_id, conversation_id, direction, sender, external_id, text, status, created_at) VALUES ('m_old', ?, ?, 'out', 'external', 'ext_old', 'Typed on my phone', 'sent', ?)`, wid, f.id, old);
    h.llm.reset();
    const before = igSends().length;
    await deliver(dm('IG_F', 'Do you ship across India and how long does it take?'));
    await h.waitFor(() => igSends().length > before, 'AI took the chat back');
    await h.idle();
    const back = await convOf('IG_F');
    assert.equal(back.handler, 'ai');
    assert.match(back.routingNote, /took this chat back after 12 hours/);

    // the AI itself asked for a person: never taken back automatically
    h.svc.db.run(`UPDATE conversations SET handler = 'human', escalated_at = ?, waiting_since = ? WHERE id = ?`, old, old, f.id);
    const mid = igSends().length;
    await deliver(dm('IG_F', 'Hello??'));
    await h.idle();
    assert.equal(igSends().length, mid);
    assert.equal((await convOf('IG_F')).handler, 'human');
  });

  it('auto-take-back can be switched off', async () => {
    await c.put(w('/settings/features'), { routing: { aiResumeHours: 0 } }).then((r) => assert.ok(r.status < 300, JSON.stringify(r.body)));
    await deliver(dm('IG_G', 'Hi from G'));
    await h.idle();
    const g = await convOf('IG_G');
    const old = new Date(Date.now() - 100 * 3_600_000).toISOString();
    h.svc.db.run(`UPDATE conversations SET handler = 'human', last_message_at = ? WHERE id = ?`, old, g.id);
    const before = igSends().length;
    await deliver(dm('IG_G', 'Hello?'));
    await h.idle();
    assert.equal(igSends().length, before);
    assert.equal((await convOf('IG_G')).handler, 'human');
    await c.put(w('/settings/features'), { routing: { aiResumeHours: 12 } });
  });

  it('a workflow that points at a connection that was removed and added again still answers', async () => {
    const graph = h.svc.db.get<{ graph_json: string; trigger_config_json: string }>('SELECT graph_json, trigger_config_json FROM automations WHERE id = ?', automationId)!;
    h.svc.db.run('UPDATE automations SET graph_json = ?, trigger_config_json = ? WHERE id = ?', graph.graph_json.split(connectionId).join('con_gone'), graph.trigger_config_json.split(connectionId).join('con_gone'), automationId);
    const before = igSends().length;
    h.llm.reset();
    await deliver(dm('IG_H', 'Do you ship?'));
    await h.waitFor(() => igSends().length > before, 'reply through the repointed workflow');
    assert.match((await convOf('IG_H')).routingNote, /is answering this message/);
    h.svc.db.run('UPDATE automations SET graph_json = ?, trigger_config_json = ? WHERE id = ?', graph.graph_json, graph.trigger_config_json, automationId);
  });

  it('a busy AI model (rate limit) is retried, and the customer still gets an answer', async () => {
    h.svc.engine.aiRetryBaseMs = 20;
    h.llm.reset();
    h.llm.failNext = new LlmError('The model is busy, try again.', 'rate_limit', 429);
    const before = igSends().length;
    await deliver(dm('IG_I', 'Quick question about shipping'));
    await h.waitFor(() => igSends().length > before, 'answer after a retry', 15_000);
    await h.idle();
    const run = h.svc.db.get<{ status: string }>(`SELECT status FROM automation_runs WHERE trigger_json LIKE '%Quick question about shipping%'`)!;
    assert.equal(run.status, 'succeeded');
    const attempt = h.svc.db.get<{ attempt: number }>(`SELECT s.attempt FROM run_steps s JOIN automation_runs r ON r.id = s.run_id WHERE r.trigger_json LIKE '%Quick question about shipping%' AND s.node_type = 'action.agent'`)!;
    assert.ok(attempt.attempt >= 2, 'the AI step needed a second try');
  });

  it('when the AI cannot answer for good, the chat shows that instead of staying silent', async () => {
    h.llm.reset();
    h.svc.engine.aiRetryBaseMs = 1;
    h.llm.failNext = null;
    h.svc.db.run(`UPDATE agents SET status = 'paused' WHERE id = ?`, agentId);
    await deliver(dm('IG_J', 'Is anyone home?'));
    await h.idle();
    const conv = await convOf('IG_J');
    assert.match(conv.routingNote, /could not answer this message/);
    assert.ok(notes('run_failed').length >= 1);
    h.svc.db.run(`UPDATE agents SET status = 'active' WHERE id = ?`, agentId);
  });

  it('runs that lost their job are failed clearly instead of hanging for ever', async () => {
    const t = new Date(Date.now() - 3 * 3_600_000).toISOString();
    h.svc.db.run(
      `INSERT INTO automation_runs (id, workspace_id, automation_id, status, mode, trigger_type, trigger_json, graph_json, state_json, created_at, started_at) VALUES ('run_orphan', ?, ?, 'running', 'live', 'trigger.app_event', '{}', '{}', '{}', ?, ?)`,
      wid, automationId, t, t,
    );
    h.svc.db.run(
      `INSERT INTO automation_runs (id, workspace_id, automation_id, status, mode, trigger_type, trigger_json, graph_json, state_json, created_at, started_at) VALUES ('run_fine', ?, ?, 'waiting', 'live', 'trigger.app_event', '{}', '{}', '{}', ?, ?)`,
      wid, automationId, t, t,
    );
    assert.equal(h.svc.engine.sweepOrphanedRuns(), 1);
    assert.equal(h.svc.db.get<{ status: string }>(`SELECT status FROM automation_runs WHERE id = 'run_orphan'`)!.status, 'failed');
    assert.equal(h.svc.db.get<{ status: string }>(`SELECT status FROM automation_runs WHERE id = 'run_fine'`)!.status, 'waiting', 'runs waiting for an approval or a timer are left alone');
  });
});
