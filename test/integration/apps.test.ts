import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { TG_TOKEN, gmailMessage } from '../fakes/world.ts';

let h: Harness;
let admin: Awaited<ReturnType<Harness['workspace']>>;
const tgUpdate = (id: number, chat: number, text: string) => ({ update_id: id, message: { message_id: 100 + id, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: 'Ravi', is_bot: false }, date: Math.floor(Date.now() / 1000), text } });
let clock = Date.now();
const poll = async () => {
  clock += 70_000;
  return h.svc.scheduler.pollConnections(clock);
};

before(async () => {
  h = await createHarness();
  admin = await h.workspace({ name: 'Apps Co', email: 'apps-admin@example.com' });
});
after(async () => h.close());

describe('one-click sign-in (OAuth)', () => {
  let state = '';
  let connId = '';

  it('is honest about one-click not being set up yet, and offers the paste-a-token route instead', async () => {
    const catalog = (await admin.client.get(admin.w('/apps'))).body.catalog;
    const gmail = catalog.find((c: any) => c.key === 'gmail');
    assert.equal(gmail.connect.oauth.ready, false);
    const tg = catalog.find((c: any) => c.key === 'telegram');
    assert.ok(tg.connect.token.fields.length === 1 && tg.connect.oauth === null);
    const r = await admin.client.post(admin.w('/apps/gmail/oauth'), {});
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /Settings → Platform/);
  });

  it('starts one-click once the platform has Google credentials', async () => {
    await h.svc.settings.set('google.client_id', 'client-id-123');
    await h.svc.settings.set('google.client_secret', 'client-secret-456');
    const catalog = (await admin.client.get(admin.w('/apps'))).body.catalog;
    assert.equal(catalog.find((c: any) => c.key === 'gmail').connect.oauth.ready, true);
    const r = await admin.client.post(admin.w('/apps/gmail/oauth'), { returnTo: admin.w('').replace('/api/w/', '/w/') + '/apps' });
    assert.equal(r.status, 200);
    const url = new URL(r.body.url);
    assert.equal(url.origin + url.pathname, `${h.world.base('gauth')}/auth`);
    assert.equal(url.searchParams.get('client_id'), 'client-id-123');
    assert.equal(url.searchParams.get('redirect_uri'), `${h.baseUrl}/api/oauth/callback/google`);
    assert.match(url.searchParams.get('scope')!, /gmail/);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    state = url.searchParams.get('state')!;
    assert.ok(state.length >= 32);
    assert.ok([...admin.client.jar.keys()].some((k) => /ah_oauth/.test(k)), 'flow is bound to this browser by a cookie');
  });

  it('uses a secure cookie prefix compatible with the OAuth callback path', async () => {
    h.svc.config.cookieSecure = true;
    try {
      const r = await admin.client.raw('POST', admin.w('/apps/gmail/oauth'), {});
      assert.equal(r.status, 200);
      const cookie = r.headers.getSetCookie().find((value) => value.includes('ah_oauth='));
      assert.ok(cookie);
      assert.match(cookie, /^__Secure-ah_oauth=/);
      assert.match(cookie, /Path=\/api\/oauth/);
      assert.match(cookie, /; Secure(?:;|$)/);
    } finally {
      h.svc.config.cookieSecure = false;
    }
  });

  it('refuses a callback from a different browser (state cookie missing) and consumes the state', async () => {
    const other = h.client();
    const r = await other.raw('GET', `/api/oauth/callback/google?code=good&state=${state}`);
    assert.equal(r.status, 302);
    assert.match(r.headers.get('location')!, /connect_error=/);
    assert.equal(h.svc.connections.list(admin.wid).length, 0);
    // the stolen/lost state cannot be used afterwards, even by the right browser
    const again = await admin.client.raw('GET', `/api/oauth/callback/google?code=good&state=${state}`);
    assert.match(again.headers.get('location')!, /connect_error=/);
    assert.equal(h.svc.connections.list(admin.wid).length, 0);
  });

  it('connects Gmail in one click and lands back on the Apps page', async () => {
    const start = await admin.client.post(admin.w('/apps/gmail/oauth'), { returnTo: `/w/${admin.wid}/apps` });
    state = new URL(start.body.url).searchParams.get('state')!;
    h.world.calls = [];
    const cb = await admin.client.raw('GET', `/api/oauth/callback/google?code=good-code&state=${state}`);
    assert.equal(cb.status, 302);
    const loc = cb.headers.get('location')!;
    assert.ok(loc.startsWith(`/w/${admin.wid}/apps`), loc);
    assert.match(loc, /connected=gmail/);
    const exchange = h.world.to('google', '/token')[0];
    assert.equal(exchange.body.code, 'good-code');
    assert.equal(exchange.body.client_secret, 'client-secret-456');
    assert.ok(exchange.body.code_verifier, 'PKCE verifier sent');
    const list = (await admin.client.get(admin.w('/apps'))).body.connections;
    assert.equal(list.length, 1);
    assert.equal(list[0].accountName, 'boss@acme.test');
    assert.equal(list[0].authType, 'oauth2');
    connId = list[0].id;
  });

  it('shows friendly messages when the person cancels or Google rejects the code', async () => {
    const s1 = new URL((await admin.client.post(admin.w('/apps/drive/oauth'), {})).body.url).searchParams.get('state')!;
    const denied = await admin.client.raw('GET', `/api/oauth/callback/google?error=access_denied&state=${s1}`);
    assert.match(decodeURIComponent(denied.headers.get('location')!), /cancelled/i);
    const s2 = new URL((await admin.client.post(admin.w('/apps/drive/oauth'), {})).body.url).searchParams.get('state')!;
    const bad = await admin.client.raw('GET', `/api/oauth/callback/google?code=bad-code&state=${s2}`);
    assert.match(bad.headers.get('location')!, /connect_error=/);
    assert.equal(h.svc.connections.list(admin.wid).length, 1);
  });

  it('renews an expiring token automatically, then retries the action', async () => {
    const row = h.svc.connections.rowById(connId)!;
    const creds = h.svc.connections.credentials(row);
    h.svc.db.run('UPDATE connections SET credentials_enc = ? WHERE id = ?', h.svc.box.encryptJson({ ...creds, accessToken: 'ya29.stale', expiresAt: new Date(Date.now() - 1000).toISOString() }, `conn:${connId}`), connId);
    h.world.calls = [];
    const before = h.world.tokenRefreshes;
    await h.svc.connections.runAction(connId, 'search_emails', { query: 'is:unread' });
    assert.equal(h.world.tokenRefreshes, before + 1);
    const search = h.world.to('gmail', '/messages')[0];
    assert.match(String(search.headers.authorization), /refreshed/);
  });

  it('marks the app as needing reconnection (and tells the team) when access is revoked', async () => {
    h.world.on((r) => r.service === 'gmail', (_r, res) => res.json(401, { error: { code: 401, message: 'Invalid Credentials' } }));
    h.world.on((r) => r.service === 'google' && r.path === '/token', (_r, res) => res.json(400, { error: 'invalid_grant' }));
    await assert.rejects(() => h.svc.connections.runAction(connId, 'search_emails', { query: 'x' }), /reconnected/i);
    const conn = (await admin.client.get(admin.w('/apps'))).body.connections.find((c: any) => c.id === connId);
    assert.equal(conn.status, 'expired');
    const notes = (await admin.client.get(admin.w('/notifications'))).body.notifications;
    assert.ok(notes.some((n: any) => /reconnect/i.test(n.title)));
    h.world.reset();
  });

  it('Google sign-in creates or finds the account and starts a session', async () => {
    const c = h.client();
    const start = await c.raw('GET', '/api/auth/google/start?returnTo=/');
    assert.equal(start.status, 302);
    const st = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await c.raw('GET', `/api/oauth/callback/google?code=good&state=${st}`);
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/');
    const me = await c.get('/api/auth/me');
    assert.equal(me.body.user.email, 'boss@acme.test');
  });

  it('Google sign-in still asks for the two-step code when the person turned it on', async () => {
    const googleIn = async (c: ReturnType<typeof h.client>) => {
      const start = await c.raw('GET', '/api/auth/google/start?returnTo=/');
      const st = new URL(start.headers.get('location')!).searchParams.get('state')!;
      return c.raw('GET', `/api/oauth/callback/google?code=good&state=${st}`);
    };
    const first = h.client();
    assert.equal((await googleIn(first)).status, 302);
    // this account has no password, so no password is asked for when turning it on
    const setup = await first.post('/api/auth/2fa/setup', {});
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const { totpCode } = await import('../../server/lib/totp.ts');
    assert.equal((await first.post('/api/auth/2fa/enable', { code: totpCode(setup.body.secret) })).status, 200);

    const c = h.client();
    const cb = await googleIn(c);
    assert.equal(cb.status, 302);
    assert.match(cb.headers.get('location')!, /^\/login\?twofactor=1&next=%2F$/);
    assert.equal((await c.get('/api/auth/me')).body.user, null, 'no session yet');
    assert.ok([...c.jar.keys()].some((k) => k.endsWith('ah_2fa')), 'the half-finished sign-in is held in a cookie, not in the address');
    h.svc.db.run('UPDATE users SET totp_last_step = 0 WHERE email = ?', 'boss@acme.test');
    const wrong = await c.post('/api/auth/login/2fa', { code: '000000' });
    assert.equal(wrong.status, 401);
    const ok = await c.post('/api/auth/login/2fa', { code: totpCode(setup.body.secret) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await c.get('/api/auth/me')).body.user.email, 'boss@acme.test');
    assert.ok(![...c.jar.keys()].some((k) => k.endsWith('ah_2fa')), 'the ticket cookie is cleared');
    // leave the account as it was for the tests that follow
    h.svc.db.run('UPDATE users SET totp_last_step = 0 WHERE email = ?', 'boss@acme.test');
    const off = await c.post('/api/auth/2fa/disable', { code: totpCode(setup.body.secret) });
    assert.equal(off.status, 200, JSON.stringify(off.body));
  });

  it('disconnecting removes the app and pauses automations that depended on it', async () => {
    const agent = (await admin.client.get(admin.w('/agents'))).body.agents[0];
    const auto = await admin.client.post(admin.w('/automations'), { template: { key: 'gmail_triage', params: { connectionId: connId, agentId: agent.id } }, activate: true });
    assert.equal(auto.body.automation.status, 'active');
    const del = await admin.client.del(admin.w(`/apps/${connId}`));
    assert.equal(del.status, 200);
    assert.equal(del.body.pausedAutomations, 1);
    const a = (await admin.client.get(admin.w(`/automations/${auto.body.automation.id}`))).body.automation;
    assert.equal(a.status, 'paused');
    assert.ok(a.issues.length > 0);
  });
});

