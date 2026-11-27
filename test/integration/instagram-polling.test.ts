import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Harness, type Client } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_FB_ACCOUNT_ID, IG_FB_OTHER_PAGE_ID, IG_FB_PAGE_ID, IG_FB_PAGE_TOKEN, IG_FB_USER_TOKEN, IG_TOKEN, IG_UNIFIED_ACCOUNT_ID, IG_UNIFIED_TOKEN } from '../fakes/world.ts';
import { messagesToEvents } from '../../server/connectors/instagram.ts';

let h: Harness;
let c: Client;
let w: (p: string) => string;
let connectionId: string;

const igSends = () => h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST');
const ASHA = { id: 'IGSID_ASHA', username: 'asha_rao' };
const ME = { id: IG_ACCOUNT_ID, username: 'acme_candles' };

/** The poller throttles itself with the real clock; rewind that so each test step can poll right away. */
const pollNow = async () => {
  const meta = h.svc.connections.rowById(connectionId)?.meta_json ? JSON.parse(h.svc.connections.rowById(connectionId)!.meta_json as string) : {};
  if (meta.pollCursor) {
    const cur = JSON.parse(meta.pollCursor);
    h.svc.connections.setMeta(connectionId, { pollCursor: JSON.stringify({ ...cur, lastCall: 0, backoffUntil: undefined }) });
  }
  return h.svc.scheduler.pollOne(connectionId);
};

