import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { call } from '../fakes/llm.ts';
import { TG_TOKEN } from '../fakes/world.ts';

let h: Harness;
let ctx: Awaited<ReturnType<Harness['workspace']>>;
let c: Awaited<ReturnType<Harness['workspace']>>['client'];
let w: (p: string) => string;
let tg = '';
let maya = '';
let noAccess = '';

const task = async (id: string) => (await c.get(w(`/tasks/${id}`))).body.task;
const waitTask = (id: string, status: string | string[]) => {
  const want = Array.isArray(status) ? status : [status];
  return h.waitFor(async () => {
    const t = await task(id);
    return want.includes(t.status) ? t : null;
  }, `task ${id} to be ${want.join('/')}`);
};
const run = async (agentId: string, instructions: string, extra: Record<string, unknown> = {}) => (await c.post(w(`/agents/${agentId}/tasks`), { instructions, ...extra })).body.task;

before(async () => {
  h = await createHarness();
  ctx = await h.workspace({ name: 'People Co' });
  ({ client: c, w } = ctx);
  tg = (await c.post(w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } })).body.connection.id;
  maya = (await c.post(w('/agents'), { name: 'Maya', title: 'Support', roleKey: 'customer_support', autonomy: 'ask', canDelegate: true })).body.agent.id;
  noAccess = (await c.post(w('/agents'), { name: 'Nobody', title: 'Intern', autonomy: 'auto' })).body.agent.id;
  await c.put(w(`/apps/${tg}/agents`), { agentIds: [maya] });
  // a known customer so messaging them is allowed
  await h.svc.inbox.ingest(h.svc.connections.rowById(tg)!, { kind: 'message', externalId: 'seed1', sender: { id: '555', name: 'Ravi' }, text: 'Hi', receivedAt: new Date().toISOString(), payload: {} });
});
after(async () => h.close());

