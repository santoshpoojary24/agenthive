import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { call } from '../fakes/llm.ts';
import { whatsappShop } from '../helpers/scenarios.ts';
import type { LlmRequest } from '../../server/services/llm/types.ts';

const TZ = 'Asia/Kolkata';
const HOUR = 3_600_000;
const FACTS = 'Salon Glow opening hours: 9am to 5pm every day. A haircut costs 400 rupees.';
const reply = (text: string, escalate = false) => ({ text: JSON.stringify({ reply: text, escalate, reason: escalate ? 'Not sure' : '' }) });
const toolResults = (req: LlmRequest, name: string): any[] => req.messages.flatMap((m) => m.toolResults ?? []).filter((r) => r.name === name).map((r) => r.result);
/** The calendar date in the business's time zone, `d` days from today. */
const ymdIn = (d: number) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(Date.now() + d * 24 * HOUR));
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const dayKey = (ymd: string) => DAY_KEYS[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
const allDays = (hours: { open: string; close: string } | null) => Object.fromEntries(DAY_KEYS.map((k) => [k, hours]));

describe('Booking', () => {
  let h: Harness;
  let shop: Awaited<ReturnType<typeof whatsappShop>>;
  const D2 = ymdIn(2);
  const D3 = ymdIn(3);
  const at = (ymd: string, hhmm: string) => `${ymd}T${hhmm}:00+05:30`;
  const settings = (patch: object) => shop.c.put(shop.w('/settings/features'), patch);
  const slots = async (date: string, service = 'Haircut') => (await shop.c.get(shop.w(`/bookings/slots?date=${date}&service=${service}`))).body;
  const times = async (date: string, service = 'Haircut') => (await slots(date, service)).slots.map((s: any) => String(s.start).slice(11, 16));
  const book = (body: object) => shop.c.post(shop.w('/bookings'), body);
  const list = async (range = 'upcoming') => (await shop.c.get(shop.w(`/bookings?range=${range}`))).body;
  const bookings = () => h.svc.db.all<any>('SELECT * FROM bookings WHERE workspace_id = ? ORDER BY created_at', shop.wid);
  const notes = () => h.svc.db.all<any>(`SELECT * FROM notifications WHERE workspace_id = ? AND kind = 'booking' ORDER BY created_at`, shop.wid);

  before(async () => {
    h = await createHarness();
    shop = await whatsappShop(h, { autoReply: true, knowledge: FACTS });
  });
  after(async () => h.close());

  it('refuses to book until the owner switches booking on', async () => {
    const r = await book({ name: 'Priya Shah', startAt: at(D2, '10:00') });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /switched off/i);
  });

  it('offers only free times inside opening hours, for the length of the service', async () => {
    const s = await settings({
      booking: {
        enabled: true,
        hours: allDays({ open: '09:00', close: '17:00' }),
        slotMinutes: 30,
        bufferMinutes: 0,
        services: [
          { name: 'Haircut', minutes: 30 },
          { name: 'Colour', minutes: 90 },
        ],
        reminderHours: 24,
      },
    });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const cut = await times(D2);
    assert.equal(cut.length, 16);
    assert.equal(cut[0], '09:00');
    assert.equal(cut.at(-1), '16:30');
    const colour = await times(D2, 'Colour');
    assert.equal(colour.length, 14, 'a 90-minute service cannot start in the last hour');
    assert.equal(colour.at(-1), '15:30');
    assert.equal((await slots(D2)).slots[0].start, at(D2, '09:00'), 'times carry the business’s own offset');
  });

  it('never offers a time that is already past or about to start', async () => {
    const today = ymdIn(0);
    const out = (await slots(today)).slots as any[];
    for (const s of out) assert.ok(new Date(s.start).getTime() >= Date.now() + 29 * 60_000, `${s.start} is too soon`);
  });

  it('shows no times on a closed day', async () => {
    await settings({ booking: { hours: { ...allDays({ open: '09:00', close: '17:00' }), [dayKey(D3)]: null } } });
    assert.equal((await slots(D3)).slots.length, 0);
    await settings({ booking: { hours: allDays({ open: '09:00', close: '17:00' }) } });
    assert.equal((await slots(D3)).slots.length, 16);
  });

  it('lets the team book, links the booking to the customer and lists it', async () => {
    const r = await book({ name: 'Priya Shah', phone: '+91 98111 22233', service: 'Haircut', startAt: at(D2, '10:00') });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.booking.status, 'booked');
    assert.match(r.body.booking.when, /10:00 am/);
    assert.ok(r.body.booking.personId, 'joined to a customer profile by phone number');
    const l = await list();
    assert.equal(l.bookings.length, 1);
    assert.equal(l.bookings[0].customerName, 'Priya Shah');
    assert.equal(l.summary.upcoming, 1);
    assert.equal(l.enabled, true);
    assert.equal(notes().length, 0, 'the team booked it themselves, so no alert');
  });

  it('never double-books, and never books outside the grid, the opening hours or the past', async () => {
    assert.equal((await book({ name: 'B', service: 'Haircut', startAt: at(D2, '10:00') })).status, 409);
    const overlap = await book({ name: 'B', service: 'Colour', startAt: at(D2, '09:30') });
    assert.equal(overlap.status, 409, 'a 90-minute colour from 09:30 would run into the 10:00 haircut');
    assert.equal((await book({ name: 'B', service: 'Haircut', startAt: at(D2, '10:15') })).status, 409, 'not on a slot');
    assert.equal((await book({ name: 'B', service: 'Haircut', startAt: at(D2, '18:00') })).status, 409, 'after closing');
    assert.equal((await book({ name: 'B', service: 'Haircut', startAt: at(ymdIn(-1), '10:00') })).status, 400, 'in the past');
    const unknown = await book({ name: 'B', service: 'Massage', startAt: at(D2, '12:00') });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.message, /Haircut, Colour/);
    const noService = await book({ name: 'B', startAt: at(D2, '12:00') });
    assert.equal(noService.status, 400, 'two services: the customer has to pick');
    assert.equal((await book({ name: '', service: 'Haircut', startAt: at(D2, '12:00') })).status, 400);
    assert.equal((await book({ name: 'B', service: 'Haircut', startAt: 'not a date' })).status, 400);
    assert.equal(bookings().length, 1, 'nothing slipped through');
  });

  it('reads a time without an offset as the business’s own time', async () => {
    const r = await book({ name: 'Anita', service: 'Haircut', startAt: `${D2}T11:00` });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(new Date(r.body.booking.startAt).getTime(), new Date(at(D2, '11:00')).getTime());
  });

  it('keeps a gap between appointments when asked to', async () => {
    await settings({ booking: { bufferMinutes: 15 } });
    const t = await times(D2);
    assert.deepEqual(
      ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00'].map((x) => t.includes(x)),
      [true, false, false, false, false, false, true],
      '15 minutes either side of 10:00 and 11:00',
    );
    await settings({ booking: { bufferMinutes: 0 } });
    assert.equal((await times(D2)).length, 14);
  });

  it('frees the time when a booking is cancelled, and will not cancel twice', async () => {
    const id = (await list()).bookings.find((b: any) => b.customerName === 'Priya Shah').id;
    const c = await shop.c.post(shop.w(`/bookings/${id}/cancel`), {});
    assert.equal(c.status, 200);
    assert.equal(c.body.booking.status, 'cancelled');
    assert.ok((await times(D2)).includes('10:00'));
    assert.equal((await shop.c.post(shop.w(`/bookings/${id}/cancel`), {})).status, 400);
    const past = await list('past');
    assert.ok(past.bookings.some((b: any) => b.id === id && b.status === 'cancelled'));
    assert.equal((await shop.c.patch(shop.w(`/bookings/${id}`), { status: 'completed' })).status, 400, 'a cancelled booking stays cancelled');
  });

  it('moves a booking to another free time, and marks it done or a no-show', async () => {
    const id = (await list()).bookings.find((b: any) => b.customerName === 'Anita').id;
    assert.equal((await shop.c.patch(shop.w(`/bookings/${id}`), { startAt: at(D2, '14:00') })).status, 200);
    const t = await times(D2);
    assert.ok(t.includes('11:00') && !t.includes('14:00'));
    assert.equal((await shop.c.patch(shop.w(`/bookings/${id}`), { startAt: at(D2, '19:00') })).status, 409);
    const n = await shop.c.patch(shop.w(`/bookings/${id}`), { status: 'no_show' });
    assert.equal(n.body.booking.status, 'no_show');
    assert.equal((await shop.c.patch(shop.w(`/bookings/${id}`), { startAt: at(D2, '15:00') })).status, 400, 'only booked appointments can move');
    assert.equal((await list()).bookings.some((b: any) => b.id === id), false, 'no longer upcoming');
  });

  it('shows a customer’s bookings on their profile', async () => {
    const people = (await shop.c.get(shop.w('/people'))).body.people as any[];
    const p = people.find((x) => x.phone === '919811122233');
    assert.ok(p, 'the booking created the customer');
    const d = (await shop.c.get(shop.w(`/people/${p.id}`))).body;
    assert.equal(d.bookings.length, 1);
    assert.equal(d.bookings[0].service, 'Haircut');
  });

  describe('an AI employee in a customer chat', () => {
    const conv = async () => (await shop.conversations()).find((c) => c.contactName === 'Ravi');

    it('checks the diary, books, and tells the customer', async () => {
      h.llm.reset();
      h.llm.script(
        { toolCalls: [call('check_availability', { date: D3, service: 'Haircut' })] },
        (req) => {
          const free = toolResults(req, 'check_availability')[0];
          const slot = free.slots.find((s: any) => String(s.start).includes('T11:00'));
          return { toolCalls: [call('book_appointment', { start: slot.start, customer_name: 'Ravi', service: 'Haircut' })] };
        },
        reply('You are booked for a haircut tomorrow at 11:00 am. See you then!'),
      );
      const sends = shop.sends().length;
      await shop.incoming('Hi, can I get a haircut on that day around 11?', { from: '919811122233', name: 'Ravi' });
      const mine = bookings().filter((b) => b.booked_by === 'ai');
      assert.equal(mine.length, 1, JSON.stringify(h.llm.calls.map((c) => c.messages.at(-1)?.toolResults ?? c.messages.at(-1)?.text)));
      assert.equal(mine[0].start_at, new Date(at(D3, '11:00')).toISOString());
      assert.equal(mine[0].agent_id, shop.agentId);
      assert.ok(mine[0].conversation_id, 'remembers which chat it came from');
      assert.equal(mine[0].status, 'booked');
      assert.equal(shop.sends().length, sends + 1);
      assert.match(JSON.stringify(shop.sends().at(-1)!.body), /11:00 am/);
      // the first model call already saw the tools and the opening hours
      const first = h.llm.calls[0];
      for (const t of ['check_availability', 'book_appointment', 'my_bookings', 'cancel_booking', 'reschedule_booking']) assert.ok(first.tools?.some((x) => x.name === t), t);
      assert.match(first.system, /Appointments:/);
      assert.match(first.system, /Haircut \(30 min\)/);
      // the team is told
      assert.ok(notes().some((n) => /New booking: Ravi/.test(n.title)));
      // and it is on the customer's profile (the same person who was booked by phone earlier)
      assert.equal(mine[0].person_id, bookings()[0].person_id);
    });

    it('cannot book a time that is taken, and says so', async () => {
      h.llm.reset();
      h.llm.script({ toolCalls: [call('book_appointment', { start: at(D3, '11:00'), customer_name: 'Ravi', service: 'Haircut' })] }, reply('Sorry, that time was just taken. Shall I find another?'));
      const before = bookings().length;
      await shop.incoming('Actually book me again at 11 please', { from: '919811122233', name: 'Ravi' });
      assert.equal(bookings().length, before);
      const result = toolResults(h.llm.calls[1], 'book_appointment')[0];
      assert.match(result.error, /not available/i);
    });

    it('can only see, move or cancel this customer’s own bookings', async () => {
      const other = await book({ name: 'Other Person', phone: '919800000099', service: 'Haircut', startAt: at(D3, '14:00') });
      assert.equal(other.status, 201);
      const otherId = other.body.booking.id;
      const mineId = bookings().find((b) => b.booked_by === 'ai').id;
      h.llm.reset();
      h.llm.script(
        { toolCalls: [call('my_bookings', {})] },
        { toolCalls: [call('cancel_booking', { booking_id: otherId })] },
        { toolCalls: [call('reschedule_booking', { booking_id: otherId, new_start: at(D3, '15:00') })] },
        reply('I can only change your own booking.'),
      );
      await shop.incoming('Please cancel the 2pm booking', { from: '919811122233', name: 'Ravi' });
      const listed = toolResults(h.llm.calls[1], 'my_bookings')[0].bookings as any[];
      assert.deepEqual(listed.map((b) => b.id), [mineId], 'only Ravi’s booking is visible');
      assert.match(toolResults(h.llm.calls[2], 'cancel_booking')[0].error, /not found/i);
      assert.match(toolResults(h.llm.calls[3], 'reschedule_booking')[0].error, /not found/i);
      assert.equal(h.svc.db.get<any>('SELECT status, start_at FROM bookings WHERE id = ?', otherId)!.status, 'booked');
      assert.equal(h.svc.db.get<any>('SELECT start_at FROM bookings WHERE id = ?', otherId)!.start_at, new Date(at(D3, '14:00')).toISOString());
    });

    it('moves and cancels the customer’s own booking when asked', async () => {
      const mineId = bookings().find((b) => b.booked_by === 'ai').id;
      h.llm.reset();
      h.llm.script({ toolCalls: [call('reschedule_booking', { booking_id: mineId, new_start: at(D3, '12:00') })] }, reply('Moved to 12:00.'));
      await shop.incoming('Can we move it to 12?', { from: '919811122233', name: 'Ravi' });
      assert.equal(h.svc.db.get<any>('SELECT start_at FROM bookings WHERE id = ?', mineId)!.start_at, new Date(at(D3, '12:00')).toISOString());
      h.llm.reset();
      h.llm.script({ toolCalls: [call('cancel_booking', { booking_id: mineId })] }, reply('Cancelled. Hope to see you another time.'));
      await shop.incoming('Never mind, cancel it', { from: '919811122233', name: 'Ravi' });
      assert.equal(h.svc.db.get<any>('SELECT status FROM bookings WHERE id = ?', mineId)!.status, 'cancelled');
      assert.ok(notes().some((n) => /Booking cancelled: Ravi/.test(n.title)));
      assert.ok(await conv());
    });

    it('does not hold more than three upcoming bookings for one customer', async () => {
      const agent = h.svc.agents.row(shop.wid, shop.agentId);
      const person = h.svc.people.forPhone(shop.wid, '919800000077', 'Greedy');
      const actor = { type: 'agent' as const, id: agent.id, name: agent.name };
      for (const hh of ['09:00', '09:30', '10:00']) await h.svc.booking.book(shop.wid, { name: 'Greedy', service: 'Haircut', startAt: at(D3, hh), personId: person, bookedBy: 'ai', agentId: agent.id }, actor);
      await assert.rejects(() => h.svc.booking.book(shop.wid, { name: 'Greedy', service: 'Haircut', startAt: at(D3, '10:30'), personId: person, bookedBy: 'ai', agentId: agent.id }, actor), /already has 3 upcoming/);
      // the team is not limited
      assert.equal((await book({ name: 'Greedy', phone: '919800000077', service: 'Haircut', startAt: at(D3, '10:30') })).status, 201);
    });

    it('only simulates in test mode', async () => {
      const agent = h.svc.agents.row(shop.wid, shop.agentId);
      const tools = h.svc.booking.tools(agent, { context_json: JSON.stringify({ conversationId: (await conv()).id, dryRun: true }) } as any);
      const before = bookings().length;
      const out: any = await tools.find((t) => t.decl.name === 'book_appointment')!.run({ start: at(D3, '16:00'), customer_name: 'Test', service: 'Haircut' });
      assert.equal(out.simulated, true);
      assert.equal(bookings().length, before);
    });

    it('offers no booking tools to chats outside a customer conversation, and none when booking is off', async () => {
      const agent = h.svc.agents.row(shop.wid, shop.agentId);
      const bare = h.svc.booking.tools(agent, { context_json: '{}' } as any).map((t) => t.decl.name);
      assert.deepEqual(bare.sort(), ['book_appointment', 'check_availability']);
      await settings({ booking: { enabled: false } });
      assert.equal(h.svc.booking.tools(agent, { context_json: '{}' } as any).length, 0);
      assert.equal(h.svc.booking.promptText(agent, { context_json: '{"conversationId":"x"}' } as any), '');
      await settings({ booking: { enabled: true } });
    });
  });

  describe('Google Calendar', () => {
    const events: any[] = [];
    const created: any[] = [];
    const removed: string[] = [];
    let connId = '';
    let originalRun: any;

    before(() => {
      connId = 'con_calendar_test';
      h.svc.db.run(
        `INSERT INTO connections (id, workspace_id, provider, label, external_account_id, external_account_name, auth_type, credentials_enc, status, meta_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        connId, shop.wid, 'calendar', 'Calendar', 'cal-1', 'owner@salon.test', 'oauth2', 'x', 'connected', '{}', new Date().toISOString(), new Date().toISOString(),
      );
      originalRun = h.svc.connections.runAction.bind(h.svc.connections);
      (h.svc.connections as any).runAction = async (id: string, key: string, params: any) => {
        if (id !== connId) return originalRun(id, key, params);
        if (key === 'list_events') return { events };
        if (key === 'create_event') {
          created.push(params);
          return { created: true, id: `evt_${created.length}` };
        }
        if (key === 'cancel_event') {
          removed.push(params.event_id);
          return { cancelled: true };
        }
        throw new Error(`unexpected ${key}`);
      };
    });
    after(() => {
      (h.svc.connections as any).runAction = originalRun;
    });

    it('only accepts one of the workspace’s own calendars', async () => {
      assert.equal((await settings({ booking: { calendarConnectionId: shop.connectionId } })).status, 400, 'a WhatsApp connection is not a calendar');
      assert.equal((await settings({ booking: { calendarConnectionId: 'con_nope' } })).status, 400);
      assert.equal((await settings({ booking: { calendarConnectionId: connId } })).status, 200);
    });

    it('treats busy calendar time as taken, but ignores all-day entries', async () => {
      events.push({ id: 'e1', summary: 'Dentist', start: at(D3, '13:00'), end: at(D3, '14:00') });
      events.push({ id: 'e2', summary: 'Holiday', start: D3, end: ymdIn(4) });
      const t = await times(D3);
      assert.ok(!t.includes('13:00') && !t.includes('13:30'), '13:00–14:00 is busy');
      assert.ok(t.includes('14:30') || t.includes('15:00'), 'the all-day entry blocks nothing');
      assert.ok(t.includes('12:30'));
    });

    it('adds the booking to the calendar and removes it when cancelled, without inviting anyone', async () => {
      const r = await book({ name: 'Calendar Guy', email: 'guy@example.com', service: 'Haircut', startAt: at(D3, '16:00') });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(created.length, 1);
      assert.match(created[0].summary, /Haircut — Calendar Guy/);
      assert.equal(created[0].attendees, undefined, 'we never invite an address typed into a chat');
      assert.equal(h.svc.db.get<any>('SELECT calendar_event_id FROM bookings WHERE id = ?', r.body.booking.id)!.calendar_event_id, 'evt_1');
      const moved = await shop.c.patch(shop.w(`/bookings/${r.body.booking.id}`), { startAt: at(D3, '16:30') });
      assert.equal(moved.status, 200);
      assert.deepEqual(removed, ['evt_1']);
      assert.equal(created.length, 2);
      await shop.c.post(shop.w(`/bookings/${r.body.booking.id}/cancel`), {});
      assert.deepEqual(removed, ['evt_1', 'evt_2']);
    });

    it('keeps booking when the calendar cannot be reached', async () => {
      (h.svc.connections as any).runAction = async () => {
        throw new Error('calendar down');
      };
      const r = await slots(D3);
      assert.ok(r.slots.length > 0);
      assert.match(r.calendarError, /Could not read Google Calendar/);
      const ok = await book({ name: 'Offline Olga', service: 'Haircut', startAt: at(D3, '12:30') });
      assert.equal(ok.status, 201);
    });

    it('can be switched off again', async () => {
      assert.equal((await settings({ booking: { calendarConnectionId: null } })).status, 200);
      assert.equal(h.svc.wsSettings.section(shop.wid, 'booking').calendarConnectionId, null);
    });
  });

  describe('Reminders', () => {
    // open all day so that there is always a free time to pick, and never "night" for the reminder job
    let fakeNow: Date;
    const firstFree = async (from: Date) => {
      const r = await h.svc.booking.slots(shop.wid, { service: 'Haircut', days: 4 });
      const s = r.slots.find((x) => new Date(x.start).getTime() >= from.getTime());
      assert.ok(s, 'a free time exists');
      return s.start;
    };
    const customer = async (from: string, name: string) => {
      h.llm.reset();
      h.llm.script(reply('Hello! How can I help?'));
      await shop.incoming('Hi there', { from, name });
    };
    const remind = () => h.svc.booking.remind(fakeNow);
    const row = (id: string) => h.svc.db.get<any>('SELECT * FROM bookings WHERE id = ?', id)!;

    before(async () => {
      await settings({
        booking: { hours: allDays({ open: '00:00', close: '23:59' }), slotMinutes: 30, reminderHours: 24, calendarConnectionId: null },
        calls: { quietStart: '00:00', quietEnd: '00:00' },
      });
      fakeNow = new Date(Date.now() + 2 * HOUR);
    });

    it('reminds a customer in their chat once, a day or less before', async () => {
      await customer('919700000201', 'Remi');
      const start = await firstFree(new Date(fakeNow.getTime() + 6 * HOUR));
      const b = await h.svc.booking.book(shop.wid, { name: 'Remi', phone: '919700000201', service: 'Haircut', startAt: start, bookedBy: 'team' }, { type: 'system' });
      const sends = shop.sends().length;
      const r = await remind();
      assert.equal(r.sent, 1, JSON.stringify(r));
      assert.equal(shop.sends().length, sends + 1);
      const body = JSON.stringify(shop.sends().at(-1)!.body);
      assert.match(body, /reminder/i);
      assert.match(body, /Haircut/);
      assert.equal(row(b.id).reminder_result, 'sent');
      assert.equal((await remind()).sent, 0, 'only once');
      assert.equal(shop.sends().length, sends + 1);
    });

    it('does not remind about appointments further away than the reminder window', async () => {
      await customer('919700000202', 'Faraway');
      const start = await firstFree(new Date(fakeNow.getTime() + 30 * HOUR));
      const b = await h.svc.booking.book(shop.wid, { name: 'Faraway', phone: '919700000202', service: 'Haircut', startAt: start, bookedBy: 'team' }, { type: 'system' });
      const sends = shop.sends().length;
      await remind();
      assert.equal(shop.sends().length, sends);
      assert.equal(row(b.id).reminder_sent_at, null);
    });

    it('tells the team instead when there is no chat to send it in', async () => {
      const start = await firstFree(new Date(fakeNow.getTime() + 8 * HOUR));
      const b = await h.svc.booking.book(shop.wid, { name: 'Walk In', phone: '919700000203', service: 'Haircut', startAt: start, bookedBy: 'team' }, { type: 'system' });
      const sends = shop.sends().length;
      const r = await remind();
      assert.ok(r.flagged >= 1);
      assert.equal(shop.sends().length, sends);
      assert.equal(row(b.id).reminder_result, 'no_chat');
      assert.ok(notes().some((n) => /Reminder not sent to Walk In/.test(n.title)));
    });

    it('is honest about the 24-hour messaging window', async () => {
      await customer('919700000204', 'Window');
      h.svc.db.run(
        `UPDATE conversations SET last_inbound_at = ? WHERE contact_id IN (SELECT id FROM contacts WHERE external_id = '919700000204')`,
        new Date(fakeNow.getTime() - 30 * HOUR).toISOString(),
      );
      const soon = await firstFree(new Date(fakeNow.getTime() + 2 * HOUR));
      const later = await firstFree(new Date(fakeNow.getTime() + 9 * HOUR));
      const a = await h.svc.booking.book(shop.wid, { name: 'Window', phone: '919700000204', service: 'Haircut', startAt: soon, bookedBy: 'team' }, { type: 'system' });
      const b = await h.svc.booking.book(shop.wid, { name: 'Window', phone: '919700000204', service: 'Haircut', startAt: later, bookedBy: 'team' }, { type: 'system' });
      const sends = shop.sends().length;
      await remind();
      assert.equal(shop.sends().length, sends, 'WhatsApp would refuse it, so we do not try');
      assert.equal(row(a.id).reminder_result, 'window', 'start is close: the team is told to reach out');
      assert.equal(row(b.id).reminder_sent_at, null, 'still hoping the customer writes again before then');
      assert.ok(notes().some((n) => /Reminder not sent to Window/.test(n.title) && /24 hours/.test(n.body)));
    });

    it('never reminds someone who asked to stop', async () => {
      await customer('919700000205', 'Stopper');
      const pid = h.svc.people.forPhone(shop.wid, '919700000205');
      h.svc.people.optOut(shop.wid, pid);
      const start = await firstFree(new Date(fakeNow.getTime() + 10 * HOUR));
      const b = await h.svc.booking.book(shop.wid, { name: 'Stopper', phone: '919700000205', service: 'Haircut', startAt: start, bookedBy: 'team' }, { type: 'system' });
      const sends = shop.sends().length;
      await remind();
      assert.equal(shop.sends().length, sends);
      assert.equal(row(b.id).reminder_result, 'opted_out');
    });

    it('stays quiet at night, and when reminders are switched off', async () => {
      await customer('919700000206', 'Night');
      const start = await firstFree(new Date(fakeNow.getTime() + 11 * HOUR));
      const b = await h.svc.booking.book(shop.wid, { name: 'Night', phone: '919700000206', service: 'Haircut', startAt: start, bookedBy: 'team' }, { type: 'system' });
      await settings({ calls: { quietStart: '00:00', quietEnd: '23:59' } });
      assert.deepEqual(await remind(), { sent: 0, flagged: 0 });
      await settings({ calls: { quietStart: '00:00', quietEnd: '00:00' }, booking: { reminderHours: 0 } });
      assert.deepEqual(await remind(), { sent: 0, flagged: 0 });
      assert.equal(row(b.id).reminder_sent_at, null);
      await settings({ booking: { reminderHours: 24 } });
      assert.equal((await remind()).sent, 1);
    });

    it('sends a fresh reminder after a booking is moved', async () => {
      const sent = h.svc.db.get<any>(`SELECT id FROM bookings WHERE customer_name = 'Remi'`)!;
      const start = await firstFree(new Date(fakeNow.getTime() + 12 * HOUR));
      assert.equal((await shop.c.patch(shop.w(`/bookings/${sent.id}`), { startAt: start })).status, 200);
      assert.equal(row(sent.id).reminder_sent_at, null);
      const sends = shop.sends().length;
      assert.equal((await remind()).sent, 1);
      assert.equal(shop.sends().length, sends + 1);
    });
  });

  it('keeps one customer’s diary out of another workspace', async () => {
    const other = await h.workspace({ email: 'someone.else@example.com' });
    assert.equal((await other.client.get(other.w('/bookings'))).body.bookings.length, 0);
    const mine = bookings()[0].id;
    assert.equal((await other.client.post(other.w(`/bookings/${mine}/cancel`), {})).status, 404);
    assert.equal((await other.client.patch(other.w(`/bookings/${mine}`), { status: 'completed' })).status, 404);
  });

  it('lets viewers look but not change anything', async () => {
    const viewer = await h.signup('booking-viewer@example.com', 'Vera');
    const inv = await shop.c.post(shop.w('/invites'), { email: 'booking-viewer@example.com', role: 'viewer' });
    assert.equal((await viewer.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`)).status, 200);
    assert.equal((await viewer.client.get(shop.w('/bookings'))).status, 200);
    assert.equal((await viewer.client.post(shop.w('/bookings'), { name: 'X', service: 'Haircut', startAt: at(D3, '09:00') })).status, 403);
    assert.equal((await viewer.client.post(shop.w('/bookings/x/cancel'), {})).status, 403);
  });
});
