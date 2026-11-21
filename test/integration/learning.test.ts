import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { whatsappShop } from '../helpers/scenarios.ts';

const FACTS = 'Delivery: we ship across India in 3 to 5 working days. Shipping is free above 999 rupees. Opening hours: 10am to 7pm Monday to Saturday.';

describe('Copilot, lessons from corrections, and the knowledge-gap report', () => {
  let h: Harness;
  let shop: Awaited<ReturnType<typeof whatsappShop>>;
  const lessons = async () => (await shop.c.get(shop.w('/learning/lessons'))).body.lessons as any[];
  const gaps = async (status = 'open') => (await shop.c.get(shop.w(`/learning/gaps?status=${status}`))).body.gaps as any[];
  const convOf = async (name: string) => (await shop.conversations()).find((c) => c.contactName === name);

  before(async () => {
    h = await createHarness();
    shop = await whatsappShop(h, { autoReply: true, knowledge: FACTS });
  });
  after(async () => h.close());

  describe('Copilot', () => {
    let convId: string;
    let draftId: string;

    it('writes a draft from the knowledge base and sends nothing', async () => {
      // a customer whose chat the team has taken over
      await shop.incoming('How long does delivery take?', { from: '919800000010', name: 'Dev' });
      convId = (await convOf('Dev')).id;
      await shop.c.patch(shop.w(`/inbox/${convId}`), { handler: 'human' });
      const sentBefore = shop.sends().length;
      const r = await shop.c.post(shop.w(`/inbox/${convId}/draft`), {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      draftId = r.body.draft.id;
      assert.match(r.body.draft.text, /ship|deliver|3 to 5/i);
      assert.equal(shop.sends().length, sentBefore, 'a draft must never be sent');
    });

    it('keeps the same draft until asked for another, and hides draft work from the task list', async () => {
      const again = await shop.c.post(shop.w(`/inbox/${convId}/draft`), {});
      assert.equal(again.body.draft.id, draftId);
      const get = await shop.c.get(shop.w(`/inbox/${convId}/draft`));
      assert.equal(get.body.draft.id, draftId);
      assert.equal(get.body.autoSuggest, true);
      const fresh = await shop.c.post(shop.w(`/inbox/${convId}/draft`), { force: true });
      assert.notEqual(fresh.body.draft.id, draftId);
      draftId = fresh.body.draft.id;
      const tasks = (await shop.c.get(shop.w('/tasks'))).body.tasks as any[];
      assert.ok(!tasks.some((t) => /Draft a reply/.test(t.title)), 'draft tasks are internal');
    });

    it('sending the draft unchanged is not a correction', async () => {
      const text = (await shop.c.get(shop.w(`/inbox/${convId}/draft`))).body.draft.text;
      const r = await shop.c.post(shop.w(`/inbox/${convId}/reply`), { text, draftId });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await h.idle();
      assert.equal(h.svc.db.get<any>('SELECT status FROM reply_drafts WHERE id = ?', draftId)!.status, 'sent');
      assert.equal(h.svc.db.get<any>(`SELECT COUNT(*) AS c FROM corrections WHERE source = 'copilot_edit'`)!.c, 0);
    });

    it('an edited draft is remembered, and turns into a rule that waits for one click', async () => {
      await shop.incoming('Do you ship to Goa?', { from: '919800000011', name: 'Goa Guy' });
      const id = (await convOf('Goa Guy')).id;
      await shop.c.patch(shop.w(`/inbox/${id}`), { handler: 'human' });
      const d = (await shop.c.post(shop.w(`/inbox/${id}/draft`), {})).body.draft;
      h.llm.reset();
      h.llm.script({ text: JSON.stringify({ lesson: 'We ship to Goa and the whole of India; Goa orders take 5 to 7 working days.', worthwhile: true }) });
      const edited = 'Yes! We ship to Goa. It usually takes 5 to 7 working days because of the ferry route.';
      assert.equal((await shop.c.post(shop.w(`/inbox/${id}/reply`), { text: edited, draftId: d.id })).status, 200);
      await h.idle();
      assert.equal(h.svc.db.get<any>('SELECT status FROM reply_drafts WHERE id = ?', d.id)!.status, 'edited');
      const l = (await lessons()).find((x) => /Goa/.test(x.text));
      assert.ok(l, 'a rule was suggested');
      assert.equal(l.status, 'suggested');
      assert.equal(l.example.after, edited);
      const bell = (await shop.c.get(shop.w('/notifications'))).body.notifications as any[];
      assert.ok(bell.some((n) => n.kind === 'learning'));
    });

    it('does nothing the customer or a viewer should be able to trigger: unknown conversation is a 404', async () => {
      assert.equal((await shop.c.post(shop.w('/inbox/cnv_nope/draft'), {})).status, 404);
    });

    it('refuses to draft when there is no AI employee to write it', async () => {
      const other = await h.workspace({ email: 'nobody@example.com' });
      // a conversation cannot exist without a connection, so only check the friendly error path via the service
      await assert.rejects(() => h.svc.replyWriter.draft(other.wid, 'cnv_x', { id: 'u' }), /not found/i);
    });
  });

  describe('lessons', () => {
    let lessonId: string;

    it('a rule is used by the employee only after it is turned on', async () => {
      const l = (await lessons()).find((x) => /Goa/.test(x.text));
      lessonId = l.id;
      h.llm.reset();
      await shop.incoming('Do you deliver in Goa?', { from: '919800000012', name: 'Asha' });
      assert.ok(h.llm.calls.length > 0);
      assert.ok(!h.llm.calls.some((c) => /Lessons from your own team/.test(c.system)), 'suggested rules are not used');
      const on = await shop.c.patch(shop.w(`/learning/lessons/${lessonId}`), { status: 'active' });
      assert.equal(on.status, 200, JSON.stringify(on.body));
      h.llm.reset();
      await shop.incoming('Is Goa delivery possible?', { from: '919800000012', name: 'Asha' });
      const sys = h.llm.calls.map((c) => c.system).find((s) => /Lessons from your own team/.test(s));
      assert.ok(sys, 'the briefing includes the rule');
      assert.match(sys!, /Goa orders take 5 to 7 working days/);
      const off = await shop.c.patch(shop.w(`/learning/lessons/${lessonId}`), { status: 'off' });
      assert.equal(off.body.lesson.status, 'off');
      h.llm.reset();
      await shop.incoming('Goa shipping time please', { from: '919800000012', name: 'Asha' });
      assert.ok(!h.llm.calls.some((c) => /Lessons from your own team/.test(c.system)));
    });

    it('a team member can write a rule by hand, edit it and delete it; bad input is explained', async () => {
      const made = await shop.c.post(shop.w('/learning/lessons'), { text: 'Never promise delivery on a Sunday.' });
      assert.equal(made.status, 201);
      assert.equal(made.body.lesson.status, 'active');
      const edit = await shop.c.patch(shop.w(`/learning/lessons/${made.body.lesson.id}`), { text: 'We never deliver on Sundays.' });
      assert.equal(edit.body.lesson.text, 'We never deliver on Sundays.');
      assert.equal((await shop.c.post(shop.w('/learning/lessons'), { text: 'x' })).status, 400);
      assert.equal((await shop.c.post(shop.w('/learning/lessons'), { text: 'Fine rule here', agentId: 'agt_other' })).status, 400);
      assert.equal((await shop.c.del(shop.w(`/learning/lessons/${made.body.lesson.id}`))).status, 200);
      assert.equal((await shop.c.del(shop.w(`/learning/lessons/${made.body.lesson.id}`))).status, 404);
    });

    it('works out a plain rule even when the AI cannot word it, and never keeps phone numbers or emails', async () => {
      h.llm.reset(); // the default fake answers {} to the wording request
      await shop.incoming('Gift wrapping available? Email me at secret.person@example.com', { from: '919800000013', name: 'Gift' });
      const id = (await convOf('Gift')).id;
      await shop.c.post(shop.w(`/inbox/${id}/reply`), { text: 'Yes, gift wrapping costs 50 rupees. Call us on +91 98765 43210 to add it.' });
      await h.idle();
      const l = (await lessons()).find((x) => /gift wrap/i.test(x.text));
      assert.ok(l, 'a rule exists');
      assert.doesNotMatch(l.text, /secret\.person@example\.com|98765/);
      assert.equal(l.status, 'suggested');
    });

    it('skips corrections the AI says are not worth a rule', async () => {
      await shop.incoming('Will you restock the lavender candle soon?', { from: '919800000014', name: 'Lav' });
      const id = (await convOf('Lav')).id;
      h.llm.reset();
      h.llm.script({ text: JSON.stringify({ lesson: 'Say thanks.', worthwhile: false }) });
      const before = (await lessons()).length;
      await shop.c.post(shop.w(`/inbox/${id}/reply`), { text: 'Hi Lav, the lavender restock is planned for next month, I will message you.' });
      await h.idle();
      assert.equal((await lessons()).length, before);
    });

    it('does not learn from a person simply answering a chat the AI was already handling', async () => {
      await shop.incoming('What are your opening hours?', { from: '919800000015', name: 'Hours' });
      const id = (await convOf('Hours')).id;
      const before = h.svc.db.get<any>('SELECT COUNT(*) AS c FROM corrections')!.c;
      await shop.c.post(shop.w(`/inbox/${id}/reply`), { text: 'We are open from ten to seven, Monday to Saturday.' });
      await h.idle();
      assert.equal(h.svc.db.get<any>('SELECT COUNT(*) AS c FROM corrections')!.c, before);
    });
  });

  describe('learning from a hand-over', () => {
    it('when the AI hands a chat over and a person answers, that answer becomes a suggested rule', async () => {
      await shop.incoming('Do you do custom engraving on candle jars?', { from: '919800000020', name: 'Engrave' });
      const c = await convOf('Engrave');
      assert.equal(c.handler, 'human', 'the AI did not know, so it handed over');
      assert.ok(h.svc.db.get<any>('SELECT escalated_at FROM conversations WHERE id = ?', c.id)!.escalated_at);
      h.llm.reset();
      await shop.c.post(shop.w(`/inbox/${c.id}/reply`), { text: 'Yes, we do custom engraving on jars for 150 rupees per jar. It adds 2 days.' });
      await h.idle();
      const cor = h.svc.db.get<any>(`SELECT * FROM corrections WHERE conversation_id = ?`, c.id)!;
      assert.equal(cor.source, 'takeover');
      assert.match(cor.customer_text, /engraving/);
      const l = (await lessons()).find((x) => /engraving/i.test(x.text));
      assert.ok(l);
      assert.equal(l.status, 'suggested');
      assert.equal(h.svc.db.get<any>('SELECT escalated_at FROM conversations WHERE id = ?', c.id)!.escalated_at, null);
    });
  });

  describe('Teach', () => {
    it('"That was not right" turns the correct answer into a rule that is on straight away', async () => {
      await shop.incoming('Is shipping free?', { from: '919800000030', name: 'Ship' });
      const t = (await shop.c.get(shop.w(`/inbox/${(await convOf('Ship')).id}`))).body;
      const ai = t.messages.find((m: any) => m.direction === 'out' && m.sender === 'agent');
      assert.ok(ai, 'the AI answered');
      h.llm.reset();
      h.llm.script({ text: JSON.stringify({ lesson: 'Shipping is free above 999 rupees; below that it costs 60 rupees.', worthwhile: true }) });
      const r = await shop.c.post(shop.w(`/inbox/${t.conversation.id}/messages/${ai.id}/teach`), { better: 'Free above 999 rupees. Below that shipping is 60 rupees.' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.lesson.status, 'active');
      assert.match(r.body.lesson.text, /999/);
      assert.equal(r.body.lesson.example.before, ai.text);
    });

    it('only an AI message can be taught from, and the better answer is required', async () => {
      const t = (await shop.c.get(shop.w(`/inbox/${(await convOf('Ship')).id}`))).body;
      const customerMsg = t.messages.find((m: any) => m.direction === 'in');
      assert.equal((await shop.c.post(shop.w(`/inbox/${t.conversation.id}/messages/${customerMsg.id}/teach`), { better: 'Something useful' })).status, 400);
      const ai = t.messages.find((m: any) => m.direction === 'out' && m.sender === 'agent');
      assert.equal((await shop.c.post(shop.w(`/inbox/${t.conversation.id}/messages/${ai.id}/teach`), { better: '' })).status, 400);
      assert.equal((await shop.c.post(shop.w(`/inbox/${t.conversation.id}/messages/msg_nope/teach`), { better: 'Something useful' })).status, 404);
    });
  });

  describe('knowledge gaps', () => {
    it('collects the questions the AI could not answer, groups repeats, and ignores greetings', async () => {
      const before = (await gaps()).length;
      await shop.incoming('hi', { from: '919800000040', name: 'Greeter' });
      await shop.incoming('Do you sell wax melts and room sprays?', { from: '919800000041', name: 'G1' });
      await shop.incoming('Do you sell room sprays and wax melts?', { from: '919800000042', name: 'G2' });
      await shop.incoming('Do you accept UPI payments or credit cards?', { from: '919800000043', name: 'G3' });
      const open = await gaps();
      assert.equal(open.length - before, 2, JSON.stringify(open.map((g) => g.question)));
      const melts = open.find((g) => /wax melts/i.test(g.question));
      assert.equal(melts.count, 2);
      assert.equal(open[0].count >= open[open.length - 1].count, true, 'most asked first');
      assert.ok(!open.some((g) => /^hi$/i.test(g.question)));
    });

    it('does not count an upset customer asking for a person: that is a service problem, not missing knowledge', async () => {
      const before = (await gaps()).length;
      await shop.incoming('This is unacceptable, I want a refund right now!', { from: '919800000046', name: 'Angry' });
      assert.equal((await gaps()).length, before);
    });

    it('does not count a question the knowledge base answers', async () => {
      const before = (await gaps()).length;
      await shop.incoming('What are your opening hours today?', { from: '919800000044', name: 'G4' });
      assert.equal((await gaps()).length, before);
    });

    it('answering one adds it to "Answers from the team", so the next customer gets the answer', async () => {
      const g = (await gaps()).find((x) => /UPI payments/i.test(x.question));
      const r = await shop.c.post(shop.w(`/learning/gaps/${g.id}/answer`), { answer: 'Yes, UPI payments are accepted for orders under 5000 rupees.' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok((await gaps('answered')).some((x) => x.id === g.id));
      assert.ok(!(await gaps()).some((x) => x.id === g.id));
      const docs = (await shop.c.get(shop.w('/knowledge'))).body.docs as any[];
      assert.equal(docs.filter((d) => d.name === 'Answers from the team').length, 1);
      const hits = (await shop.c.get(shop.w('/knowledge/search?q=UPI payments'))).body.hits as any[];
      assert.ok(hits.some((x) => /5000 rupees/.test(x.text)));
      const g2 = (await gaps()).find((x) => /wax melts/i.test(x.question));
      await shop.c.post(shop.w(`/learning/gaps/${g2.id}/answer`), { answer: 'Yes, wax melts are 199 rupees and room sprays are 299 rupees.' });
      assert.equal(((await shop.c.get(shop.w('/knowledge'))).body.docs as any[]).filter((d) => d.name === 'Answers from the team').length, 1, 'one document, not one per answer');
      const hits2 = (await shop.c.get(shop.w('/knowledge/search?q=wax melts price'))).body.hits as any[];
      assert.ok(hits2.some((x) => /299 rupees/.test(x.text)));
      assert.equal((await shop.c.post(shop.w(`/learning/gaps/${g.id}/answer`), { answer: 'ok' })).status, 400);
    });

    it('a question can be dismissed, and a weekly summary reaches the bell once', async () => {
      await shop.incoming('Physical store location Mumbai?', { from: '919800000045', name: 'G5' });
      const g = (await gaps()).find((x) => /physical store/i.test(x.question));
      assert.ok(g);
      h.svc.db.run('UPDATE workspaces SET gaps_digest_at = NULL WHERE id = ?', shop.wid);
      assert.equal(h.svc.learning.weeklyDigest(new Date()), 1);
      assert.equal(h.svc.learning.weeklyDigest(new Date()), 0, 'not twice in a week');
      const bell = (await shop.c.get(shop.w('/notifications'))).body.notifications as any[];
      const n = bell.find((x) => x.kind === 'gaps');
      assert.ok(n);
      assert.match(n.title, /could not answer/);
      assert.match(n.body, /physical store/i);
      assert.equal(n.link, '/knowledge?tab=gaps');
      assert.equal((await shop.c.post(shop.w(`/learning/gaps/${g.id}/dismiss`), {})).status, 200);
      assert.ok(!(await gaps()).some((x) => x.id === g.id));
      assert.equal((await shop.c.get(shop.w('/learning/summary'))).status, 200);
    });

    it('a practice or test run never adds a gap', async () => {
      const before = (await gaps()).length;
      const agent = shop.agentId;
      await shop.c.post(shop.w(`/agents/${agent}/tasks`), { instructions: 'Reply to: Do you offer bulk discounts for weddings?', dryRun: true }).catch(() => null);
      await h.idle();
      assert.equal((await gaps()).length, before);
    });
  });

  describe('privacy between workspaces', () => {
    it('another workspace sees none of the lessons, gaps or drafts', async () => {
      const other = await h.workspace({ email: 'rival@example.com' });
      assert.equal(((await other.client.get(other.w('/learning/lessons'))).body.lessons as any[]).length, 0);
      assert.equal(((await other.client.get(other.w('/learning/gaps'))).body.gaps as any[]).length, 0);
      const l = (await lessons())[0];
      assert.equal((await other.client.patch(other.w(`/learning/lessons/${l.id}`), { status: 'off' })).status, 404);
      const g = (await gaps('answered'))[0];
      assert.equal((await other.client.post(other.w(`/learning/gaps/${g.id}/dismiss`), {})).status, 404);
      const convId = (await shop.conversations())[0].id;
      assert.equal((await other.client.post(other.w(`/inbox/${convId}/draft`), {})).status, 404);
    });
  });
});
