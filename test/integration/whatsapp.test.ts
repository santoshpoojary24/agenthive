import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Harness, type Client } from '../helpers/harness.ts';
import { WA_PHONE_ID, WA_TOKEN, WA_WABA_ID } from '../fakes/world.ts';
import { parseWhatsAppWebhook } from '../../server/connectors/whatsapp.ts';
import { parseInstagramWebhook } from '../../server/connectors/instagram.ts';

const waBody = (messages: any[], phoneId = WA_PHONE_ID) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: phoneId }, contacts: [{ profile: { name: 'Ravi' }, wa_id: '919811122233' }], messages } }] }],
});
const text = (id: string, body: string) => ({ from: '919811122233', id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } });
const waSends = (h: Harness) => h.world.to('fb', /\/messages$/).filter((r) => r.method === 'POST');

describe('WhatsApp message parsing keeps every kind of message', () => {
  it('turns photos, voice notes, documents, locations and stickers into readable Inbox lines, and ignores reactions', () => {
    const base = { from: '919811122233', timestamp: '1700000000' };
    const out = parseWhatsAppWebhook(
      waBody([
        { ...base, id: 'w1', type: 'image', image: { id: 'media1', mime_type: 'image/jpeg', caption: 'Is this one in stock?' } },
        { ...base, id: 'w2', type: 'audio', audio: { id: 'media2', mime_type: 'audio/ogg; codecs=opus', voice: true } },
        { ...base, id: 'w3', type: 'document', document: { id: 'media3', filename: 'invoice.pdf' } },
        { ...base, id: 'w4', type: 'location', location: { latitude: 12.97, longitude: 77.59, name: 'Indiranagar' } },
        { ...base, id: 'w5', type: 'sticker', sticker: { id: 'media5' } },
        { ...base, id: 'w6', type: 'reaction', reaction: { message_id: 'w1', emoji: '👍' } },
        { ...base, id: 'w7', type: 'interactive', interactive: { button_reply: { id: 'b1', title: 'Yes, ship it' } } },
        { ...base, id: 'w8', type: 'text', text: { body: 'hello' } },
      ]),
    );
    const lines = out[0]!.events.map((e) => e.text);
    assert.deepEqual(lines, [
      '[Customer sent a photo] Is this one in stock?',
      '[Customer sent a voice message]',
      '[Customer sent a document: invoice.pdf]',
      '[Customer shared a location: Indiranagar]',
      '[Customer sent a sticker]',
      'Yes, ship it',
      'hello',
    ]);
    const voice = out[0]!.events[1]!.payload.attachments as any[];
    assert.equal(voice[0].id, 'media2');
    assert.equal(voice[0].voice, true);
  });

  it('reads Instagram messages whether Meta puts them in "messaging" or in "changes"', () => {
    const viaMessaging = parseInstagramWebhook({ object: 'instagram', entry: [{ id: '111', messaging: [{ sender: { id: '222' }, recipient: { id: '111' }, timestamp: 1700000000000, message: { mid: 'm1', text: 'hi' } }] }] });
    const viaChanges = parseInstagramWebhook({ object: 'instagram', entry: [{ id: '111', changes: [{ field: 'messages', value: { sender: { id: '222' }, recipient: { id: '111' }, timestamp: 1700000000000, message: { mid: 'm2', text: 'hello' } } }] }] });
    assert.equal(viaMessaging[0]!.events[0]!.text, 'hi');
    assert.equal(viaChanges[0]!.events[0]!.text, 'hello');
  });
});

