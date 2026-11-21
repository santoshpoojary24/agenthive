import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { call } from '../fakes/llm.ts';
import { TG_TOKEN } from '../fakes/world.ts';

const PUBLIC = 'https://agenthive.example.test';
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

let h: Harness;
let c: Client;
let w: (p: string) => string;
let wid: string;
let ownerId: string;
let tg: string;
let maya: string;
let updateId = 1000;
let clock = Date.now();

const tgUpdate = (chat: number, text: string, name = 'Owner') => ({ update_id: ++updateId, message: { message_id: updateId, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: name, username: `u${chat}`, is_bot: false }, date: Math.floor(Date.now() / 1000), text } });
/** A message reaches the bot the way Telegram delivers it: our poll picks it up. */
const telegramSays = async (chat: number, text: string, name?: string) => {
  h.world.telegramUpdates.push(tgUpdate(chat, text, name));
  clock += 70_000;
  await h.svc.scheduler.pollConnections(clock);
  await h.idle();
};
const sentTo = (chat: number) => h.world.to('tg', 'sendMessage').filter((r) => r.body.chat_id === String(chat));
const code = async (client: Client = c, path = w('/phone-alerts/code')) => {
  const r = await client.post(path, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body, code: new URL(r.body.deepLink).searchParams.get('start') as string };
};
const tapPath = (text: string) => /https:\/\/agenthive\.example\.test(\/a\/[\w-]+)/.exec(text)?.[1];
const tap = (path: string) => h.client().call('GET', path);
const decide = (path: string, decision?: string) => h.client().call('POST', `${path}/decide`, form(decision ? { decision } : {}), { 'content-type': 'application/x-www-form-urlencoded' });
const approval = (title: string, summary = 'Details') => h.svc.approvals.create({ workspaceId: wid, kind: 'gate', title, summary, payload: {} });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Messages that arrive in a chat after `fn` runs. Alerts leave in the background, so wait for one, or for a quiet moment when none is expected. */
const alertsAfter = async (fn: () => unknown, chat: number, expectOne = true) => {
  const before = sentTo(chat).length;
  await fn();
  if (expectOne) await h.waitFor(() => sentTo(chat).length > before, 'an alert on the phone');
  else {
    await h.idle();
    await sleep(250);
  }
  return sentTo(chat).slice(before);
};
/** A new request, and the link that came with its alert. */
const request = async (title: string, summary?: string) => {
  let a!: ReturnType<typeof approval>;
  const [msg] = await alertsAfter(() => (a = approval(title, summary)), 9001);
  return { a, path: tapPath(msg!.body.text)!, text: msg!.body.text as string };
};
const setRole = (userId: string, role: string) => h.svc.db.run('UPDATE members SET role = ? WHERE workspace_id = ? AND user_id = ?', role, wid, userId);

before(async () => {
  h = await createHarness();
  const ctx = await h.workspace({ name: 'Acme Candles', email: 'owner-phone@example.com' });
  ({ client: c, w, wid } = ctx);
  ownerId = ctx.user.id;
  tg = (await c.post(w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } })).body.connection.id;
  maya = (await c.post(w('/agents'), { name: 'Maya', title: 'Support', roleKey: 'customer_support', autonomy: 'ask' })).body.agent.id;
  await c.put(w(`/apps/${tg}/agents`), { agentIds: [maya] });
  // a known customer, so messaging them is allowed
  await h.svc.inbox.ingest(h.svc.connections.rowById(tg)!, { kind: 'message', externalId: 'seed1', sender: { id: '555', name: 'Ravi' }, text: 'Hi', receivedAt: new Date().toISOString(), payload: {} });
  h.svc.config.appUrl = PUBLIC;
});
after(async () => h.close());

