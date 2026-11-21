import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { PACKS } from '../../server/services/packs.ts';

const KEY = 'AIzaSyTestKeyTestKeyTestKeyTestKey12345';
let h: Harness;

before(async () => {
  h = await createHarness();
});
after(async () => h.close());

const agents = async (c: Client, w: (p: string) => string) => (await c.get(w('/agents'))).body.agents as any[];
const docs = async (c: Client, w: (p: string) => string) => (await c.get(w('/knowledge'))).body.docs as any[];

describe('industry starter packs', () => {
  it('lists the packs, with what each one brings, for anyone in the workspace', async () => {
    const { client: c, w } = await h.workspace({ email: 'packs-list@example.com' });
    const list = (await c.get(w('/packs'))).body.packs as any[];
    assert.deepEqual(list.map((p) => p.key), ['salon', 'restaurant', 'clinic', 'store', 'coaching']);
    for (const p of list) {
      assert.ok(p.title && p.tagline && p.employee.name && p.docs.length >= 3, p.key);
    }
    assert.equal(list.find((p) => p.key === 'salon').books, true);
    assert.equal(list.find((p) => p.key === 'restaurant').books, false, 'a restaurant cannot be booked one at a time');
  });

  it('can be listed before any workspace exists, but only when signed in', async () => {
    const { client: c } = await h.signup('packs-nows@example.com', 'No Workspace');
    const list = (await c.get('/api/agency/packs')).body.packs as any[];
    assert.equal(list.length, 5);
    assert.ok(list.every((p) => Array.isArray(p.businessTypes) && p.businessTypes.length > 0));
    assert.deepEqual(list.find((p) => p.businessTypes.includes('Salon or spa')).employee, { name: 'Nia', title: 'Front desk' });
    assert.equal((await h.client().call('GET', '/api/agency/packs')).status, 401);
  });

  it('only an admin can install one, and an unknown pack is not found', async () => {
    const { client: c, w, wid } = await h.workspace({ email: 'packs-admin@example.com' });
    const { client: viewer } = await h.signup('packs-viewer@example.com');
    const inv = await c.post(w('/invites'), { email: 'packs-viewer@example.com', role: 'viewer' });
    await viewer.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
    assert.equal((await viewer.post(w('/packs/salon/apply'), {})).status, 403);
    assert.equal((await c.post(w('/packs/nope/apply'), {})).status, 404);
    assert.equal((await agents(c, w)).filter((a) => !a.isManager).length, 0);
    assert.ok(wid);
  });

  it('hires a tuned employee, adds fill-in-the-blanks knowledge, and pre-fills booking without switching it on', async () => {
    const { client: c, w, wid } = await h.workspace({ email: 'packs-salon@example.com' });
    const r = await c.post(w('/packs/salon/apply'), {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.agent.name, 'Nia');
    assert.equal(r.body.agent.created, true);
    assert.equal(r.body.docs.length, 4);
    assert.ok(r.body.docs.every((d: any) => d.created));
    assert.equal(r.body.bookingPrefilled, true);
    assert.ok(r.body.next.length >= 3);

    const nia = (await agents(c, w)).find((a) => a.name === 'Nia');
    assert.equal(nia.title, 'Front desk');
    assert.equal(nia.roleKey, 'customer_support');
    assert.match(nia.instructions, /Never invent a free time/);
    assert.match(nia.instructions, /blanks written like \[\[this\]\]/, 'an unfilled blank is never repeated to a customer');
    assert.match(nia.instructions, /Answer using only facts from the knowledge base/, 'it keeps the support basics');

    const list = await docs(c, w);
    assert.deepEqual(list.map((d) => d.name).sort(), ['Booking and cancellation policy', 'Common questions', 'Opening hours and address', 'Services and prices']);
    assert.ok(list.every((d) => d.hasBlanks), 'every starter document still has blanks to fill');

    const features = (await c.get(w('/settings/features'))).body;
    assert.equal(features.booking.enabled, false, 'nothing is switched on for the owner');
    assert.deepEqual(features.booking.services.map((s: any) => s.name), ['Haircut', 'Colour', 'Facial']);
    assert.equal(features.booking.slotMinutes, 15);
    assert.ok(wid);
  });

  it('can be run twice without hiring the same person or adding the same documents again', async () => {
    const { client: c, w } = await h.workspace({ email: 'packs-twice@example.com' });
    await c.post(w('/packs/store/apply'), {});
    const again = (await c.post(w('/packs/store/apply'), {})).body;
    assert.equal(again.agent.created, false);
    assert.ok(again.docs.every((d: any) => d.created === false));
    assert.equal((await agents(c, w)).filter((a) => a.name === 'Maya').length, 1);
    assert.equal((await docs(c, w)).length, 4);
  });

  it('keeps booking details the owner already set', async () => {
    const { client: c, w } = await h.workspace({ email: 'packs-keep@example.com' });
    assert.equal((await c.put(w('/settings/features'), { booking: { services: [{ name: 'Massage', minutes: 60 }] } })).status, 200);
    const r = (await c.post(w('/packs/salon/apply'), {})).body;
    assert.equal(r.bookingPrefilled, false);
    assert.deepEqual((await c.get(w('/settings/features'))).body.booking.services, [{ name: 'Massage', minutes: 60 }]);
  });

  it('stops flagging a document once its blanks are filled in', async () => {
    const { client: c, w } = await h.workspace({ email: 'packs-fill@example.com' });
    await c.post(w('/packs/coaching/apply'), {});
    const before = await docs(c, w);
    assert.ok(before.every((d) => d.hasBlanks));
    const fees = before.find((d) => d.name === 'Programmes and fees');
    assert.equal((await c.del(w(`/knowledge/${fees.id}`))).status, 200);
    assert.equal((await c.post(w('/knowledge'), { name: 'Programmes and fees', content: 'Maths coaching for class 10: 6 months, ₹12,000. Payment plans: pay in 3 parts.' })).status, 201);
    const after = await docs(c, w);
    assert.equal(after.find((d) => d.name === 'Programmes and fees').hasBlanks, false);
    assert.equal(after.filter((d) => d.hasBlanks).length, before.length - 1);
  });

  it('every pack has safe rules for its trade', () => {
    const rules = (k: string) => PACKS.find((p) => p.key === k)!.agent.extraInstructions.join('\n');
    assert.match(rules('clinic'), /Never give medical advice/);
    assert.match(rules('clinic'), /emergency/);
    assert.match(rules('restaurant'), /Allergies/);
    assert.match(rules('restaurant'), /cannot confirm a table/);
    assert.match(rules('store'), /cannot look up orders/);
    assert.match(rules('coaching'), /Never promise results/);
    for (const p of PACKS) {
      assert.ok(p.docs.every((d) => /\[\[[^\]]+\]\]/.test(d.content)), `${p.key}: every document asks for the owner’s own details`);
      assert.ok(p.next.length >= 2);
      if (p.booking) assert.ok(p.booking.services.length > 0 && p.booking.slotMinutes > 0);
    }
  });
});

