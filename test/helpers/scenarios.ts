import { metaSignature, type Client, type Harness } from './harness.ts';
import { WA_PHONE_ID, WA_TOKEN, WA_WABA_ID } from '../fakes/world.ts';

/** A workspace with WhatsApp connected, a support employee that answers automatically (or not), and a way to receive customer messages. */
export async function whatsappShop(h: Harness, opts: { autoReply?: boolean; knowledge?: string; email?: string } = {}) {
  const { client: c, wid, w, user } = await h.workspace({ email: opts.email });
  const conn = await c.post(w('/apps/whatsapp/token'), { fields: { phoneNumberId: WA_PHONE_ID, accessToken: WA_TOKEN, wabaId: WA_WABA_ID } });
  if (conn.status !== 201) throw new Error(`whatsapp connect failed: ${JSON.stringify(conn.body)}`);
  const connectionId: string = conn.body.connection.id;
  const tpls = (await c.get(w('/agent-templates'))).body.templates;
  const support = tpls.find((t: any) => t.key === 'customer_support');
  const agentId: string = (await c.post(w('/agents'), { name: 'Maya', title: support.title, roleKey: support.key, autonomy: 'auto' })).body.agent.id;
  await c.put(w(`/apps/${connectionId}/agents`), { agentIds: [agentId] });
  if (opts.knowledge) await c.post(w('/knowledge'), { name: 'Shop facts', content: opts.knowledge });
  if (opts.autoReply !== false) {
    const auto = await c.post(w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId, agentId } }, activate: true });
    if (auto.status !== 201) throw new Error(`automation failed: ${JSON.stringify(auto.body)}`);
  }
  let n = 0;
  /** A customer writes on WhatsApp. */
  const incoming = async (text: string, o: { from?: string; name?: string } = {}) => {
    const from = o.from ?? '919811122233';
    const body = {
      object: 'whatsapp_business_account',
      entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: WA_PHONE_ID }, contacts: [{ profile: { name: o.name ?? 'Ravi' }, wa_id: from }], messages: [{ from, id: `wamid.t${Date.now()}_${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }],
    };
    const raw = JSON.stringify(body);
    const res = await c.raw('POST', '/webhooks/whatsapp', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    if (res.status !== 200) throw new Error(`webhook rejected: ${res.status}`);
    await h.idle();
  };
  const conversations = async () => (await c.get(w('/inbox'))).body.conversations as any[];
  const sends = () => h.world.to('fb', /\/messages$/).filter((r) => r.method === 'POST');
  return { c: c as Client, wid, w, user, connectionId, agentId, incoming, conversations, sends };
}