describe('Instagram without any webhook: AgentHive fetches the messages itself', () => {
  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    // An old chat that exists before the account is connected must never be answered.
    h.world.igMessage('conv_old', { id: 'IGSID_OLD', username: 'old_friend' }, 'hello from last month', new Date(Date.now() - 3 * 86_400_000));
    const ok = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    connectionId = ok.body.connection.id;
    const tpls = (await c.get(w('/agent-templates'))).body.templates;
    const support = tpls.find((t: any) => t.key === 'customer_support');
    const agent = (await c.post(w('/agents'), { name: 'Maya', title: support.title, roleKey: support.key, autonomy: 'auto' })).body.agent;
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'Shipping policy: we ship across India including Bangalore in 3-5 working days.' });
    const auto = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId: agent.id } }, activate: true });
    assert.equal(auto.status, 201, JSON.stringify(auto.body));
  });
  after(async () => h.close());

  it('connects cleanly without asking for any webhook setup', async () => {
    const apps = (await c.get(w('/apps'))).body;
    const conn = apps.connections.find((x: any) => x.id === connectionId);
    assert.ok(conn);
    assert.equal(conn.status, 'connected');
    assert.doesNotMatch(String(conn.meta.notice ?? ''), /could not|failed|error/i);
  });

  it('does not answer chats that were already there before connecting', async () => {
    await pollNow();
    await h.idle();
    assert.equal(igSends().length, 0);
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 0);
  });

  it('REPLIES to a new DM that arrives with no webhook at all', async () => {
    h.llm.reset();
    h.world.igMessage('conv_asha', ASHA, 'Hi! Do you ship to Bangalore and how long does it take?');
    const handled = await pollNow();
    assert.equal(handled, 1);
    const sent = await h.waitFor(() => igSends()[0], 'a reply sent through Instagram');
    assert.equal(sent.body.recipient.id, 'IGSID_ASHA');
    assert.match(sent.body.message.text, /3-5 working days/);
    await h.idle();
    const conv = (await c.get(w('/inbox'))).body.conversations[0];
    assert.equal(conv.contactExternalId, 'IGSID_ASHA');
    const msgs = (await c.get(w(`/inbox/${conv.id}`))).body.messages;
    assert.deepEqual(msgs.map((m: any) => [m.direction, m.sender]), [['in', 'customer'], ['out', 'agent']]);
  });

  it('never delivers the same message twice, and ignores the account’s own replies', async () => {
    // our own reply shows up in Instagram's conversation too
    h.world.igMessage('conv_asha', ME, 'Happy to help! We ship in 3-5 working days.');
    const before = igSends().length;
    assert.equal(await pollNow(), 0);
    assert.equal(await pollNow(), 0);
    await h.idle();
    assert.equal(igSends().length, before);
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 1);
  });

  it('picks up a second message and a second customer', async () => {
    h.llm.reset();
    h.world.igMessage('conv_asha', ASHA, 'And do you ship to Bangalore on weekends?', new Date(Date.now() + 1000));
    h.world.igMessage('conv_ravi', { id: 'IGSID_RAVI', username: 'ravi_k' }, 'Do you ship to Bangalore?', new Date(Date.now() + 2000));
    assert.equal(await pollNow(), 2);
    await h.waitFor(() => igSends().length >= 3, 'both replies');
    await h.idle();
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 2);
  });

  it('works when Instagram only returns message ids', async () => {
    h.world.igIdsOnly = true;
    h.llm.reset();
    h.world.igMessage('conv_neha', { id: 'IGSID_NEHA', username: 'neha' }, 'Do you ship to Bangalore?', new Date(Date.now() + 3000));
    assert.equal(await pollNow(), 1);
    h.world.igIdsOnly = false;
    await h.idle();
    assert.ok((await c.get(w('/inbox'))).body.conversations.some((x: any) => x.contactExternalId === 'IGSID_NEHA'));
  });

  it('turns an attachment-only message into a readable note', () => {
    const { events } = messagesToEvents(IG_ACCOUNT_ID, [{ id: 'm1', created_time: new Date(5000).toISOString(), from: { id: 'X' }, message: '' }], 0);
    assert.match(events[0].text ?? '', /attachment/i);
  });

  it('does not double-reply when a webhook delivers a message polling then also sees', async () => {
    h.llm.reset();
    const at = new Date(Date.now() + 4000);
    const text = 'Quick one: do you ship to Bangalore?';
    const body = { object: 'instagram', entry: [{ id: IG_ACCOUNT_ID, time: at.getTime(), messaging: [{ sender: { id: 'IGSID_MEERA' }, recipient: { id: IG_ACCOUNT_ID }, timestamp: at.getTime(), message: { mid: 'mid.webhook.meera', text } }] }] };
    const raw = JSON.stringify(body);
    const res = await c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(res.status, 200);
    await h.idle();
    const sendsAfterWebhook = igSends().length;
    // the same message, but under Instagram's own id, appears in the conversations feed
    h.world.igMessage('conv_meera', { id: 'IGSID_MEERA', username: 'meera' }, text, at);
    // polling stays quiet while the webhook is alive…
    assert.equal(await pollNow(), 0);
    // …and even if it had not, the twin check recognises it as the same message
    h.svc.connections.setMeta(connectionId, { lastWebhookAt: 0, pollCursor: JSON.stringify({ since: at.getTime() - 1000, lastCall: 0, lastActivity: 0 }) });
    await pollNow();
    await h.idle();
    assert.equal(igSends().length, sendsAfterWebhook);
    const convs = (await c.get(w('/inbox'))).body.conversations.filter((x: any) => x.contactExternalId === 'IGSID_MEERA');
    assert.equal(convs.length, 1);
    assert.equal((await c.get(w(`/inbox/${convs[0].id}`))).body.messages.filter((m: any) => m.direction === 'in').length, 1);
  });

  it('backs off quietly when Instagram rate-limits, doubles cooldown on repeat hits, and clears on webhook delivery', async () => {
    h.world.igFailConversations = { code: 4, status: 429, message: 'Application request limit reached' };
    await pollNow();
    const meta1 = JSON.parse(h.svc.connections.rowById(connectionId)!.meta_json as string);
    assert.match(String(meta1.pollError ?? ''), /limit|slow|busy|too many/i);
    const cur1 = JSON.parse(meta1.pollCursor);
    assert.equal(cur1.rateLimitHits, 1);
    assert.ok(cur1.backoffUntil > Date.now() + 14 * 60_000, 'first rate limit waits ~15m');

    await pollNow();
    const meta2 = JSON.parse(h.svc.connections.rowById(connectionId)!.meta_json as string);
    const cur2 = JSON.parse(meta2.pollCursor);
    assert.equal(cur2.rateLimitHits, 2);
    assert.ok(cur2.backoffUntil > Date.now() + 29 * 60_000, 'second consecutive rate limit doubles to ~30m');

    const raw = JSON.stringify({
      object: 'instagram',
      entry: [{ id: IG_ACCOUNT_ID, messaging: [{ sender: { id: 'IGSID_RL' }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid: 'mid.rl.clear', text: 'Webhook clears error' } }] }],
    });
    const wh = await c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(wh.status, 200);
    const meta3 = JSON.parse(h.svc.connections.rowById(connectionId)!.meta_json as string);
    assert.equal(meta3.pollError, null);
    h.world.igFailConversations = null;
  });

  it('connection check explains what works and how messages arrive', async () => {
    const r = await c.post(w(`/apps/${connectionId}/check`));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true, r.body.note);
    const keys = r.body.steps.map((s: any) => s.key);
    for (const k of ['account', 'messages', 'subscription', 'delivery', 'window', 'received']) assert.ok(keys.includes(k), `missing step ${k}`);
    assert.ok(r.body.steps.every((s: any) => s.status !== 'fail'));
    assert.match(r.body.steps.find((s: any) => s.key === 'delivery').detail, /checks Instagram|webhook/i);
  });

  it('connects an EAA Facebook User token through its linked Page and handles Instagram webhooks', async () => {
    h.world.igFacebookMultiplePages = true;
    const ambiguous = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_FB_USER_TOKEN } });
    h.world.igFacebookMultiplePages = false;
    assert.equal(ambiguous.status, 400);
    assert.match(ambiguous.body.error.message, new RegExp(IG_FB_OTHER_PAGE_ID));

    const connected = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_FB_USER_TOKEN, pageId: IG_FB_PAGE_ID } });
    assert.equal(connected.status, 201, JSON.stringify(connected.body));
    const fbConnectionId = connected.body.connection.id as string;
    assert.equal(connected.body.connection.accountName, '@acme_facebook_candles');
    assert.equal(connected.body.connection.meta.facebookPageId, IG_FB_PAGE_ID);

    const row = h.svc.connections.rowById(fbConnectionId)!;
    const credentials = h.svc.connections.credentials(row);
    assert.equal(credentials.accessToken, IG_FB_PAGE_TOKEN);
    assert.notEqual(credentials.accessToken, IG_FB_USER_TOKEN);
    assert.ok(!JSON.stringify(connected.body).includes(IG_FB_PAGE_TOKEN));
    assert.ok(h.world.igFacebookLoginSubscribed);

    h.world.igMessage('conv_facebook_login', { id: 'IGSID_FB', username: 'facebook_login_customer' }, 'Hello from the Facebook Login route', new Date(Date.now() + 1000));
    assert.equal(await h.svc.scheduler.pollOne(fbConnectionId), 1);
    assert.ok(h.world.to('fb', `/${IG_FB_PAGE_ID}/conversations`).length > 0);

    const payload = {
      object: 'instagram',
      entry: [{
        id: IG_FB_ACCOUNT_ID,
        messaging: [{
          sender: { id: 'IGSID_PAGE_WEBHOOK' },
          recipient: { id: IG_FB_ACCOUNT_ID },
          timestamp: Date.now(),
          message: { mid: 'mid.facebook.login.webhook', text: 'Hello by Instagram webhook' },
        }],
      }],
    };
    const raw = JSON.stringify(payload);
    const webhook = await c.raw('POST', '/webhooks/instagram', raw, {
      'content-type': 'application/json',
      'x-hub-signature-256': metaSignature(raw),
    });
    assert.equal(webhook.status, 200);
    assert.ok((await c.get(w('/inbox'))).body.conversations.some((conv: any) => conv.contactExternalId === 'IGSID_PAGE_WEBHOOK'));

    await h.svc.connections.runAction(fbConnectionId, 'send_dm', { recipient_id: 'IGSID_FB', text: 'Reply using the Page token' });
    assert.ok(h.world.to('fb', `/${IG_FB_ACCOUNT_ID}/messages`).some((request) => request.method === 'POST' && request.headers.authorization === `Bearer ${IG_FB_PAGE_TOKEN}`));
  });

  it('connection check says exactly what to fix when messaging permission is missing', async () => {
    h.world.igFailConversations = { code: 10, status: 400, message: '(#10) Application does not have permission for this action' };
    const r = await c.post(w(`/apps/${connectionId}/check`));
    assert.equal(r.body.ok, false);
    const step = r.body.steps.find((s: any) => s.key === 'messages');
    assert.equal(step.status, 'fail');
    assert.match(step.fix, /Manage messages|Allow access to messages/i);
    h.world.igFailConversations = null;
  });

  it('rejects an email or invalid Facebook token pasted as the access token', async () => {
    const email = await c.post(w('/apps/instagram/token'), { fields: { accessToken: 'me@example.com' } });
    assert.equal(email.status, 400);
    assert.match(email.body.error.message, /not look like an access token|email/i);
    const fb = await c.post(w('/apps/instagram/token'), { fields: { accessToken: 'EAAQ_invalid_user_token' } });
    assert.equal(fb.status, 400);
    assert.match(fb.body.error.message, /rejected those credentials/i);
  });
});