describe('agency mode', () => {
  it('shows every workspace the person belongs to, the ones needing attention first, and only theirs', async () => {
    const owner = await h.workspace({ name: 'Quiet Cafe', email: 'agency-owner@example.com' });
    const busy = (await owner.client.post('/api/workspaces', { name: 'Busy Boutique', businessType: 'Online store', monthlyBudgetUsd: 10 })).body.workspace;
    const paused = (await owner.client.post('/api/workspaces', { name: 'Paused Pets', businessType: 'Local services', monthlyBudgetUsd: 10 })).body.workspace;
    const someoneElse = await h.workspace({ name: 'Not Mine', email: 'agency-other@example.com' });

    // Busy Boutique: a waiting approval, an unread chat, a broken app
    h.svc.approvals.create({ workspaceId: busy.id, kind: 'gate', title: 'Send the sale post', summary: 'x', payload: {} });
    h.svc.db.run(`INSERT INTO connections (id, workspace_id, provider, label, external_account_id, external_account_name, auth_type, credentials_enc, status, status_detail, meta_json, created_at, updated_at)
      VALUES ('con_broken', ?, 'instagram', 'Boutique Instagram', 'x', 'x', 'token', 'x', 'expired', 'Token expired', '{}', ?, ?)`, busy.id, new Date().toISOString(), new Date().toISOString());
    await owner.client.post(`/api/w/${paused.id}/pause`, {});

    const r = (await owner.client.get('/api/agency')).body;
    assert.deepEqual(r.clients.map((c: any) => c.name), ['Busy Boutique', 'Paused Pets', 'Quiet Cafe']);
    assert.ok(!r.clients.some((c: any) => c.name === 'Not Mine'), 'another person’s workspace is never shown');
    assert.ok(!(await someoneElse.client.get('/api/agency')).body.clients.some((c: any) => c.name === 'Busy Boutique'));

    const b = r.clients.find((c: any) => c.name === 'Busy Boutique');
    assert.equal(b.approvals, 1);
    assert.match(b.problems.join(' '), /Boutique Instagram needs to be reconnected/);
    assert.equal(b.role, 'owner');
    const p = r.clients.find((c: any) => c.name === 'Paused Pets');
    assert.match(p.problems.join(' '), /Paused/);
    assert.equal(p.paused, true);
    const q = r.clients.find((c: any) => c.name === 'Quiet Cafe');
    assert.deepEqual(q.problems, []);
    assert.equal(r.totals.approvals, 1);
    assert.equal(r.totals.problems, 2);
  });

  it('sets up a new client in one go: workspace, look, AI key, and the right starter pack', async () => {
    const owner = await h.workspace({ name: 'Agency HQ', email: 'agency-setup@example.com' });
    h.llm.script('ok');
    assert.equal((await owner.client.put(owner.w('/ai-key'), { key: KEY })).status, 200);

    const r = await owner.client.post('/api/agency/clients', { name: 'Glow Salon', businessType: 'Salon or spa', timezone: 'Asia/Kolkata', brand: { name: 'Glow & Co', color: '#aa3366' }, copyAiKeyFrom: owner.wid });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const ws = r.body.workspace;
    assert.equal(ws.name, 'Glow Salon');
    assert.equal(ws.role, 'owner');
    assert.deepEqual(ws.brand, { name: 'Glow & Co', color: '#aa3366' });
    assert.equal(ws.ownGeminiKey, true, 'the AI key was reused, not asked for again');
    assert.equal(r.body.keyCopied, true);
    assert.equal(r.body.pack.pack, 'salon', 'chosen from the type of business');
    const w = (p: string) => `/api/w/${ws.id}${p}`;
    assert.ok((await agents(owner.client, w)).some((a) => a.name === 'Nia'));
    assert.equal((await docs(owner.client, w)).length, 4);

    // The key was copied, never shown
    const stored = h.svc.db.get<{ gemini_key_enc: string }>('SELECT gemini_key_enc FROM workspaces WHERE id = ?', ws.id)!.gemini_key_enc;
    assert.ok(!stored.includes(KEY));
    assert.ok(!JSON.stringify(r.body).includes(KEY));
    assert.equal(h.svc.llm.keySource(ws.id), 'workspace');
    assert.ok((await owner.client.get('/api/agency')).body.clients.some((c: any) => c.name === 'Glow Salon'));
  });

  it('can skip the pack, or choose another one', async () => {
    const owner = await h.workspace({ name: 'Agency Two', email: 'agency-packs@example.com' });
    const none = await owner.client.post('/api/agency/clients', { name: 'Plain Client', businessType: 'Online store', pack: null });
    assert.equal(none.body.pack, null);
    assert.equal((await agents(owner.client, (p) => `/api/w/${none.body.workspace.id}${p}`)).filter((a) => !a.isManager).length, 0);
    const other = await owner.client.post('/api/agency/clients', { name: 'Cafe Client', businessType: 'Something else', pack: 'restaurant' });
    assert.equal(other.body.pack.pack, 'restaurant');
    const bare = await owner.client.post('/api/agency/clients', { name: 'Unknown Type', businessType: 'Something else' });
    assert.equal(bare.body.pack, null, 'no guess when the business type matches no pack');
  });

  it('refuses a bad pack before anything is created, a bad colour, and a missing name', async () => {
    const owner = await h.workspace({ name: 'Agency Three', email: 'agency-bad@example.com' });
    const before = ((await owner.client.get('/api/agency')).body.clients as any[]).length;
    assert.equal((await owner.client.post('/api/agency/clients', { name: 'X', pack: 'nope' })).status, 404);
    assert.equal((await owner.client.post('/api/agency/clients', { name: 'X', brand: { color: 'red' } })).status, 400);
    assert.equal((await owner.client.post('/api/agency/clients', { name: '   ' })).status, 400);
    assert.equal(((await owner.client.get('/api/agency')).body.clients as any[]).length, before, 'no half-made workspace is left behind');
  });

  it('only reuses an AI key from a workspace the person manages', async () => {
    const keyOwner = await h.workspace({ name: 'Key Holder', email: 'agency-keyholder@example.com' });
    h.llm.script('ok');
    await keyOwner.client.put(keyOwner.w('/ai-key'), { key: KEY });

    const agencyUser = await h.signup('agency-member@example.com', 'Member Person');
    const inv = await keyOwner.client.post(keyOwner.w('/invites'), { email: 'agency-member@example.com', role: 'member' });
    await agencyUser.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
    const asMember = await agencyUser.client.post('/api/agency/clients', { name: 'Sneaky', copyAiKeyFrom: keyOwner.wid });
    assert.equal(asMember.status, 400, 'a member cannot take the key');
    const stranger = await h.signup('agency-stranger@example.com', 'Stranger');
    const asStranger = await stranger.client.post('/api/agency/clients', { name: 'Sneakier', copyAiKeyFrom: keyOwner.wid });
    assert.equal(asStranger.status, 400, 'someone outside the workspace cannot take the key');
    assert.ok(!((await stranger.client.get('/api/agency')).body.clients as any[]).some((c) => c.name === 'Sneakier'));
  });

  it('keeps the client’s look: the workspace carries its brand, and Settings can change it', async () => {
    const owner = await h.workspace({ name: 'Brand Co', email: 'agency-brand@example.com' });
    assert.deepEqual((await owner.client.get(`/api/w/${owner.wid}`)).body.workspace.brand, { name: '', color: '' });
    assert.equal((await owner.client.put(owner.w('/settings/features'), { brand: { name: 'Brand & Sons', color: '#1d4ed8' } })).status, 200);
    assert.deepEqual((await owner.client.get(`/api/w/${owner.wid}`)).body.workspace.brand, { name: 'Brand & Sons', color: '#1d4ed8' });
    assert.deepEqual(((await owner.client.get('/api/agency')).body.clients[0] as any).brand, { name: 'Brand & Sons', color: '#1d4ed8' });
    assert.equal((await owner.client.put(owner.w('/settings/features'), { brand: { color: 'javascript:alert(1)' } })).status, 400);
  });
});