describe('WhatsApp: connect, explain what is missing, receive, reply', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let connectionId: string;

  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
  });
  after(async () => h.close());

  it('rejects wrong details with a message that says what to fix', async () => {
    const badNumber = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: 'asha@acme.test', accessToken: WA_TOKEN } });
    assert.equal(badNumber.status, 400);
    assert.match(badNumber.body.error.message, /phone number ID/i);
    const badToken = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: 'nope' } });
    assert.ok([400, 401].includes(badToken.status), String(badToken.status));
    assert.match(badToken.body.error.message, /token/i);
    const badWaba = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN, wabaId: '+91 98765' } });
    assert.equal(badWaba.status, 400);
    assert.match(badWaba.body.error.message, /Business Account ID/);
  });

  it('connects, and subscribes the Meta app to the WhatsApp Business Account so messages are sent here', async () => {
    const ok = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN, wabaId: WA_WABA_ID } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    connectionId = ok.body.connection.id;
    assert.equal(ok.body.connection.status, 'connected');
    assert.match(ok.body.connection.accountName, /Acme Candles/);
    assert.equal(h.world.waSubscribed, true);
    assert.ok(h.world.to('fb', `/${WA_WABA_ID}/subscribed_apps`).some((r) => r.method === 'POST'));
    assert.ok(!JSON.stringify(ok.body).includes(WA_TOKEN));
  });

  it('"Test the connection" explains the delivery path step by step, and says plainly that localhost cannot receive WhatsApp', async () => {
    const r = await c.post(w(`/apps/${connectionId}/check`));
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.body.steps.map((s: any) => [s.key, s]));
    assert.equal(by.account.status, 'ok');
    assert.equal(by.subscription.status, 'ok');
    // the test server is http://127.0.0.1: Meta cannot call that
    assert.equal(by.address.status, 'fail');
    assert.match(by.address.detail, /only works on this computer|https/);
    assert.match(by.address.fix, /APP_URL/);
    assert.equal(by.secret.status, 'ok');
    assert.equal(by.webhook.status, 'warn');
    assert.match(by.webhook.fix, /Verify token/);
    assert.equal(r.body.ok, false);
  });

  it('with a public https address that answers, the address check passes', async () => {
    h.config.appUrl = 'https://agents.example.test';
    // the "internet" is this test server
    h.svc.connections.selfFetch = ((input: any, init: any) => fetch(String(input).replace('https://agents.example.test', h.baseUrl), init)) as typeof fetch;
    const r = await c.post(w(`/apps/${connectionId}/check`));
    const by = Object.fromEntries(r.body.steps.map((s: any) => [s.key, s]));
    assert.equal(by.address.status, 'ok', JSON.stringify(by.address));
    assert.match(by.address.detail, /agents\.example\.test\/webhooks\/whatsapp/);
  });

  it('the Inbox channel strip says WhatsApp is ready for its first message', async () => {
    const r = await c.get(w('/inbox/channels'));
    assert.equal(r.status, 200);
    const wa = r.body.channels.find((x: any) => x.provider === 'whatsapp');
    assert.equal(wa.state, 'waiting');
    assert.equal(wa.mode, 'webhook');
  });

  it('answers a customer WhatsApp message with the AI employee and shows it in the Inbox', async () => {
    const tpls = (await c.get(w('/agent-templates'))).body.templates;
    const support = tpls.find((t: any) => t.key === 'customer_support');
    const agentId = (await c.post(w('/agents'), { name: 'Maya', title: support.title, roleKey: support.key, autonomy: 'auto' })).body.agent.id;
    await c.put(w(`/apps/${connectionId}/agents`), { agentIds: [agentId] });
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'Shipping policy: we ship across India including Bangalore in 3-5 working days.' });
    const auto = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: true });
    assert.equal(auto.status, 201, JSON.stringify(auto.body));

    h.llm.reset();
    const raw = JSON.stringify(waBody([text('wamid.in1', 'Do you ship to Bangalore?')]));
    const res = await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(res.status, 200);
    const sent = await h.waitFor(() => waSends(h)[0], 'the reply to reach WhatsApp');
    assert.equal(sent.body.to, '919811122233');
    assert.match(sent.body.text.body, /3-5 working days/);
    await h.idle();
    const list = (await c.get(w('/inbox'))).body.conversations;
    assert.equal(list.length, 1);
    assert.equal(list[0].channel, 'whatsapp');
    assert.equal(list[0].contactName, 'Ravi');
    const wa = (await c.get(w('/inbox/channels'))).body.channels.find((x: any) => x.provider === 'whatsapp');
    assert.equal(wa.state, 'receiving');
  });

  it('keeps a photo with a caption and a voice note in the Inbox instead of dropping them', async () => {
    const raw = JSON.stringify(
      waBody([
        { from: '919811122233', id: 'wamid.in2', timestamp: String(Math.floor(Date.now() / 1000)), type: 'image', image: { id: 'm1', mime_type: 'image/jpeg', caption: 'Do you have this scent?' } },
        { from: '919811122233', id: 'wamid.in3', timestamp: String(Math.floor(Date.now() / 1000)), type: 'audio', audio: { id: 'm2', mime_type: 'audio/ogg', voice: true } },
      ]),
    );
    await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    await h.idle();
    const id = (await c.get(w('/inbox'))).body.conversations[0].id;
    const msgs = (await c.get(w(`/inbox/${id}`))).body.messages.filter((m: any) => m.direction === 'in').map((m: any) => m.text);
    assert.ok(msgs.includes('[Customer sent a photo] Do you have this scent?'));
    assert.ok(msgs.includes('[Customer sent a voice message]'));
  });
});

