import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';
import { MAX_WEBSITE_BOOKINGS_PER_DAY } from '../../server/services/booking-share.ts';

const TZ = 'Asia/Kolkata';
const HOUR = 3_600_000;
const ymdIn = (d: number) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(Date.now() + d * 24 * HOUR));
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const allDays = Object.fromEntries(DAYS.map((k) => [k, { open: '09:00', close: '17:00' }]));

describe('Booking on your own website: page, embed and feed', () => {
  let h: Harness;
  let c: Client;
  let wid: string;
  let w: (p: string) => string;
  let webRoot: string;
  let page: string;
  let feed: string;
  const D2 = ymdIn(2);
  const pub = (p: string, init?: { method?: string; body?: unknown }) => new Client2(h).call(p, init);

  // a tiny client for the public (signed-out) endpoints
  class Client2 {
    constructor(private readonly h: Harness) {}
    async call(p: string, init: { method?: string; body?: unknown } = {}) {
      const res = await this.h.client().raw(init.method ?? 'GET', `/api/public${p}`, init.body);
      const text = await res.text();
      let body: any = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        /* not json */
      }
      return { status: res.status, body, headers: res.headers };
    }
  }

  before(async () => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-web-'));
    fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>x</title><div id=root></div>');
    h = await createHarness({ webRoot });
    ({ client: c, w, wid } = await h.workspace({ name: 'Glow Salon', email: 'owner@glow.example' }));
    const s = await c.put(w('/settings/features'), {
      booking: { enabled: true, hours: allDays, slotMinutes: 30, bufferMinutes: 0, services: [{ name: 'Haircut', minutes: 30 }, { name: 'Colour', minutes: 90 }], reminderHours: 24 },
      brand: { name: 'Glow Salon', color: '#aa3366' },
    });
    assert.equal(s.status, 200, JSON.stringify(s.body));
  });
  after(async () => {
    await h.close();
    fs.rmSync(webRoot, { recursive: true, force: true });
  });

  it('nothing is public until the owner switches it on, and only admins can', async () => {
    assert.equal((await c.get(w('/booking-share'))).body.share.configured, false);
    assert.equal((await pub('/booking/aaaaaaaaaaaaaaaaaaaaaaaa')).status, 404);
    // a teammate with the member role cannot configure it
    const { client: member } = await h.signup('member@glow.example', 'Member');
    const inv = await c.post(w('/invites'), { email: 'member@glow.example', role: 'member' });
    await member.post(`/api/invites/${inv.body.link.split('/invite/')[1]}/accept`).catch(() => undefined);
    const denied = await member.put(w('/booking-share'), { enabled: true });
    assert.ok([403, 404].includes(denied.status), `member got ${denied.status}`);
    const r = await c.put(w('/booking-share'), { enabled: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.share.enabled, true);
    page = r.body.share.pageToken;
    feed = r.body.share.feedKey;
    assert.match(page, /^[A-Za-z0-9_-]{30,}$/);
    assert.notEqual(page, feed, 'the page link and the feed key are different');
    assert.ok(r.body.baseUrl.startsWith('http'));
  });

  it('the page shows the business, its services and nothing about the workspace behind it', async () => {
    const r = await pub(`/booking/${page}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.business, 'Glow Salon');
    assert.deepEqual(r.body.services.map((s: any) => s.name), ['Haircut', 'Colour']);
    assert.equal(r.body.color, '#aa3366');
    assert.ok(!JSON.stringify(r.body).includes(wid), 'no internal ids');
    assert.equal(r.headers.get('access-control-allow-origin'), '*', 'a website may read it');
  });

  it('offers only free times, a visitor books one, and the team sees where it came from', async () => {
    const s = await pub(`/booking/${page}/slots?date=${D2}&days=1&service=Haircut`);
    assert.equal(s.status, 200);
    assert.ok(s.body.slots.length > 5);
    const first = s.body.slots[0];
    const ask = { name: 'Priya Shah', phone: '+91 98765 43210', email: 'priya@example.com', service: 'Haircut', startAt: first.start, notes: 'First visit' };
    const ok = await pub(`/booking/${page}/book`, { method: 'POST', body: ask });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.booking.service, 'Haircut');
    assert.deepEqual(Object.keys(ok.body.booking).sort(), ['endAt', 'service', 'startAt', 'when'], 'the visitor learns only about their own appointment');

    const mine = (await c.get(w('/bookings'))).body.bookings;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].bookedBy, 'website');
    assert.equal(mine[0].customerName, 'Priya Shah');
    const note = h.svc.db.get<any>(`SELECT * FROM notifications WHERE workspace_id = ? AND kind = 'booking'`, wid);
    assert.match(note.body, /from your website/);

    // that time is gone, and asking for it again is a friendly refusal
    const again = await pub(`/booking/${page}/book`, { method: 'POST', body: { ...ask, name: 'Someone Else', phone: '+91 91234 56789', email: 'else@example.com' } });
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /not available any more/i);
    const s2 = await pub(`/booking/${page}/slots?date=${D2}&days=1&service=Haircut`);
    assert.ok(!s2.body.slots.some((x: any) => x.start === first.start));
  });

  it('asks for a reachable contact and checks it', async () => {
    const s = (await pub(`/booking/${page}/slots?date=${D2}&days=1&service=Haircut`)).body.slots;
    const t = s[3].start;
    assert.equal((await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'No Contact', service: 'Haircut', startAt: t } })).status, 400);
    assert.equal((await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'Bad Phone', phone: '12', service: 'Haircut', startAt: t } })).status, 400);
    assert.equal((await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'Bad Mail', email: 'nope', service: 'Haircut', startAt: t } })).status, 400);
    assert.equal((await pub(`/booking/${page}/book`, { method: 'POST', body: { name: '', email: 'a@b.co', service: 'Haircut', startAt: t } })).status, 400);
    assert.equal((await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'Far Future', email: 'a@b.co', service: 'Haircut', startAt: '2020-01-01T10:00:00+05:30' } })).status >= 400, true, 'times that are not offered are refused');
  });

  it('a bot that fills the hidden box gets a pretend success and books nothing', async () => {
    const before = h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM bookings WHERE workspace_id = ?', wid)!.n;
    const s = (await pub(`/booking/${page}/slots?date=${D2}&days=1&service=Haircut`)).body.slots;
    const r = await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'Bot', email: 'bot@example.com', service: 'Haircut', startAt: s[4].start, website: 'http://spam.example' } });
    assert.equal(r.status, 201);
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM bookings WHERE workspace_id = ?', wid)!.n, before);
  });

  it('one phone or email cannot hold more than a few online appointments, and a day has a ceiling', async () => {
    const s = (await pub(`/booking/${page}/slots?date=${ymdIn(3)}&days=1&service=Haircut`)).body.slots;
    const who = { name: 'Greedy', phone: '+91 90000 11111' };
    const codes: number[] = [];
    const msgs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await pub(`/booking/${page}/book`, { method: 'POST', body: { ...who, service: 'Haircut', startAt: s[i * 2].start } });
      codes.push(r.status);
      msgs.push(r.body?.error?.message ?? '');
    }
    assert.deepEqual(codes, [201, 201, 201, 409], JSON.stringify([codes, msgs]));

    const now = new Date().toISOString();
    for (let i = 0; i < MAX_WEBSITE_BOOKINGS_PER_DAY; i++) {
      h.svc.db.run(
        `INSERT INTO bookings (id, workspace_id, customer_name, service, start_at, end_at, status, booked_by, created_at, updated_at) VALUES (?, ?, 'x', 'Haircut', ?, ?, 'cancelled', 'website', ?, ?)`,
        `fill${i}`, wid, now, now, now, now,
      );
    }
    const full = await pub(`/booking/${page}/book`, { method: 'POST', body: { name: 'Late', email: 'late@example.com', service: 'Haircut', startAt: s[12].start } });
    assert.equal(full.status, 429);
    assert.match(full.body.error.message, /full for today/i);
    h.svc.db.run(`DELETE FROM bookings WHERE id LIKE 'fill%'`);
  });

  it('the feed shows which times are taken, and never who took them', async () => {
    const r = await pub(`/booking-feed/${feed}`);
    assert.equal(r.status, 200);
    assert.ok(r.body.bookings.length >= 4);
    assert.deepEqual(Object.keys(r.body.bookings[0]).sort(), ['end', 'service', 'start']);
    const text = JSON.stringify(r.body);
    for (const secret of ['Priya', 'Greedy', '98765', 'priya@example.com', 'First visit', wid]) assert.ok(!text.includes(secret), `feed leaks ${secret}`);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal((await pub(`/booking-feed/${page}`)).status, 404, 'the page link is not a feed key');
    assert.equal((await pub('/booking-feed/not-a-key')).status, 404);
  });

  it('the embed page can be framed by anyone, or only by the sites the owner lists, and nothing else can', async () => {
    const anon = h.client();
    const open = await anon.raw('GET', `/book/${page}`);
    assert.equal(open.status, 200);
    assert.match(open.headers.get('content-security-policy') ?? '', /frame-ancestors \*/);
    assert.equal(open.headers.get('x-frame-options'), null);

    const set = await c.put(w('/booking-share'), { origins: ['https://www.glowsalon.example', 'https://*.glow.example/'] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.share.origins, ['https://www.glowsalon.example', 'https://*.glow.example']);
    const listed = await anon.raw('GET', `/book/${page}`);
    assert.match(listed.headers.get('content-security-policy') ?? '', /frame-ancestors https:\/\/www\.glowsalon\.example https:\/\/\*\.glow\.example(;|$)/);

    const dead = await anon.raw('GET', '/book/not-a-real-link-not-a-real-link');
    assert.match(dead.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);
    const other = await anon.raw('GET', '/people');
    assert.match(other.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/, 'every other page still cannot be framed');
  });

  it('a website address cannot smuggle anything into the security header', async () => {
    for (const bad of ["https://x.example; script-src *", 'javascript:alert(1)', 'https://x.example/path', "https://a.example 'unsafe-inline'", '*', 'http://example.com', 'https://localhost']) {
      const r = await c.put(w('/booking-share'), { origins: [bad] });
      assert.equal(r.status, 400, `${bad} was accepted`);
    }
    assert.equal((await c.put(w('/booking-share'), { origins: ['http://localhost:5173'] })).status, 200);
    assert.equal((await c.put(w('/booking-share'), { origins: [] })).status, 200);
  });

  it('serves the website snippet to other sites', async () => {
    const r = await h.client().raw('GET', '/embed.js');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /javascript/);
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const js = await r.text();
    assert.match(js, /agenthive:height/);
    assert.ok(js.includes('e.source !== f.contentWindow'), 'only listens to its own frame');
  });

  it('replacing a link kills the old one at once, and switching off closes everything', async () => {
    const r = await c.post(w('/booking-share/rotate'), { which: 'page' });
    assert.equal(r.status, 200);
    assert.notEqual(r.body.share.pageToken, page);
    assert.equal((await pub(`/booking/${page}`)).status, 404);
    assert.equal((await pub(`/booking/${r.body.share.pageToken}`)).status, 200);
    assert.equal((await pub(`/booking-feed/${feed}`)).status, 200, 'the feed key was not touched');
    page = r.body.share.pageToken;

    await c.put(w('/booking-share'), { enabled: false });
    assert.equal((await pub(`/booking/${page}`)).status, 404);
    assert.equal((await pub(`/booking-feed/${feed}`)).status, 404);
    await c.put(w('/booking-share'), { enabled: true });

    // and when Bookings itself is switched off, the page closes too
    await c.put(w('/settings/features'), { booking: { enabled: false } });
    assert.equal((await pub(`/booking/${page}`)).status, 404);
    await c.put(w('/settings/features'), { booking: { enabled: true } });
    assert.equal((await pub(`/booking/${page}`)).status, 200);
  });

  it('one business cannot reach another\'s bookings with its own link', async () => {
    const other = await h.workspace({ name: 'Other Shop', email: 'other@shop.example' });
    await other.client.put(other.w('/settings/features'), { booking: { enabled: true, hours: allDays, services: [{ name: 'Chat', minutes: 30 }] } });
    const o = await other.client.put(other.w('/booking-share'), { enabled: true });
    const info = await pub(`/booking/${o.body.share.pageToken}`);
    assert.equal(info.body.business, 'Other Shop');
    assert.deepEqual(info.body.services.map((s: any) => s.name), ['Chat']);
    const theirFeed = await pub(`/booking-feed/${o.body.share.feedKey}`);
    assert.equal(theirFeed.body.bookings.length, 0);
  });

  it('a flood of booking attempts from one address is slowed down', async () => {
    const strict = await createHarness({ overrides: { publicBookingRatePerHour: 3 } });
    try {
      const o = await strict.workspace({ name: 'Busy Shop', email: 'busy@shop.example' });
      await o.client.put(o.w('/settings/features'), { booking: { enabled: true, hours: allDays, services: [{ name: 'Chat', minutes: 30 }] } });
      const share = (await o.client.put(o.w('/booking-share'), { enabled: true })).body.share;
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await strict.client().raw('POST', `/api/public/booking/${share.pageToken}/book`, { name: 'X', email: 'x@example.com', startAt: '2020-01-01T10:00:00+05:30' });
        codes.push(res.status);
      }
      assert.deepEqual(codes.map((x) => (x === 429 ? 429 : 'answered')), ['answered', 'answered', 'answered', 429, 429]);
    } finally {
      await strict.close();
    }
  });
});