describe('linking a phone', () => {
  it('needs Telegram first, and says so', async () => {
    const other = await h.workspace({ email: 'no-telegram@example.com' });
    const st = (await other.client.get(other.w('/phone-alerts'))).body;
    assert.deepEqual(st.bots, []);
    const r = await other.client.post(other.w('/phone-alerts/code'), {});
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /Connect Telegram/);
  });

  it('starts empty, and says whether a phone can open the Approve link at this address', async () => {
    const st = (await c.get(w('/phone-alerts'))).body;
    assert.equal(st.link, null);
    assert.deepEqual(st.bots.map((b: any) => b.username), ['acme_support_bot']);
    assert.equal(st.linksWork, true);
    h.svc.config.appUrl = 'http://localhost:3000';
    assert.equal((await c.get(w('/phone-alerts'))).body.linksWork, false);
    h.svc.config.appUrl = PUBLIC;
  });

  it('gives a Telegram link with a one-time code that is stored only as a hash and expires', async () => {
    const r = await code();
    assert.match(r.deepLink, /^https:\/\/t\.me\/acme_support_bot\?start=[A-Za-z0-9_-]{16}$/);
    const row = h.svc.db.get<{ code_hash: string; expires_at: string }>('SELECT code_hash, expires_at FROM phone_link_codes WHERE workspace_id = ?', wid)!;
    assert.ok(!JSON.stringify(row).includes(r.code), 'the code itself is never stored');
    const minutes = (Date.parse(row.expires_at) - Date.now()) / 60_000;
    assert.ok(minutes > 8 && minutes <= 10, `expires in about 10 minutes, got ${minutes}`);
  });

  it('treats a customer who arrives through some other /start link as a normal customer', async () => {
    await telegramSays(7001, '/start summer-sale', 'Neha');
    const convs = (await c.get(w('/inbox'))).body.conversations as any[];
    assert.ok(convs.some((x) => x.contactName === 'Neha' || /Neha/.test(JSON.stringify(x))), 'it reached the Inbox like any message');
    assert.equal(sentTo(7001).filter((m) => /Linked|expired/.test(m.body.text)).length, 0);
  });

  it('links the chat that sends the code, tells that chat, and keeps the code out of the Inbox', async () => {
    const r = await code();
    const before = ((await c.get(w('/inbox'))).body.conversations as any[]).length;
    await telegramSays(9001, `/start ${r.code}`, 'Owner Phone');
    const row = h.svc.db.get<{ chat_id: string; chat_name: string; user_id: string }>('SELECT * FROM phone_links WHERE workspace_id = ?', wid)!;
    assert.equal(row.chat_id, '9001');
    assert.equal(row.user_id, ownerId);
    assert.match(row.chat_name, /Owner Phone/);
    const hello = sentTo(9001).at(-1)!.body.text as string;
    assert.match(hello, /Linked/);
    assert.match(hello, /Acme Candles/);
    assert.equal(((await c.get(w('/inbox'))).body.conversations as any[]).length, before, 'the linking message is not a customer chat');
    const st = (await c.get(w('/phone-alerts'))).body;
    assert.match(st.link.chatName, /Owner Phone/);
    const note = ((await c.get(w('/notifications'))).body.notifications as any[]).find((n) => /phone was linked/i.test(n.title));
    assert.ok(note, 'the owner is told, so an unexpected link is noticed');
    assert.ok(h.svc.db.get(`SELECT 1 AS x FROM audit_log WHERE workspace_id = ? AND action = 'phone_alerts.linked'`, wid));
  });

  it('works once: the same code from another chat is refused', async () => {
    const r = await code();
    await telegramSays(9001, `/start ${r.code}`);
    const stolen = sentTo(9002).length;
    await telegramSays(9002, `/start ${r.code}`, 'Stranger');
    assert.match(sentTo(9002).at(-1)!.body.text, /expired or was already used/);
    assert.equal(sentTo(9002).length, stolen + 1);
    assert.equal(h.svc.db.get<{ chat_id: string }>('SELECT chat_id FROM phone_links WHERE workspace_id = ?', wid)!.chat_id, '9001');
  });

  it('refuses an expired code', async () => {
    const r = await code();
    h.svc.db.run(`UPDATE phone_link_codes SET expires_at = ? WHERE used_at IS NULL`, new Date(Date.now() - 1000).toISOString());
    await telegramSays(9003, `/start ${r.code}`);
    assert.match(sentTo(9003).at(-1)!.body.text, /expired or was already used/);
    assert.equal(h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM phone_links WHERE chat_id = '9003'`)!.n, 0);
  });

  it('refuses a code whose owner can no longer approve', async () => {
    const r = await code();
    setRole(ownerId, 'viewer');
    await telegramSays(9004, `/start ${r.code}`);
    setRole(ownerId, 'owner');
    assert.match(sentTo(9004).at(-1)!.body.text, /can no longer approve/);
    assert.equal(h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM phone_links WHERE chat_id = '9004'`)!.n, 0);
  });

  it('limits how many codes can be asked for', async () => {
    const lone = await h.workspace({ email: 'code-spammer@example.com' });
    await lone.client.post(lone.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await lone.client.post(lone.w('/phone-alerts/code'), {})).status);
    assert.equal(statuses[0], 201);
    assert.ok(statuses.includes(429), `asking again and again is stopped: ${statuses.join(',')}`);
  });

  it('is for people who can approve, not viewers', async () => {
    setRole(ownerId, 'viewer');
    const r = await c.get(w('/phone-alerts'));
    setRole(ownerId, 'owner');
    assert.equal(r.status, 403);
  });
});