describe('WhatsApp: when messages are refused, the Inbox says why', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let connectionId: string;

  before(async () => {
    h = await createHarness({ overrides: { platform: {} } }); // no Meta app secret anywhere
    ({ client: c, w } = await h.workspace());
    const ok = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN } }); // no business account id either
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    connectionId = ok.body.connection.id;
    assert.match(ok.body.notice ?? ok.body.connection.meta?.notice ?? '', /Business Account ID/);
  });
  after(async () => h.close());

  it('tells the owner right after connecting that two things are missing', async () => {
    const wa = (await c.get(w('/inbox/channels'))).body.channels[0];
    assert.equal(wa.state, 'problem');
    assert.match(wa.headline + wa.detail, /secret/i);
  });

  it('records a refused delivery and shows the reason, then the Inbox strip and the checklist both point at the app secret', async () => {
    const raw = JSON.stringify(waBody([text('wamid.x1', 'hello?')]));
    const res = await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(res.status, 401);
    await h.idle();
    assert.equal((await c.get(w('/inbox'))).body.conversations.length, 0);

    const strip = (await c.get(w('/inbox/channels'))).body.channels[0];
    assert.equal(strip.state, 'problem');
    assert.match(strip.detail, /app secret/i);

    const check = await c.post(w(`/apps/${connectionId}/check`));
    const by = Object.fromEntries(check.body.steps.map((s: any) => [s.key, s]));
    assert.equal(by.secret.status, 'fail');
    assert.equal(by.subscription.status, 'warn');
    assert.equal(by.webhook.status, 'fail');
    assert.match(by.webhook.detail, /refused/);
  });

  it('once the secret is saved and Meta signs correctly, the same message arrives', async () => {
    h.svc.settings.set('meta.app_secret', 'meta-app-secret-for-tests-0123456789');
    const raw = JSON.stringify(waBody([text('wamid.x2', 'hello again')]));
    const res = await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(res.status, 200);
    await h.idle();
    const list = (await c.get(w('/inbox'))).body.conversations;
    assert.equal(list.length, 1);
    assert.equal(list[0].lastPreview, 'hello again');
  });

  it('a message for a phone number that is not connected here is reported, not silently dropped', async () => {
    const raw = JSON.stringify(waBody([text('wamid.x3', 'wrong number')], '999999999999'));
    const res = await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    assert.equal(res.status, 200);
    const events = h.svc.webhooks.recentEvents(5);
    assert.match(events[0]!.detail ?? '', /not connected here/);
    assert.equal(events[0]!.ok, false);
  });

  it('keeps WhatsApp Business Account ID visible upfront and auto-subscribes when only Meta 1P DevX app is listed', async () => {
    const appsRes = await c.get(w('/apps'));
    const waDef = appsRes.body.catalog.find((a: any) => a.key === 'whatsapp');
    const wabaField = waDef.connect.token.fields.find((f: any) => f.key === 'wabaId');
    assert.equal(wabaField.prominent, true);

    h.svc.settings.set('meta.app_id', '1150725930657514');
    // Simulate Meta having only WA DevX Webhook Events 1P App (2202427980234937) and prior connect rate-limited
    h.world.waSubscribedApps = [{ id: '2202427980234937', name: 'WA DevX Webhook Events 1P App' }];
    const conn = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN, wabaId: WA_WABA_ID } });
    assert.equal(conn.status, 201, JSON.stringify(conn.body));
    const cid = conn.body.connection.id;
    // Reset wabaSubscribed and remove our app to prove diagnose heals it cleanly
    h.world.waSubscribedApps = [{ id: '2202427980234937', name: 'WA DevX Webhook Events 1P App' }];
    h.svc.connections.setMeta(cid, { wabaSubscribed: false });

    const check = await c.post(w(`/apps/${cid}/check`));
    assert.equal(check.status, 200);
    const by = Object.fromEntries(check.body.steps.map((s: any) => [s.key, s]));
    assert.equal(by.subscription.status, 'ok');
    assert.ok(h.world.waSubscribedApps.some((a) => a.id === '1150725930657514'));
    assert.equal(JSON.parse(h.svc.connections.rowById(cid)!.meta_json).wabaSubscribed, true);
  });
});
