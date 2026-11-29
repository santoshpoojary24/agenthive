import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, metaSignature, type Client, type Harness } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN, WA_PHONE_ID, WA_TOKEN, WA_WABA_ID } from '../fakes/world.ts';

/**
 * A workflow listens to ONE app. An Instagram auto-reply must never start answering WhatsApp customers (or the other way
 * round), also not when its connection was removed and added again.
 */
let h: Harness;
let c: Client;
let wid: string;
let w: (p: string) => string;
let igConn: string;
let waConn: string;
let agentId: string;
let igFlow: string;
let waFlow: string;
let n = 0;

const raw = (path: string, body: unknown, signed = true) => {
  const text = JSON.stringify(body);
  return c.raw('POST', path, text, { 'content-type': 'application/json', ...(signed ? { 'x-hub-signature-256': metaSignature(text) } : {}) });
};
const igDm = (from: string, text: string) =>
  raw('/webhooks/instagram', { object: 'instagram', entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid: `mid.ar${++n}`, text } }] }] });
/** Every call is a new customer, so a chat already handed to a person cannot hide whether a workflow started. */
const waMsg = (text: string) => {
  const wa = `9198111${String(++n).padStart(5, '0')}`;
  return raw('/webhooks/whatsapp', {
    object: 'whatsapp_business_account',
    entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: WA_PHONE_ID }, contacts: [{ profile: { name: 'Ravi' }, wa_id: wa }], messages: [{ from: wa, id: `wamid.ar${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }],
  });
};
const runs = (automationId: string) => h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE automation_id = ?', automationId)!.n;
const igSends = () => h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST').length;
const waSends = () => h.world.to('fb', /\/messages$/).filter((r) => r.method === 'POST').length;
const makeFlow = async (connectionId: string) => {
  const r = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.automation.id as string;
};

describe('a workflow only answers on the app it was made for', () => {
  before(async () => {
    h = await createHarness();
    ({ client: c, wid, w } = await h.workspace());
    igConn = (await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } })).body.connection.id;
    waConn = (await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN, wabaId: WA_WABA_ID } })).body.connection.id;
    const tpl = (await c.get(w('/agent-templates'))).body.templates.find((t: any) => t.key === 'customer_support');
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: tpl.title, roleKey: tpl.key, autonomy: 'auto' })).body.agent.id;
    await c.put(w(`/apps/${igConn}/agents`), { agentIds: [agentId] });
    await c.put(w(`/apps/${waConn}/agents`), { agentIds: [agentId] });
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'We ship across India in 3-5 working days.' });
    igFlow = await makeFlow(igConn);
  });
  after(async () => h.close());

  it('an Instagram workflow does not start on a WhatsApp message', async () => {
    h.llm.reset();
    assert.equal((await waMsg('Do you ship to Pune?')).status, 200);
    await h.idle();
    assert.equal(runs(igFlow), 0, 'the Instagram workflow stayed out of it');
    assert.equal(waSends(), 0, 'nothing was sent to the WhatsApp customer');
    const conv = ((await c.get(w('/inbox'))).body.conversations as any[]).find((x) => x.channel === 'whatsapp');
    assert.ok(conv, 'the message is still kept in the Inbox');
    const detail = (await c.get(w(`/inbox/${conv.id}`))).body.conversation;
    assert.match(detail.routingNote, /no workflow listens for WhatsApp/i);
  });

  it('each app starts only its own workflow', async () => {
    waFlow = await makeFlow(waConn);
    h.llm.reset();
    const igBefore = runs(igFlow);
    await waMsg('And to Mumbai?');
    await h.idle();
    assert.equal(runs(waFlow), 1);
    assert.equal(runs(igFlow), igBefore, 'Instagram workflow untouched by a WhatsApp message');
    await igDm('IG_X', 'Do you ship to Pune?');
    await h.idle();
    assert.equal(runs(igFlow), igBefore + 1);
    assert.equal(runs(waFlow), 1, 'WhatsApp workflow untouched by an Instagram message');
  });

  it('Instagram removed and connected again: its workflow follows Instagram, and still ignores WhatsApp', async () => {
    const gone = await c.del(w(`/apps/${igConn}`));
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    const stamped = JSON.parse(h.svc.db.get<{ trigger_config_json: string }>('SELECT trigger_config_json FROM automations WHERE id = ?', igFlow)!.trigger_config_json);
    assert.equal(stamped.connectionProvider, 'instagram', 'the workflow remembers which app it listened to');
    igConn = (await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } })).body.connection.id;
    await c.put(w(`/apps/${igConn}/agents`), { agentIds: [agentId] });
    h.svc.db.run(`UPDATE automations SET status = 'active' WHERE id = ?`, igFlow); // disconnecting paused it; the owner turns it back on
    h.llm.reset();
    const before = { ig: runs(igFlow), wa: runs(waFlow) };
    await igDm('IG_Y', 'Hello again');
    await h.idle();
    assert.equal(runs(igFlow), before.ig + 1, 'it follows the new Instagram connection');
    await waMsg('Still there?');
    await h.idle();
    assert.equal(runs(igFlow), before.ig + 1, 'but it does not start for WhatsApp');
    assert.equal(runs(waFlow), before.wa + 1);
  });

  it('a removed connection of unknown app is not guessed when two apps are connected', async () => {
    h.svc.db.run(`UPDATE automations SET trigger_config_json = ? WHERE id = ?`, JSON.stringify({ connectionId: 'con_gone', event: 'message', contains: '' }), igFlow);
    const before = { ig: runs(igFlow), wa: runs(waFlow) };
    await igDm('IG_Z', 'Anyone?');
    await waMsg('Anyone there?');
    await h.idle();
    assert.equal(runs(igFlow), before.ig, 'not started by either app: it could be for either');
    assert.equal(runs(waFlow), before.wa + 1);
    assert.ok(wid);
  });
});