describe('editing a document in place', () => {
  it('fills in blanks without losing the document, and searches find the new text straight away', async () => {
    const { client: c, w } = await h.workspace({ email: 'edit-doc@example.com' });
    await c.post(w('/packs/store/apply'), {});
    const before = await docs(c, w);
    const ship = before.find((d) => d.name === 'Shipping and delivery');
    assert.ok(ship?.hasBlanks);
    const full = (await c.get(w(`/knowledge/${ship.id}`))).body.doc.content as string;
    assert.match(full, /\[\[/);

    const filled = full.replace(/\[\[[^\]]+\]\]/g, 'about four working days');
    const r = await c.put(w(`/knowledge/${ship.id}`), { content: filled });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.id, ship.id, 'the same document, not a new one');
    const after = await docs(c, w);
    assert.equal(after.length, before.length);
    const again = after.find((d) => d.id === ship.id);
    assert.equal(again.hasBlanks, false);
    assert.ok(again.updatedAt >= ship.updatedAt);
    const hits = (await c.get(w('/knowledge/search?q=four%20working%20days'))).body.hits as any[];
    assert.ok(hits.some((x) => x.docId === ship.id), 'the new wording is searchable at once');
    const old = (await c.get(w('/knowledge/search?q=%5B%5Bsomething%5D%5D'))).body.hits as any[];
    assert.ok(old.every((x) => !/\[\[/.test(x.text) || x.docId !== ship.id));
  });

  it('can rename, refuses empty or duplicate text, and is for members and up', async () => {
    const { client: c, w } = await h.workspace({ email: 'edit-doc2@example.com' });
    const a = (await c.post(w('/knowledge'), { name: 'Hours', content: 'We open at 9 and close at 6 every day.' })).body.id;
    await c.post(w('/knowledge'), { name: 'Returns', content: 'Returns are accepted within 14 days of delivery.' });
    assert.equal((await c.put(w(`/knowledge/${a}`), { name: 'Opening hours' })).status, 200);
    assert.equal((await docs(c, w)).some((d) => d.name === 'Opening hours'), true);
    assert.equal((await c.put(w(`/knowledge/${a}`), { content: 'Returns are accepted within 14 days of delivery.' })).status, 400, 'two documents cannot say exactly the same');
    assert.equal((await c.put(w(`/knowledge/${a}`), { content: '  ' })).status, 400);
    assert.equal((await c.put(w('/knowledge/doc_nope'), { name: 'x' })).status, 404);
    const { client: viewer } = await h.signup('edit-doc-viewer@example.com');
    const inv = await c.post(w('/invites'), { email: 'edit-doc-viewer@example.com', role: 'viewer' });
    await viewer.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
    assert.equal((await viewer.put(w(`/knowledge/${a}`), { name: 'Hacked' })).status, 403);
  });

  it('another workspace cannot edit it', async () => {
    const one = await h.workspace({ email: 'edit-doc3@example.com' });
    const two = await h.workspace({ email: 'edit-doc4@example.com' });
    const id = (await one.client.post(one.w('/knowledge'), { name: 'Private', content: 'Our supplier is Acme Wax Ltd.' })).body.id;
    assert.equal((await two.client.put(two.w(`/knowledge/${id}`), { name: 'Mine now' })).status, 404);
  });
});

describe('new client details', () => {
  it('keeps the description and website given when a client is created', async () => {
    const owner = await h.workspace({ name: 'Agency Four', email: 'agency-details@example.com' });
    const r = await owner.client.post('/api/agency/clients', { name: 'Detailed Co', description: 'We repair bicycles.', website: 'detailed.example.com', pack: null });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.workspace.description, 'We repair bicycles.');
    assert.match(r.body.workspace.website, /detailed\.example\.com/);
  });
});