describe('an alert with a one-tap link', () => {
  let customerText = '';

  it('arrives when an AI employee needs an OK, with what it wants to do and a link that works once', async () => {
    customerText = 'Your order ships today!';
    h.llm.reset();
    h.llm.script({ toolCalls: [call('telegram_send_message', { recipient_id: '555', text: customerText })] }, 'I told Ravi his order ships today.');
    const alerts = await alertsAfter(async () => {
      const t = (await c.post(w(`/agents/${maya}/tasks`), { instructions: 'Tell Ravi his order ships today.' })).body.task;
      await h.waitFor(async () => (await c.get(w(`/tasks/${t.id}`))).body.task.status === 'waiting_approval', 'waiting for approval');
      await h.waitFor(() => sentTo(9001).filter((m) => /needs your OK/.test(m.body.text)).length > 0, 'phone alert');
    }, 9001);
    const msg = alerts.find((m) => /needs your OK/.test(m.body.text))!;
    assert.match(msg.body.text, /^Maya needs your OK/);
    assert.match(msg.body.text, /ships today/);
    assert.match(msg.body.text, /works once, for 24 hours/);
    assert.equal(msg.body.link_preview_options?.is_disabled, true, 'chat apps must not pre-open the link');
    const path = tapPath(msg.body.text)!;
    assert.ok(path, msg.body.text);
    assert.equal(h.world.to('tg', 'sendMessage').filter((r) => r.body.chat_id === '555' && r.body.text === customerText).length, 0, 'nothing is sent to the customer yet');

    // Only a hash is kept
    const token = path.split('/a/')[1]!;
    assert.ok(!JSON.stringify(h.svc.db.all('SELECT * FROM tap_links')).includes(token));

    // Opening the page changes nothing, even many times
    for (let i = 0; i < 3; i++) {
      const page = await tap(path);
      assert.equal(page.status, 200);
      assert.match(String(page.body), /Maya needs your OK/);
      assert.match(String(page.body), /ships today/);
      assert.match(String(page.body), /Acme Candles/);
      assert.match(String(page.body), /name="decision" value="approved"/);
      assert.match(String(page.body), /name="decision" value="rejected"/);
    }
    assert.equal(h.svc.approvals.pendingCount(wid), 1);

    // The page is private
    const page = await tap(path);
    assert.match(page.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.match(page.headers.get('x-robots-tag') ?? '', /noindex/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');

    // Approve: what happens is exactly what was asked for
    const done = await decide(path, 'approved');
    assert.equal(done.status, 200);
    assert.match(String(done.body), /Approved/);
    await h.waitFor(() => h.world.to('tg', 'sendMessage').some((r) => r.body.chat_id === '555' && r.body.text === customerText), 'message sent to the customer after approval');
    const row = h.svc.db.get<any>(`SELECT status, decided_by, decision_note FROM approvals WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`, wid)!;
    assert.equal(row.status, 'approved');
    assert.equal(row.decided_by, ownerId, 'it is recorded as the person who tapped');
    assert.match(row.decision_note, /phone link/);
    assert.ok(h.svc.db.get(`SELECT 1 AS x FROM audit_log WHERE workspace_id = ? AND action = 'approval.approved' AND actor_id = ?`, wid, ownerId));

    // The link is used up
    const again = await decide(path, 'approved');
    assert.equal(again.status, 410);
    assert.match(String(again.body), /already used/);
    assert.match(String((await tap(path)).body), /already used/);
    const sends = h.world.to('tg', 'sendMessage').filter((r) => r.body.chat_id === '555' && r.body.text === customerText);
    assert.equal(sends.length, 1, 'a second tap can never send twice');
  });

  it('can reject, and nothing is sent', async () => {
    const { path, text } = await request('Send the refund of ₹4,000', 'Refund for order 1042');
    assert.match(text, /Refund for order 1042/);
    const r = await decide(path, 'rejected');
    assert.equal(r.status, 200);
    assert.match(String(r.body), /Rejected/);
    assert.equal(h.svc.db.get<{ status: string }>(`SELECT status FROM approvals WHERE title = 'Send the refund of ₹4,000'`)!.status, 'rejected');
  });

  it('shows words from customers as plain text, never as page code', async () => {
    const { path } = await request('<img src=x onerror=alert(1)>', '<script>alert("hi")</script> & more');
    const html = String((await tap(path)).body);
    assert.ok(!html.includes('<img src=x'));
    assert.ok(!html.includes('<script>alert'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;hi&quot;)&lt;/script&gt; &amp; more'));
  });

  it('shows what happened when the request was already decided in the app', async () => {
    const { a, path } = await request('Post the sale announcement');
    await c.post(w(`/approvals/${a.id}/decide`), { decision: 'rejected' });
    const page = String((await tap(path)).body);
    assert.match(page, /Already rejected/);
    assert.ok(!/name="decision"/.test(page), 'no buttons for something already decided');
    const late = await decide(path, 'approved');
    assert.equal(late.status, 410);
    assert.match(String(late.body), /already rejected/i);
  });

  it('refuses made-up, malformed and empty links without saying which exist', async () => {
    const fake = `/a/${'x'.repeat(43)}`;
    assert.equal((await tap(fake)).status, 404);
    assert.equal((await tap('/a/short')).status, 404);
    assert.equal((await tap('/a/..%2F..%2Fetc%2Fpasswd')).status, 404);
    const missing = await decide(fake, 'approved');
    assert.equal(missing.status, 410);
    assert.match(String(missing.body), /not valid/);
    const { a, path } = await request('Needs a choice');
    assert.equal((await decide(path)).status, 400);
    assert.equal((await decide(path, 'maybe')).status, 400);
    assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending');
    // a link opened from another website cannot be used to decide
    const cross = await h.client().call('POST', `${path}/decide`, form({ decision: 'approved' }), { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending');
  });

  it('expires after a day, but the request stays open in the app', async () => {
    const { a, path } = await request('Slow decision');
    h.svc.db.run(`UPDATE tap_links SET expires_at = ? WHERE approval_id = ?`, new Date(Date.now() - 1000).toISOString(), a.id);
    const page = await tap(path);
    assert.equal(page.status, 410);
    assert.match(String(page.body), /expired/);
    const r = await decide(path, 'approved');
    assert.match(String(r.body), /expired/);
    assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending');
    assert.equal((await c.post(w(`/approvals/${a.id}/decide`), { decision: 'approved' })).status, 200, 'still decidable in the app');
  });

  it('stops working the moment the person loses the right to approve', async () => {
    const { a, path } = await request('Changed my mind about access');
    setRole(ownerId, 'viewer');
    let quiet: unknown[] = [];
    try {
      assert.equal((await tap(path)).status, 404);
      assert.match(String((await decide(path, 'approved')).body), /not valid/);
      quiet = await alertsAfter(() => approval('Nobody should be asked'), 9001, false);
    } finally {
      setRole(ownerId, 'owner');
    }
    assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending');
    assert.equal(quiet.length, 0, 'a viewer is not sent approval requests');
    assert.equal((await tap(path)).status, 200, 'and it works again if they get the role back');
  });

  it('only the person it was made for can decide, and each person gets their own link', async () => {
    const second = await h.signup('second-approver@example.com', 'Second Approver');
    const inv = await c.post(w('/invites'), { email: 'second-approver@example.com', role: 'member' });
    assert.equal((await second.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`)).status, 200);
    const r = await code(second.client);
    await telegramSays(9100, `/start ${r.code}`, 'Second Phone');
    assert.equal(h.svc.db.get<{ chat_id: string }>('SELECT chat_id FROM phone_links WHERE user_id = ?', second.user.id)!.chat_id, '9100');

    const a = approval('Two people are asked');
    await h.waitFor(() => sentTo(9001).some((m) => /Two people are asked/.test(m.body.text)) && sentTo(9100).some((m) => /Two people are asked/.test(m.body.text)), 'second phone alerted');
    const first = tapPath(sentTo(9001).filter((m) => /Two people are asked/.test(m.body.text))[0]!.body.text)!;
    const other = tapPath(sentTo(9100).filter((m) => /Two people are asked/.test(m.body.text))[0]!.body.text)!;
    assert.notEqual(first, other);

    assert.equal((await decide(other, 'approved')).status, 200);
    assert.equal(h.svc.approvals.get(wid, a.id).decidedBy, second.user.id, 'recorded as the person whose link it was');
    assert.match(String((await tap(first)).body), /Already approved/);
  });

  it('says to open the app when a phone cannot reach this address, instead of sending a dead link', async () => {
    h.svc.config.appUrl = 'http://localhost:3000';
    const before = h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tap_links')!.n;
    const [msg] = await alertsAfter(() => approval('Local only'), 9001);
    h.svc.config.appUrl = PUBLIC;
    assert.match(msg!.body.text, /Open AgentHive to approve or reject/);
    assert.ok(!/http/.test(msg!.body.text));
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tap_links')!.n, before);
  });

  it('can send a test message to check it all works', async () => {
    const before = sentTo(9001).length;
    assert.equal((await c.post(w('/phone-alerts/test'), {})).status, 200);
    assert.match(sentTo(9001).at(-1)!.body.text, /This is a test from AgentHive/);
    assert.equal(sentTo(9001).length, before + 1);
  });
});

describe('unlinking', () => {
  it('stops alerts at once and kills every link already sent', async () => {
    const { a, path } = await request('Sent before unlinking');
    assert.equal((await c.del(w('/phone-alerts'))).status, 200);
    assert.equal((await c.get(w('/phone-alerts'))).body.link, null);
    assert.equal((await tap(path)).status, 404);
    assert.match(String((await decide(path, 'approved')).body), /not valid/);
    assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending');
    const quiet = await alertsAfter(() => approval('After unlinking'), 9001, false);
    assert.equal(quiet.length, 0);
    assert.ok(h.svc.db.get(`SELECT 1 AS x FROM audit_log WHERE workspace_id = ? AND action = 'phone_alerts.unlinked'`, wid));
    assert.equal((await c.post(w('/phone-alerts/test'), {})).status, 400);
  });

  it('old links and codes are cleaned up', () => {
    h.svc.db.run(`UPDATE tap_links SET expires_at = ?`, new Date(Date.now() - 8 * 86_400_000).toISOString());
    h.svc.alerts.prune();
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tap_links')!.n, 0);
  });
});
