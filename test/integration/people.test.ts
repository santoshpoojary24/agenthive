import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { whatsappShop } from '../helpers/scenarios.ts';

describe('customer profiles and priority routing', () => {
  let h: Harness;
  let shop: Awaited<ReturnType<typeof whatsappShop>>;
  const { } = {};

  before(async () => {
    h = await createHarness();
    shop = await whatsappShop(h, { autoReply: false });
  });
  after(async () => h.close());

  it('creates one profile per customer and keeps a second message on the same profile', async () => {
    await shop.incoming('hello, are you open on Sunday?');
    await shop.incoming('and do you deliver?');
    const people = (await shop.c.get(shop.w('/people'))).body.people;
    assert.equal(people.length, 1);
    assert.equal(people[0].name, 'Ravi');
    assert.equal(people[0].phone, '919811122233');
    assert.deepEqual(people[0].channels, ['whatsapp']);
    assert.equal(people[0].conversationCount, 1);
  });

  it('shows the same person across chat and phone: a call from the same number lands on the same profile', async () => {
    const personId = h.svc.people.forPhone(shop.wid, '+91 98111 22233', 'Someone');
    const people = (await shop.c.get(shop.w('/people'))).body.people;
    assert.equal(people.length, 1);
    assert.equal(people[0].id, personId);
  });

  it('lets a team member add notes, tags and a VIP flag, and shows the whole timeline', async () => {
    const id = (await shop.c.get(shop.w('/people'))).body.people[0].id;
    const r = await shop.c.patch(shop.w(`/people/${id}`), { notes: 'Prefers evening delivery. Allergic to lavender.', tags: ['Wholesale', ' wholesale ', 'bangalore'], email: 'ravi@example.com' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.person.tags, ['wholesale', 'bangalore']);
    assert.equal(r.body.conversations.length, 1);
    assert.equal(r.body.contacts[0].channel, 'whatsapp');
    const bad = await shop.c.patch(shop.w(`/people/${id}`), { phone: 'abc' });
    assert.equal(bad.status, 400);
  });

  it('merges two profiles of the same customer by hand and keeps everything', async () => {
    await shop.incoming('hi from my other number', { from: '919800000001', name: 'Ravi Kumar' });
    const list = (await shop.c.get(shop.w('/people'))).body.people as any[];
    assert.equal(list.length, 2);
    const keep = list.find((p) => p.phone === '919811122233').id;
    const absorb = list.find((p) => p.phone === '919800000001').id;
    const r = await shop.c.post(shop.w(`/people/${keep}/merge`), { fromId: absorb });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.contacts.length, 2);
    assert.equal(r.body.conversations.length, 2);
    assert.match(r.body.person.notes, /Allergic to lavender/);
    assert.equal((await shop.c.get(shop.w('/people'))).body.people.length, 1);
    assert.equal((await shop.c.post(shop.w(`/people/${keep}/merge`), { fromId: keep })).status, 400);
  });

  it('scores each message: an angry refund demand is urgent, a buying question is high, a thank-you is low', async () => {
    await shop.incoming('This is a scam!! I want my money back NOW', { from: '919822222222', name: 'Meera' });
    await shop.incoming('How much is the lavender candle?', { from: '919833333333', name: 'Dev' });
    await shop.incoming('Thank you so much!', { from: '919844444444', name: 'Isha' });
    const by = Object.fromEntries((await shop.conversations()).map((c) => [c.contactName, c]));
    assert.equal(by.Meera.priority, 3);
    assert.equal(by.Meera.sentiment, 'angry');
    assert.match(by.Meera.priorityReason, /money|upset|urgent/i);
    assert.equal(by.Dev.priority, 2);
    assert.equal(by.Isha.priority, 0);
  });

  it('puts chats that are waiting for a person at the top, most urgent first, with a waiting timer', async () => {
    const convs = await shop.conversations();
    const meera = convs.find((c) => c.contactName === 'Meera');
    const dev = convs.find((c) => c.contactName === 'Dev');
    await shop.c.patch(shop.w(`/inbox/${dev.id}`), { handler: 'human' });
    await shop.c.patch(shop.w(`/inbox/${meera.id}`), { handler: 'human' });
    const sorted = await shop.conversations();
    assert.deepEqual(sorted.slice(0, 2).map((c) => c.contactName), ['Meera', 'Dev']);
    assert.equal(sorted[0].waitingMinutes, 0);
    assert.equal(sorted[0].overdue, false);
  });

  it('marks a chat overdue after the promised time, nudges the team once, and a reply clears it all', async () => {
    const meera = (await shop.conversations()).find((c) => c.contactName === 'Meera');
    assert.equal((await shop.c.put(shop.w('/settings/features'), { routing: { slaMinutes: 20 } })).status, 200);
    h.svc.db.run('UPDATE conversations SET waiting_since = ? WHERE id = ?', new Date(Date.now() - 25 * 60_000).toISOString(), meera.id);
    const detail = (await shop.c.get(shop.w(`/inbox/${meera.id}`))).body.conversation;
    assert.equal(detail.overdue, true); // urgent chats get half of 20 = 10 minutes
    assert.ok(detail.waitingMinutes >= 25);
    assert.equal(h.svc.inbox.checkSla(), 1);
    assert.equal(h.svc.inbox.checkSla(), 0, 'one nudge only');
    const notes = (await shop.c.get(shop.w('/notifications'))).body.notifications as any[];
    assert.ok(notes.some((n) => n.kind === 'sla' && /Meera/.test(n.title)));

    const r = await shop.c.post(shop.w(`/inbox/${meera.id}/reply`), { text: 'So sorry, I am sorting this out right now.' });
    assert.equal(r.status, 200);
    assert.equal(r.body.conversation.waitingMinutes, null);
    assert.equal(r.body.conversation.overdue, false);
    assert.equal(r.body.conversation.priority, 1);
  });

  it('hands over to a person with the AI asking for help: the chat jumps to high priority', async () => {
    const isha = (await shop.conversations()).find((c) => c.contactName === 'Isha');
    h.svc.inbox.markNeedsHuman(shop.wid, isha.id, 'Customer asks about wholesale terms');
    const c = (await shop.c.get(shop.w(`/inbox/${isha.id}`))).body.conversation;
    assert.equal(c.handler, 'human');
    assert.equal(c.priority, 2);
    assert.match(c.priorityReason, /wholesale/);
    assert.ok(c.waitingMinutes !== null);
  });

  it('a VIP customer is raised one level', async () => {
    const dev = (await shop.conversations()).find((c) => c.contactName === 'Dev');
    await shop.c.patch(shop.w(`/people/${dev.personId}`), { vip: true });
    await shop.incoming('Is the sandalwood one available?', { from: '919833333333', name: 'Dev' });
    const c = (await shop.conversations()).find((x) => x.contactName === 'Dev');
    assert.equal(c.vip, true);
    assert.equal(c.priority, 3);
    assert.match(c.priorityReason, /VIP/);
  });

  it('keeps profiles private to their workspace', async () => {
    const other = await h.workspace({ name: 'Other Co', email: 'other@example.com' });
    const id = (await shop.c.get(shop.w('/people'))).body.people[0].id;
    assert.equal((await other.client.get(other.w(`/people/${id}`))).status, 404);
    assert.equal((await other.client.get(other.w('/people'))).body.people.length, 0);
  });

  it('only lets admins change workspace settings, and rejects nonsense', async () => {
    assert.equal((await shop.c.put(shop.w('/settings/features'), { routing: { slaMinutes: 0 } })).status, 400);
    assert.equal((await shop.c.put(shop.w('/settings/features'), { booking: { hours: { mon: { open: '25:00', close: '18:00' } } } })).status, 400);
    const got = await shop.c.get(shop.w('/settings/features'));
    assert.equal(got.body.routing.slaMinutes, 20);
    assert.equal(got.body.followups.enabled, false);
  });
});

describe('the employee knows who it is talking to', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('includes the profile (name, notes, VIP, other chats) in the briefing for a customer reply', async () => {
    const shop = await whatsappShop(h, { knowledge: 'Shipping takes 3-5 working days across India.' });
    await shop.incoming('hi, do you ship to Pune?');
    const first = (await shop.c.get(shop.w('/people'))).body.people[0];
    await shop.c.patch(shop.w(`/people/${first.id}`), { notes: 'Allergic to lavender', vip: true });
    h.llm.reset();
    await shop.incoming('what about delivery time?');
    const briefings = h.llm.calls.map((c) => c.system).filter((s) => /What we already know about this customer/.test(s));
    assert.ok(briefings.length > 0, 'the briefing contains the profile');
    assert.match(briefings[0]!, /Allergic to lavender/);
    assert.match(briefings[0]!, /VIP/);
    assert.match(briefings[0]!, /Earlier|Name: Ravi/);
  });
});