describe('Telegram: token connect, polling, webhook', () => {
  let connId = '';
  let agentId = '';

  it('connects with a pasted bot token and falls back to polling without public HTTPS', async () => {
    const bad = await admin.client.post(admin.w('/apps/telegram/token'), { fields: { accessToken: 'abc' } });
    assert.equal(bad.status, 400);
    const wrong = await admin.client.post(admin.w('/apps/telegram/token'), { fields: { accessToken: '999999999:AAHwrongTokenwrongTokenwrongToken1234' } });
    assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
    const ok = await admin.client.post(admin.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } });
    assert.equal(ok.status, 201);
    connId = ok.body.connection.id;
    assert.equal(ok.body.connection.accountName, '@acme_support_bot');
    assert.equal(ok.body.connection.meta.mode, 'polling');
    assert.match(ok.body.notice, /polling/i);
    assert.equal((await admin.client.post(admin.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } })).status, 201, 'reconnecting updates instead of duplicating');
    assert.equal(h.svc.connections.list(admin.wid).filter((c) => c.provider === 'telegram').length, 1);
  });

  it('AI employee answers Telegram customers (polling path)', async () => {
    agentId = (await admin.client.post(admin.w('/agents'), { name: 'Tara', title: 'Support', roleKey: 'customer_support', autonomy: 'auto' })).body.agent.id;
    await admin.client.put(admin.w(`/apps/${connId}/agents`), { agentIds: [agentId] });
    await admin.client.post(admin.w('/knowledge'), { name: 'Hours', content: 'Our studio is open Monday to Saturday, 10am to 6pm IST.' });
    await admin.client.post(admin.w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId: connId, agentId } }, activate: true });
    h.llm.reset();
    h.world.telegramUpdates.push(tgUpdate(1, 555, 'What are your studio hours?'));
    assert.equal(await poll(), 1);
    const sent = await h.waitFor(() => h.world.to('tg', 'sendMessage')[0], 'Telegram reply');
    assert.equal(sent.body.chat_id, '555');
    assert.match(sent.body.text, /Monday to Saturday/);
    // cursor advanced: the same update is not fetched twice
    await h.idle();
    assert.equal(await poll(), 0);
    assert.equal(h.world.to('tg', 'sendMessage').length, 1);
  });

  it('webhook mode verifies the secret token Telegram was told to send', async () => {
    h.svc.config.appUrl = 'https://app.example.test';
    const re = await admin.client.post(admin.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } });
    h.svc.config.appUrl = h.baseUrl;
    assert.equal(re.body.connection.meta.mode, 'webhook');
    const hook = h.world.to('tg', 'setWebhook').at(-1)!;
    assert.equal(hook.body.url, `https://app.example.test/webhooks/telegram/${connId}`);
    const secret = hook.body.secret_token as string;
    assert.ok(secret.length >= 20);

    const body = tgUpdate(2, 556, 'Hello from webhook');
    const wrong = await h.client().call('POST', `/webhooks/telegram/${connId}`, body, { 'x-telegram-bot-api-secret-token': 'nope' });
    assert.equal(wrong.status, 401);
    const missing = await h.client().call('POST', `/webhooks/telegram/${connId}`, body);
    assert.equal(missing.status, 401);
    const ok = await h.client().call('POST', `/webhooks/telegram/${connId}`, body, { 'x-telegram-bot-api-secret-token': secret });
    assert.equal(ok.status, 200);
    await h.waitFor(() => h.world.to('tg', 'sendMessage').some((c) => c.body.chat_id === '556'), 'reply to webhook customer');
    assert.equal((await h.client().call('POST', `/webhooks/telegram/conn_unknown`, body, { 'x-telegram-bot-api-secret-token': secret })).status, 404);
    // webhook mode switches polling off
    const before = h.world.to('tg', 'getUpdates').length;
    await poll();
    assert.equal(h.world.to('tg', 'getUpdates').length, before);
  });

  it('shows webhook health for the admin (what arrived and what was rejected)', async () => {
    const root = h.client();
    await root.post('/api/auth/login', { email: 'first@example.com', password: 'x' }); // not an admin: ignored
    const adminUser = admin; // first signup in this harness is the platform admin
    const view = await adminUser.client.get('/api/admin/platform');
    assert.equal(view.status, 200);
    const events = view.body.recentWebhookEvents;
    assert.ok(events.some((e: any) => e.provider === 'telegram' && e.ok === false), 'rejections are visible');
    assert.ok(events.some((e: any) => e.provider === 'telegram' && e.ok === true));
    assert.equal(view.body.webhooks.instagramCallbackUrl, `${h.baseUrl}/webhooks/instagram`);
  });
});

