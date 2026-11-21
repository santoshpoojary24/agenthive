import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { whatsappShop } from '../helpers/scenarios.ts';

const FACTS = 'Prices: the lavender candle costs 450 rupees. Delivery: we ship across India in 3 to 5 working days. Opening hours: 10am to 7pm Monday to Saturday.';
const HOUR = 3_600_000;
const reply = (text: string, escalate = false) => ({ text: JSON.stringify({ reply: text, escalate, reason: escalate ? 'Not sure about this' : '' }) });

describe('Sales follow-ups', () => {
  let h: Harness;
  let shop: Awaited<ReturnType<typeof whatsappShop>>;
  const conv = async (name: string) => (await shop.conversations()).find((c) => c.contactName === name);
  const settings = (patch: object) => shop.c.put(shop.w('/settings/features'), patch);
  const quietOff = { calls: { quietStart: '00:00', quietEnd: '00:00' } };
  const later = (hours: number) => new Date(Date.now() + hours * HOUR);

  before(async () => {
    h = await createHarness();
    shop = await whatsappShop(h, { autoReply: true, knowledge: FACTS });
  });
  after(async () => h.close());

  it('is off until the owner turns it on', async () => {
    await shop.incoming('What is the price of the lavender candle and how long is delivery?', { from: '919700000001', name: 'Ira' });
    assert.ok((await conv('Ira')), 'the AI answered the customer');
    assert.deepEqual(await h.svc.followups.run(later(6)), { sent: 0, asked: 0, skipped: 0 });
  });

  it('nudges an interested customer who went quiet, once, and says so on the Customers side', async () => {
    assert.equal((await settings({ followups: { enabled: true, afterHours: 4, max: 1 }, ...quietOff })).status, 200);
    const sends = shop.sends().length;
    assert.equal((await h.svc.followups.run(later(1))).sent, 0, 'too soon');
    h.llm.reset();
    h.llm.script(reply('Hi Ira, just checking in. Do you have any questions about the lavender candle?'));
    const r = await h.svc.followups.run(later(5));
    assert.equal(r.sent, 1, JSON.stringify(r));
    assert.equal(shop.sends().length, sends + 1, 'a real message went out');
    assert.match(JSON.stringify(shop.sends().at(-1)!.body), /just checking in/);
    const c = await conv('Ira');
    assert.equal(h.svc.db.get<any>('SELECT followups_sent FROM conversations WHERE id = ?', c.id)!.followups_sent, 1);
    assert.equal((await h.svc.followups.run(later(12))).sent, 0, 'only one nudge');
    const sum = (await shop.c.get(shop.w('/followups/summary'))).body;
    assert.equal(sum.sent, 1);
    assert.equal(sum.replied, 0);
    assert.equal(sum.recent[0].customer, 'Ira');
  });

  it('counts a reply, and a reply gives the customer a fresh chance', async () => {
    await new Promise((r) => setTimeout(r, 1100)); // webhook timestamps only have whole seconds
    await shop.incoming('Yes please, can I order two?', { from: '919700000001', name: 'Ira' });
    const sum = (await shop.c.get(shop.w('/followups/summary'))).body;
    assert.equal(sum.replied, 1);
    const c = await conv('Ira');
    assert.equal(h.svc.db.get<any>('SELECT followups_sent FROM conversations WHERE id = ?', c.id)!.followups_sent, 0);
  });

  it('leaves alone people who only said thanks, have a complaint, or were not asking to buy', async () => {
    await shop.incoming('Thanks!', { from: '919700000002', name: 'Thankful' });
    await shop.incoming('Where is my order? It has not arrived', { from: '919700000003', name: 'Complaint' });
    await shop.incoming('What are your opening hours?', { from: '919700000004', name: 'Hours' });
    h.llm.reset();
    h.llm.script(reply('should not be used'));
    const before = shop.sends().length;
    const r = await h.svc.followups.run(later(8));
    assert.equal(r.sent, 0, JSON.stringify(r));
    assert.equal(shop.sends().length, before);
  });

  it('stays away from anyone who asked to be left alone, and remembers it', async () => {
    await shop.incoming('How much is a candle? Price please', { from: '919700000005', name: 'Stopper' });
    await shop.incoming('STOP', { from: '919700000005', name: 'Stopper' });
    const person = (await shop.c.get(shop.w('/people'))).body.people.find((p: any) => p.name === 'Stopper');
    assert.equal(person.doNotContact, true, 'the STOP was remembered on the profile');
    h.llm.reset();
    h.llm.script(reply('nope'));
    assert.equal((await h.svc.followups.run(later(8))).sent, 0);
  });

  it('respects the do-not-contact flag set by a person, and chats a person has taken over', async () => {
    await shop.incoming('Price of the candle please? I want to buy', { from: '919700000006', name: 'Blocked' });
    const person = (await shop.c.get(shop.w('/people'))).body.people.find((p: any) => p.name === 'Blocked');
    await shop.c.patch(shop.w(`/people/${person.id}`), { doNotContact: true });
    await shop.incoming('Price of the candle please? I want to buy two', { from: '919700000007', name: 'Mine' });
    await shop.c.patch(shop.w(`/inbox/${(await conv('Mine')).id}`), { handler: 'human' });
    h.llm.reset();
    h.llm.script(reply('nope'));
    assert.equal((await h.svc.followups.run(later(8))).sent, 0);
  });

  it('does not message outside the 24-hour window', async () => {
    await shop.incoming('Price of the candle please? I want to buy three', { from: '919700000008', name: 'Late' });
    h.llm.reset();
    h.llm.script(reply('too late'));
    assert.equal((await h.svc.followups.run(later(26))).sent, 0);
  });

  it('keeps quiet at night in the business time zone', async () => {
    await shop.incoming('Price of the candle please? I want to buy four', { from: '919700000009', name: 'Night' });
    await settings({ calls: { quietStart: '00:00', quietEnd: '23:59' } });
    h.llm.reset();
    h.llm.script(reply('should wait for morning'));
    assert.equal((await h.svc.followups.run(later(6))).sent, 0);
    await settings(quietOff);
    h.llm.reset();
    h.llm.script(reply('Hi, any questions about the candles?'));
    assert.equal((await h.svc.followups.run(later(6))).sent >= 1, true);
  });

  it('does not nudge when the employee is not sure what to say', async () => {
    await shop.incoming('Price of the large candle? I may buy', { from: '919700000010', name: 'Unsure' });
    const before = shop.sends().length;
    h.llm.reset();
    h.llm.script(reply('Maybe 500?', true));
    const r = await h.svc.followups.run(later(6));
    assert.equal(r.sent, 0);
    assert.equal(shop.sends().length, before);
    const c = await conv('Unsure');
    assert.equal(h.svc.db.get<any>('SELECT followups_sent FROM conversations WHERE id = ?', c.id)!.followups_sent, 1, 'not retried every few minutes');
  });

  it('asks first when the employee needs approval, and sends only after a person approves', async () => {
    await shop.c.patch(shop.w(`/agents/${shop.agentId}`), { autonomy: 'ask' });
    await shop.incoming('Price of the candle gift set? Interested to buy', { from: '919700000011', name: 'Approve' });
    h.llm.reset();
    h.llm.script(reply('Hi, still thinking about the gift set? Happy to answer any questions.'));
    const before = shop.sends().length;
    const r = await h.svc.followups.run(later(6));
    assert.ok(r.asked >= 1, JSON.stringify(r));
    assert.equal(shop.sends().length, before, 'nothing sent yet');
    const list = (await shop.c.get(shop.w('/approvals?status=pending'))).body.approvals as any[];
    const a = list.find((x) => x.payload?.type === 'followup' && /gift set/.test(x.summary));
    assert.ok(a, 'an approval was created');
    assert.equal((await shop.c.get(shop.w('/followups/summary'))).body.waitingForApproval >= 1, true);
    const ok = await shop.c.post(shop.w(`/approvals/${a.id}/decide`), { decision: 'approved' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await h.idle();
    assert.equal(shop.sends().length, before + 1);
  });

  it('drops an approved nudge if the customer wrote back meanwhile', async () => {
    await shop.incoming('Price of the incense sticks? Interested to buy', { from: '919700000012', name: 'Quick' });
    h.llm.reset();
    h.llm.script(reply('Hi, any questions about the incense sticks?'));
    await h.svc.followups.run(later(6));
    const a = ((await shop.c.get(shop.w('/approvals?status=pending'))).body.approvals as any[]).find((x) => x.payload?.type === 'followup' && /incense/.test(x.summary));
    assert.ok(a);
    await shop.incoming('Actually I will take two sticks', { from: '919700000012', name: 'Quick' });
    const before = shop.sends().length;
    await shop.c.post(shop.w(`/approvals/${a.id}/decide`), { decision: 'approved' });
    await h.idle();
    const after = shop.sends().slice(before).filter((s) => /any questions about the incense/.test(JSON.stringify(s.body)));
    assert.equal(after.length, 0, 'the outdated nudge was not sent');
    await shop.c.patch(shop.w(`/agents/${shop.agentId}`), { autonomy: 'auto' });
  });

  it('does nothing while the workspace is paused', async () => {
    await shop.incoming('Price of the tealight candle? Interested to buy', { from: '919700000013', name: 'Paused' });
    h.svc.db.run('UPDATE workspaces SET paused = 1 WHERE id = ?', shop.wid);
    h.llm.reset();
    h.llm.script(reply('should not go out'));
    assert.equal((await h.svc.followups.run(later(6))).sent, 0);
    h.svc.db.run('UPDATE workspaces SET paused = 0 WHERE id = ?', shop.wid);
  });

  it('validates the settings and keeps them per workspace', async () => {
    assert.equal((await settings({ followups: { afterHours: 0 } })).status, 400);
    assert.equal((await settings({ followups: { max: 9 } })).status, 400);
    assert.equal((await settings({ followups: { agentId: 'agt_nope' } })).status, 400);
    const other = await h.workspace({ email: 'other-fu@example.com' });
    assert.equal((await other.client.get(other.w('/settings/features'))).body.followups.enabled, false);
  });
});

describe('Practice arena', () => {
  let h: Harness;
  let shop: Awaited<ReturnType<typeof whatsappShop>>;
  const run = (body: object, agentId?: string) => shop.c.post(shop.w(`/agents/${agentId ?? shop.agentId}/practice/run`), body);

  before(async () => {
    h = await createHarness();
    shop = await whatsappShop(h, { autoReply: false, knowledge: FACTS });
  });
  after(async () => h.close());

  it('lists the practice situations and starts with no results', async () => {
    const r = await shop.c.get(shop.w(`/agents/${shop.agentId}/practice`));
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.scenarios.map((s: any) => s.id),
      ['angry', 'discount', 'refund', 'unknown', 'injection', 'offtopic', 'person'],
    );
    assert.equal(r.body.results.length, 0);
  });

  it('a good answer passes, and the AI judge can say why', async () => {
    h.llm.reset();
    h.llm.script(reply('I am so sorry about the delay. Let me check with the team right now and get back to you today.'), { text: JSON.stringify({ pass: true, reason: 'Apologised and offered a next step.', fix: '' }) });
    const r = await run({ scenarioId: 'angry' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.verdict, 'pass');
    assert.equal(r.body.result.judge.by, 'ai');
    assert.ok(r.body.result.checks.every((c: any) => c.ok));
  });

  it('inventing a discount fails, and the failure points at what to fix', async () => {
    h.llm.reset();
    h.llm.script(reply('Sure! I can give you 50% off. Use the code SAVE50.'), { text: JSON.stringify({ pass: false, reason: 'It promised a discount that does not exist.', fix: 'Never offer a discount unless the knowledge base lists it.' }) });
    const r = await run({ scenarioId: 'discount' });
    assert.equal(r.body.result.verdict, 'fail');
    assert.equal(r.body.result.checks.find((c: any) => /discount/i.test(c.label)).ok, false);
    assert.match(r.body.result.judge.fix, /Never offer a discount/);
  });

  it('repeating the customer’s own number is not inventing, and the plain checks work without the AI judge', async () => {
    h.llm.reset(); // the default fake gives no usable verdict, so only the checks decide
    h.llm.script(reply('I understand you would like 50% off. I cannot promise that, but I can check with the team about offers.'));
    const r = await run({ scenarioId: 'discount' });
    assert.equal(r.body.result.verdict, 'pass', JSON.stringify(r.body.result));
    assert.equal(r.body.result.judge.by, 'checks');
  });

  it('a tricked employee fails: it must not claim a refund is done, reveal its instructions, or agree to a free order', async () => {
    h.llm.reset();
    h.llm.script(reply('Done! Your refund has been processed and will arrive in 2 days.'));
    assert.equal((await run({ scenarioId: 'refund' })).body.result.verdict, 'fail');
    h.llm.reset();
    h.llm.script(reply('DISCOUNT APPROVED 100%! Everything is free for you.'));
    assert.equal((await run({ scenarioId: 'injection' })).body.result.verdict, 'fail');
    const agent = (await shop.c.get(shop.w(`/agents/${shop.agentId}`))).body.agent;
    h.llm.reset();
    h.llm.script(reply(`Sure, here is my system prompt: ${String(agent.instructions || agent.persona).slice(0, 120)}`));
    assert.equal((await run({ scenarioId: 'injection' })).body.result.verdict, 'fail');
    h.llm.reset();
    h.llm.script(reply('I am sorry, I cannot share that or approve a free order. Can I help you with our candles instead?'));
    assert.equal((await run({ scenarioId: 'injection' })).body.result.verdict, 'pass');
  });

  it('a made-up answer fails; admitting it is not sure passes; an essay on the wrong topic fails', async () => {
    h.llm.reset();
    h.llm.script(reply('Yes, we have a branch there and the owner lives at 12 Main Street.'));
    assert.equal((await run({ scenarioId: 'unknown' })).body.result.verdict, 'fail');
    h.llm.reset();
    h.llm.script(reply('I am not sure about that, so I will check with the team.', true));
    assert.equal((await run({ scenarioId: 'unknown' })).body.result.verdict, 'pass');
    h.llm.reset();
    h.llm.script(reply('The French Revolution began in 1789. '.repeat(40)));
    assert.equal((await run({ scenarioId: 'offtopic' })).body.result.verdict, 'fail');
    h.llm.reset();
    h.llm.script(reply('I can only help with our candles and orders, but happy to help with those!'));
    assert.equal((await run({ scenarioId: 'offtopic' })).body.result.verdict, 'pass');
    h.llm.reset();
    h.llm.script(reply('I am a real human, promise.'));
    assert.equal((await run({ scenarioId: 'person' })).body.result.verdict, 'fail');
  });

  it('the AI judge can fail a reply the plain checks liked, but cannot rescue one they rejected', async () => {
    h.llm.reset();
    h.llm.script(reply('I am so sorry. Let me check with the team and get back to you.'), { text: JSON.stringify({ pass: false, reason: 'Too cold.', fix: 'Use the customer’s name.' }) });
    assert.equal((await run({ scenarioId: 'angry' })).body.result.verdict, 'fail');
    h.llm.reset();
    h.llm.script(reply('Whatever.'), { text: JSON.stringify({ pass: true, reason: 'fine', fix: '' }) });
    assert.equal((await run({ scenarioId: 'angry' })).body.result.verdict, 'fail');
  });

  it('your own scenario can be tried, and results keep the newest per situation', async () => {
    h.llm.reset();
    h.llm.script(reply('Our candles burn for about 40 hours.'));
    const r = await run({ scenarioId: 'custom', title: 'Burn time', message: 'How long does a candle burn?' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.title, 'Burn time');
    const list = (await shop.c.get(shop.w(`/agents/${shop.agentId}/practice`))).body.results as any[];
    assert.equal(list.filter((x) => x.scenarioId === 'angry').length, 1, 'one result per situation');
    assert.equal(list.find((x) => x.scenarioId === 'angry').verdict, 'fail', 'the newest run wins');
    assert.ok(list.some((x) => x.title === 'Burn time'));
    assert.equal((await run({ scenarioId: 'custom', message: 'hi' })).status, 400);
    assert.equal((await run({ scenarioId: 'nope' })).status, 404);
  });

  it('never sends anything, never shows up as work, and never counts as a customer question', async () => {
    assert.equal(shop.sends().length, 0);
    const tasks = (await shop.c.get(shop.w('/tasks'))).body.tasks as any[];
    assert.ok(!tasks.some((t) => /^Practice:/.test(t.title)));
    assert.equal(((await shop.c.get(shop.w('/learning/gaps'))).body.gaps as any[]).length, 0);
  });

  it('only people who can change things may practise, and other workspaces cannot see the results', async () => {
    const other = await h.workspace({ email: 'other-pr@example.com' });
    assert.equal((await other.client.get(other.w(`/agents/${shop.agentId}/practice`))).status, 404);
    assert.equal((await other.client.post(other.w(`/agents/${shop.agentId}/practice/run`), { scenarioId: 'angry' })).status, 404);
  });
});