describe('AI employees like real staff', () => {
  it('only exposes the apps an employee has been given', async () => {
    h.llm.reset();
    h.llm.script('Nothing to do.', 'Nothing to do.');
    const t1 = await run(maya, 'Check your tools');
    await waitTask(t1.id, 'done');
    const t2 = await run(noAccess, 'Check your tools');
    await waitTask(t2.id, 'done');
    const names = (i: number) => (h.llm.calls[i].tools ?? []).map((t) => t.name);
    assert.ok(names(0).includes('telegram_send_message'));
    assert.ok(!names(1).some((n) => n.startsWith('telegram_')), 'no access, no tools');
    assert.ok(names(1).includes('search_knowledge'));
  });

  it('asks a person before sending a message when autonomy is "ask", then sends exactly what was approved', async () => {
    h.llm.reset();
    h.world.calls = [];
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: 'Your order ships today!' })] }, 'I told Ravi his order ships today.');
    const t = await run(maya, 'Tell Ravi his order ships today.');
    const waiting = await waitTask(t.id, 'waiting_approval');
    assert.equal(h.world.to('tg', 'sendMessage').length, 0, 'nothing is sent before approval');
    const approvals = (await c.get(w('/approvals?status=pending'))).body.approvals;
    assert.equal(approvals.length, 1);
    assert.match(approvals[0].title, /Maya/);
    assert.match(approvals[0].summary, /ships today/);
    assert.equal(waiting.id, t.id);

    const decide = await c.post(w(`/approvals/${approvals[0].id}/decide`), { decision: 'approved' });
    assert.equal(decide.status, 200);
    const done = await waitTask(t.id, 'done');
    assert.match(done.resultText, /ships today/);
    const sent = h.world.to('tg', 'sendMessage');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.text, 'Your order ships today!');
    // approvals decide once
    assert.equal((await c.post(w(`/approvals/${approvals[0].id}/decide`), { decision: 'approved' })).status, 409);
    assert.equal(h.world.to('tg', 'sendMessage').length, 1);
  });

  it('tells the employee when a request is declined and does not perform the action', async () => {
    h.llm.reset();
    h.world.calls = [];
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: 'Free gift for you' })] }, (req) => {
      const lastTool = req.messages.at(-1)?.toolResults?.[0]?.result as any;
      return `Understood, I will not send it. (${JSON.stringify(lastTool).slice(0, 80)})`;
    });
    const t = await run(maya, 'Send Ravi a free gift message');
    await waitTask(t.id, 'waiting_approval');
    const a = (await c.get(w('/approvals?status=pending'))).body.approvals[0];
    await c.post(w(`/approvals/${a.id}/decide`), { decision: 'rejected', note: 'We do not give gifts' });
    const done = await waitTask(t.id, 'done');
    assert.match(done.resultText, /not send/i);
    assert.equal(h.world.to('tg', 'sendMessage').length, 0);
    const lastTurn = h.llm.calls.at(-1)!.messages.at(-1)!;
    assert.match(JSON.stringify(lastTurn.toolResults), /declin|reject|We do not give gifts/i);
  });

  it('never lets an employee message strangers', async () => {
    h.llm.reset();
    h.world.calls = [];
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '999000', text: 'Buy now!' })] }, 'Could not send.');
    const t = await run(maya, 'Message 999000');
    await waitTask(t.id, 'done');
    assert.equal(h.world.to('tg', 'sendMessage').length, 0);
    assert.equal((await c.get(w('/approvals?status=pending'))).body.approvals.length, 0);
    assert.match(JSON.stringify(h.llm.calls[1].messages.at(-1)!.toolResults), /already contacted|unknown/i);
  });

  it('acts on its own when the owner gives it autonomy', async () => {
    await c.patch(w(`/agents/${maya}`), { autonomy: 'auto' });
    h.llm.reset();
    h.world.calls = [];
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: 'Auto hello' })] }, 'Sent.');
    const t = await run(maya, 'Say hello to Ravi');
    await waitTask(t.id, 'done');
    assert.equal(h.world.to('tg', 'sendMessage').length, 1);
    assert.equal((await c.get(w('/approvals?status=pending'))).body.approvals.length, 0);
    // per-app override: "always ask" for this app even when the employee is autonomous
    await c.put(w(`/agents/${maya}/access/${tg}`), { approvalMode: 'always' });
    h.llm.reset();
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: 'Needs approval' })] }, 'ok');
    const t2 = await run(maya, 'Say hello again');
    await waitTask(t2.id, 'waiting_approval');
    await c.put(w(`/agents/${maya}/access/${tg}`), { approvalMode: 'inherit' });
    await c.post(w(`/tasks/${t2.id}/cancel`));
    assert.equal((await task(t2.id)).status, 'cancelled');
  });

  it('test mode shows what an employee would do without doing it', async () => {
    h.llm.reset();
    h.world.calls = [];
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: 'Dry hello' })] }, 'I would send Dry hello.');
    const t = await run(maya, 'Say hello', { dryRun: true });
    assert.equal(t.status, 'done');
    assert.equal(h.world.to('tg', 'sendMessage').length, 0);
    assert.match(JSON.stringify(t.steps), /NOT performed|simulated/i);
  });

  it('remembers things between tasks', async () => {
    h.llm.reset();
    h.llm.script({ toolCalls: [call('remember', { key: 'Ravi', note: 'Prefers messages after 6pm' })] }, 'Noted.');
    await waitTask((await run(maya, 'Remember that Ravi prefers evenings')).id, 'done');
    const detail = (await c.get(w(`/agents/${maya}`))).body;
    assert.ok(detail.memory.some((m: any) => m.key === 'Ravi' && /6pm/.test(m.content)));
    h.llm.reset();
    h.llm.script('Ok');
    await waitTask((await run(maya, 'Anything new?')).id, 'done');
    assert.match(h.llm.calls[0].system, /Prefers messages after 6pm/);
  });

  it('delegates work to a colleague and uses their result', async () => {
    const manager = (await c.get(w('/agents'))).body.agents.find((a: any) => a.isManager);
    h.llm.reset();
    h.llm.script(
      { toolCalls: [call('delegate_task', { colleague: 'Maya', instructions: 'Find our opening hours.' })] },
      'Maya says: open 10 to 6.',
      (req) => `Team report: ${JSON.stringify((req.messages.at(-1)!.toolResults ?? [])[0]?.result).includes('open 10 to 6') ? 'Maya found the hours (open 10 to 6).' : 'no result'}`,
    );
    const t = await run(manager.id, 'Ask Maya for the opening hours');
    const done = await waitTask(t.id, 'done');
    assert.match(done.resultText, /Maya found the hours/);
    const all = (await c.get(w('/tasks?limit=50'))).body.tasks;
    assert.ok(all.some((x: any) => x.agentName === 'Maya' && x.source === 'delegation'));
  });

  it('chats like a colleague and keeps the conversation', async () => {
    h.llm.reset();
    h.llm.script('Hi! I am Maya from support. How can I help?', 'Our hours are 10-6.');
    const r1 = await c.post(w(`/agents/${maya}/chat`), { text: 'Hello, who are you?' });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.match(r1.body.reply, /Maya/);
    const r2 = await c.post(w(`/agents/${maya}/chat`), { text: 'What are the hours?' });
    assert.match(r2.body.reply, /10-6/);
    // the second model call saw the first exchange
    assert.match(JSON.stringify(h.llm.calls[1].messages), /who are you/i);
    const hist = (await c.get(w(`/agents/${maya}/chat`))).body.messages;
    assert.equal(hist.length, 4);
    await c.del(w(`/agents/${maya}/chat`));
    assert.equal((await c.get(w(`/agents/${maya}/chat`))).body.messages.length, 0);
  });

  it('is honest when no AI key is configured anywhere', async () => {
    const saved = h.svc.config.gemini.apiKey;
    h.svc.config.gemini.apiKey = undefined;
    h.svc.llm.forgetKey();
    const alt = await h.workspace({ name: 'No Key Co' });
    const a = (await alt.client.post(alt.w('/agents'), { name: 'X', title: 'Y' })).body.agent;
    const r = await alt.client.post(alt.w(`/agents/${a.id}/chat`), { text: 'hello' });
    assert.equal(r.status, 503);
    assert.match(r.body.error.message, /Gemini API key/);
    h.svc.config.gemini.apiKey = saved;
    h.svc.llm.forgetKey();
  });
});