describe('Server settings: catches the usual paste mistakes', () => {
  let hh: Harness;
  before(async () => {
    hh = await createHarness();
  });
  after(async () => hh.close());
  it('refuses an email in the Instagram app ID box, with a message that says what to paste instead', async () => {
    const { client } = await hh.workspace();
    const bad = await client.put('/api/admin/platform', { values: { 'meta.app_id': 'santoshpoojary2004@gmail.com' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /email/i);
    const letters = await client.put('/api/admin/platform', { values: { 'meta.app_id': 'abc123' } });
    assert.equal(letters.status, 400);
    assert.match(letters.body.error.message, /number/i);
    const ok = await client.put('/api/admin/platform', { values: { 'meta.app_id': '1234567890123456', 'meta.app_secret': 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'meta.config_id': '2343773299718655' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('supports Meta Instagram API Unified Login OAuth (config_id) and BISU assigned_instagram_accounts tokens', async () => {
    const h2 = await createHarness();
    try {
      const { client, wid, w } = await h2.workspace();
      const saved = await client.put('/api/admin/platform', {
        values: {
          'meta.app_id': '1150725930657514',
          'meta.app_secret': 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
          'meta.config_id': '2343773299718655',
        },
      });
      assert.equal(saved.status, 200);

      const start = await client.post(w('/apps/instagram/oauth'), { returnTo: `/w/${wid}/apps` });
      assert.equal(start.status, 200, JSON.stringify(start.body));
      const authUrl = new URL(start.body.url);
      assert.equal(authUrl.pathname, '/fbauth/dialog/oauth');
      assert.equal(authUrl.searchParams.get('client_id'), '1150725930657514');
      assert.equal(authUrl.searchParams.get('config_id'), '2343773299718655');
      assert.equal(authUrl.searchParams.get('override_default_response_type'), 'true');
      assert.equal(authUrl.searchParams.get('prompt'), 'login');
      assert.equal(authUrl.searchParams.get('redirect_uri'), `${h2.baseUrl}/api/oauth/callback/meta`);

      const state = authUrl.searchParams.get('state')!;
      const cb = await client.raw('GET', `/api/oauth/callback/meta?code=unified_good&state=${encodeURIComponent(state)}`);
      assert.equal(cb.status, 302);
      assert.match(cb.headers.get('location')!, /connected=instagram/);

      const apps = await client.get(w('/apps'));
      const conn = apps.body.connections.find((x: any) => x.provider === 'instagram');
      assert.ok(conn);
      assert.equal(conn.accountId, IG_UNIFIED_ACCOUNT_ID);
      assert.equal(conn.accountName, '@acme_unified_ig');

      const check = await client.post(w(`/apps/${conn.id}/check`));
      assert.equal(check.status, 200);
      assert.equal(check.body.ok, true, JSON.stringify(check.body));

      h2.world.igMessage('conv_unified_login', { id: 'IGSID_UNI', username: 'unified_customer' }, 'Hello via Unified Login', new Date(Date.now() + 1000));
      assert.equal(await h2.svc.scheduler.pollOne(conn.id), 1);
      assert.ok(h2.world.to('fb', `/${IG_UNIFIED_ACCOUNT_ID}/conversations`).length > 0);

      await h2.svc.connections.runAction(conn.id, 'send_dm', { recipient_id: 'IGSID_UNI', text: 'Reply via Unified Login' });
      assert.ok(h2.world.to('fb', `/${IG_UNIFIED_ACCOUNT_ID}/messages`).some((r) => r.method === 'POST' && r.headers.authorization === `Bearer ${IG_UNIFIED_TOKEN}`));
    } finally {
      await h2.close();
    }
  });
});