describe('Gmail: new emails start automations (polling)', () => {
  it('fires only for mail that arrives after the automation was turned on', async () => {
    h.svc.settings.set('google.client_id', 'cid');
    h.svc.settings.set('google.client_secret', 'csecret');
    const s = new URL((await admin.client.post(admin.w('/apps/gmail/oauth'), { returnTo: '/x' })).body.url).searchParams.get('state')!;
    await admin.client.raw('GET', `/api/oauth/callback/google?code=good&state=${s}`);
    const conn = h.svc.connections.list(admin.wid).find((c) => c.provider === 'gmail')!;
    const agent = (await admin.client.get(admin.w('/agents'))).body.agents.find((a: any) => a.name === 'Tara');
    await admin.client.put(admin.w(`/apps/${conn.id}/agents`), { agentIds: [agent.id] });
    h.world.gmailMessages = [gmailMessage('old1', { from: 'Old <old@x.com>', subject: 'Old mail', snippet: 'before', internalDate: Date.now() - 3_600_000 })];
    const auto = await admin.client.post(admin.w('/automations'), { template: { key: 'gmail_triage', params: { connectionId: conn.id, agentId: agent.id } }, activate: true });
    assert.equal(auto.status, 201);
    h.llm.reset();
    h.llm.script((req) => ({ text: 'Summary: customer asks about an order. Urgency: high. Next: reply today.' }));
    await poll(); // baseline: old mail never floods the team
    await h.idle();
    assert.equal((await admin.client.get(admin.w('/runs'))).body.runs.filter((r: any) => r.triggerType === 'trigger.app_event' && /Triage/.test(r.automationName)).length, 0);

    h.world.gmailMessages.push(gmailMessage('new1', { from: 'Asha <asha@example.com>', subject: 'Where is my order?', snippet: 'It has been a week…', internalDate: Date.now() + 5000 }));
    await poll();
    const run = await h.waitFor(async () => (await admin.client.get(admin.w('/runs'))).body.runs.find((r: any) => /Triage/.test(r.automationName) && r.status === 'succeeded'), 'triage run');
    const detail = (await admin.client.get(admin.w(`/runs/${run.id}`))).body.run;
    assert.equal(detail.trigger.subject, 'Where is my order?');
    const notes = (await admin.client.get(admin.w('/notifications'))).body.notifications;
    assert.ok(notes.some((n: any) => /Where is my order/.test(n.title) && /Urgency: high/.test(n.body)));
    await poll();
    await h.idle();
    assert.equal((await admin.client.get(admin.w('/runs'))).body.runs.filter((r: any) => /Triage/.test(r.automationName)).length, 1, 'same email is never processed twice');
  });
});