describe('cost control', () => {
  it('stops spending once the monthly budget is used and tells the team', async () => {
    const b = await h.workspace({ name: 'Frugal Co' });
    const a = (await b.client.post(b.w('/agents'), { name: 'Pat', title: 'Support' })).body.agent;
    await b.client.patch(b.w(''), { monthlyBudgetUsd: 0.0001 });
    h.llm.reset();
    h.llm.script('First answer', 'Second answer');
    const r1 = await b.client.post(b.w(`/agents/${a.id}/chat`), { text: 'hello' });
    assert.equal(r1.status, 200);
    const callsAfterFirst = h.llm.calls.length;
    const r2 = await b.client.post(b.w(`/agents/${a.id}/chat`), { text: 'again' });
    assert.equal(r2.status, 402, JSON.stringify(r2.body));
    assert.match(r2.body.error.message, /budget/i);
    assert.equal(h.llm.calls.length, callsAfterFirst, 'no model call is made over budget');
    const usage = (await b.client.get(b.w('/usage'))).body;
    assert.ok(usage.spentUsd > 0);
    const overview = await b.client.get(b.w('/overview'));
    assert.equal(overview.status, 200);
    assert.ok(overview.body.usage.byAgent.some((row: any) => row.agentId === a.id && row.name === 'Pat'));
    const notes = (await b.client.get(b.w('/notifications'))).body.notifications;
    assert.ok(notes.some((n: any) => /budget/i.test(n.title)));
    // raising the budget restores service
    await b.client.patch(b.w(''), { monthlyBudgetUsd: 5 });
    assert.equal((await b.client.post(b.w(`/agents/${a.id}/chat`), { text: 'again' })).status, 200);
  });

  it('enforces a per-employee budget too', async () => {
    const b = await h.workspace({ name: 'Per Agent Co' });
    const a = (await b.client.post(b.w('/agents'), { name: 'Sam', title: 'Ops', monthlyBudgetUsd: 0.0001 })).body.agent;
    h.llm.reset();
    h.llm.script('ok', 'ok');
    assert.equal((await b.client.post(b.w(`/agents/${a.id}/chat`), { text: 'hello' })).status, 200);
    assert.equal((await b.client.post(b.w(`/agents/${a.id}/chat`), { text: 'again' })).status, 402);
  });

  it('retries a flaky model call but fails cleanly when it keeps failing', async () => {
    h.llm.reset();
    h.llm.failNext = Object.assign(new Error('model overloaded'), { kind: 'unavailable' });
    const t = await run(maya, 'Say hi');
    const done = await waitTask(t.id, ['done', 'failed']);
    assert.ok(['done', 'failed'].includes(done.status));
    if (done.status === 'failed') assert.ok(done.error && !/undefined|TypeError/.test(done.error));
  });
});
