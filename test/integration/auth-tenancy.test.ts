import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { IG_TOKEN, TG_TOKEN } from '../fakes/world.ts';

let h: Harness;
before(async () => {
  h = await createHarness();
});
after(async () => h.close());

describe('accounts and sessions', () => {
  it('the first account becomes the platform admin, later ones do not', async () => {
    const a = await h.signup('first@example.com', 'First');
    const b = await h.signup('second@example.com', 'Second');
    assert.equal(a.user.isPlatformAdmin, true);
    assert.equal(b.user.isPlatformAdmin, false);
  });

  it('validates sign-up input and refuses duplicates', async () => {
    const c = h.client();
    assert.equal((await c.post('/api/auth/signup', { email: 'nope', password: 'longenough1', name: 'X' })).status, 400);
    assert.equal((await c.post('/api/auth/signup', { email: 'x@example.com', password: 'short', name: 'X' })).status, 400);
    const phone = '+15555551111';
    const otp = await h.signupOtp(c, 'FIRST@example.com', phone);
    const dup = await c.post('/api/auth/signup', { email: 'FIRST@example.com', phone, password: 'longenough1', name: 'X', ...otp });
    assert.equal(dup.status, 409);
  });

  it('logs in, keeps an HttpOnly session cookie, and logs out for real', async () => {
    const c = h.client();
    const bad = await c.post('/api/auth/login', { email: 'first@example.com', password: 'wrong-password' });
    assert.equal(bad.status, 401);
    const unknown = await c.post('/api/auth/login', { email: 'ghost@example.com', password: 'wrong-password' });
    assert.equal(unknown.status, 401);
    assert.equal(bad.body.error.message, unknown.body.error.message, 'no account enumeration');

    const raw = await c.raw('POST', '/api/auth/login', { email: 'first@example.com', password: 'a-very-good-password' });
    assert.equal(raw.status, 200);
    const cookie = raw.headers.getSetCookie().join(';');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.equal((await c.get('/api/auth/me')).body.user.email, 'first@example.com');

    const token = [...c.jar.values()][0];
    await c.post('/api/auth/logout');
    assert.equal((await c.get('/api/auth/me')).body.user, null);
    // the old cookie value is dead on the server, not just forgotten by the browser
    const replay = h.client();
    replay.jar.set([...c.jar.keys()][0] ?? 'ah_session', token);
    replay.jar.set('ah_session', token);
    assert.equal((await replay.get('/api/auth/me')).body.user, null);
  });

  it('stores only a hash of the session token and never the password', async () => {
    const u = h.svc.db.get<any>(`SELECT password_hash FROM users WHERE email = 'first@example.com'`);
    assert.match(u.password_hash, /^scrypt\$/);
    assert.ok(!u.password_hash.includes('a-very-good-password'));
    const c = h.client();
    await c.post('/api/auth/login', { email: 'first@example.com', password: 'a-very-good-password' });
    const token = [...c.jar.values()][0];
    const rows = h.svc.db.all<any>('SELECT id FROM sessions');
    assert.ok(rows.length > 0 && rows.every((r) => r.id !== token));
  });

  it('rejects forged bearer-style sessions (the old app trusted any "email-session:" token)', async () => {
    const c = h.client();
    // A bearer token is only ever an editor token (ahp_…). Anything else is refused outright, never treated as a session.
    const r = await c.call('GET', '/api/auth/me', undefined, { authorization: 'Bearer email-session:first@example.com' });
    assert.equal(r.status, 401);
    assert.equal(r.body.user, undefined);
    const w = await c.call('GET', '/api/workspaces', undefined, { authorization: 'Bearer email-session:first@example.com' });
    assert.equal(w.status, 401);
  });

  it('throttles repeated wrong passwords', async () => {
    const c = h.client();
    let last = 0;
    for (let i = 0; i < 14; i++) last = (await c.post('/api/auth/login', { email: 'throttle@example.com', password: `wrong-${i}` })).status;
    assert.equal(last, 429);
  });

  it('changes the password and signs out other devices', async () => {
    const { client: a, user } = await h.signup('pw@example.com');
    const other = h.client();
    await other.post('/api/auth/login', { email: 'pw@example.com', password: 'a-very-good-password' });
    assert.ok((await other.get('/api/auth/me')).body.user);
    const wrong = await a.post('/api/auth/password/send-otp', { currentPassword: 'nope' });
    assert.equal(wrong.status, 400);
    const otp = await h.passwordOtp(a, 'pw@example.com', user.phone, 'a-very-good-password');
    assert.equal((await a.post('/api/auth/password', { currentPassword: 'a-very-good-password', newPassword: 'brand-new-password', ...otp })).status, 200);
    assert.equal((await other.get('/api/auth/me')).body.user, null);
    assert.ok((await a.get('/api/auth/me')).body.user);
    const fresh = h.client();
    assert.equal((await fresh.post('/api/auth/login', { email: 'pw@example.com', password: 'brand-new-password' })).status, 200);
  });
});

describe('request safety', () => {
  it('blocks cross-site state-changing requests (CSRF) but allows same-origin ones', async () => {
    const { client: c } = await h.signup();
    const evil = await c.call('POST', '/api/workspaces', { name: 'Evil' }, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    const sameSite = await c.call('POST', '/api/workspaces', { name: 'Mine' }, { origin: h.baseUrl });
    assert.equal(sameSite.status, 201);
    const fetchSite = await c.call('POST', '/api/workspaces', { name: 'X' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(fetchSite.status, 403);
  });

  it('returns JSON errors for bad JSON, oversized bodies and unknown endpoints', async () => {
    const { client: c } = await h.signup();
    const bad = await c.call('POST', '/api/workspaces', '{not json', { 'content-type': 'application/json' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'bad_json');
    const big = await c.call('POST', '/api/workspaces', JSON.stringify({ name: 'x'.repeat(2_000_000) }), { 'content-type': 'application/json' });
    assert.equal(big.status, 413);
    assert.equal((await c.get('/api/nope')).status, 404);
    assert.ok((await c.get('/api/nope')).body.error);
  });

  it('sets security headers and does not reveal the framework', async () => {
    const r = await h.client().raw('GET', '/healthz');
    assert.ok(r.headers.get('content-security-policy')?.includes("default-src 'self'"));
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.ok(r.headers.get('x-request-id'));
    assert.match(r.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  });

  it('never reflects OAuth errors as HTML (no XSS through the callback)', async () => {
    const c = h.client();
    const r = await c.raw('GET', `/api/oauth/callback/google?error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}&state=zzz`);
    assert.equal(r.status, 302);
    const loc = r.headers.get('location')!;
    assert.ok(loc.startsWith('/'));
    assert.ok(!(await r.text()).includes('<script>'));
  });
});

describe('workspace isolation and roles', () => {
  let a: Awaited<ReturnType<Harness['workspace']>>;
  let b: Awaited<ReturnType<Harness['workspace']>>;
  let connA: string;
  let agentA: string;
  let autoA: string;

  before(async () => {
    a = await h.workspace({ name: 'Alpha Co' });
    b = await h.workspace({ name: 'Beta Co' });
    connA = (await a.client.post(a.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } })).body.connection.id;
    agentA = (await a.client.post(a.w('/agents'), { name: 'Alpha Agent', title: 'Support', roleKey: 'customer_support' })).body.agent.id;
    autoA = (await a.client.post(a.w('/automations'), { name: 'Alpha flow' })).body.automation.id;
  });

  it('hides workspaces from non-members (404, not 403, so ids cannot be probed)', async () => {
    for (const p of ['', '/overview', '/agents', '/apps', '/automations', '/inbox', '/approvals', '/knowledge', '/members', '/runs', '/activity']) {
      const r = await b.client.get(`/api/w/${a.wid}${p}`);
      assert.equal(r.status, 404, `GET ${p}`);
    }
    assert.equal((await b.client.post(`/api/w/${a.wid}/agents`, { name: 'x', title: 'y' })).status, 404);
    assert.equal((await h.client().get(`/api/w/${a.wid}/agents`)).status, 401);
  });

  it('keeps each workspace list private', async () => {
    const la = (await a.client.get('/api/workspaces')).body.workspaces.map((w: any) => w.name);
    const lb = (await b.client.get('/api/workspaces')).body.workspaces.map((w: any) => w.name);
    assert.ok(la.includes('Alpha Co') && !la.includes('Beta Co'));
    assert.ok(lb.includes('Beta Co') && !lb.includes('Alpha Co'));
  });

  it('refuses to touch another workspace’s agent, app or automation by id', async () => {
    assert.equal((await b.client.get(b.w(`/agents/${agentA}`))).status, 404);
    assert.equal((await b.client.patch(b.w(`/agents/${agentA}`), { name: 'hacked' })).status, 404);
    assert.equal((await b.client.del(b.w(`/agents/${agentA}`))).status, 404);
    assert.equal((await b.client.del(b.w(`/apps/${connA}`))).status, 404);
    assert.equal((await b.client.get(b.w(`/automations/${autoA}`))).status, 404);
    assert.equal((await b.client.post(b.w(`/automations/${autoA}/run`), { mode: 'test' })).status, 404);
    const agentB = (await b.client.post(b.w('/agents'), { name: 'Beta Agent', title: 'Support' })).body.agent.id;
    // B's agent must not be granted A's app, nor A's agent B's app
    assert.equal((await b.client.put(b.w(`/agents/${agentB}/access/${connA}`), {})).status, 404);
    assert.equal((await b.client.put(b.w(`/apps/${connA}/agents`), { agentIds: [agentB] })).status, 404);
    assert.equal((await a.client.get(a.w(`/agents/${agentA}`))).body.agent.name, 'Alpha Agent');
  });

  it('refuses to build automations that point at another workspace’s app or employee', async () => {
    const agentB = (await b.client.get(b.w('/agents'))).body.agents.find((x: any) => !x.isManager).id;
    const r1 = await b.client.post(b.w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId: connA, agentId: agentB } } });
    assert.equal(r1.status, 400);
    const connB = (await b.client.post(b.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } })).body.connection.id;
    const r2 = await b.client.post(b.w('/automations'), { template: { key: 'channel_auto_reply', params: { connectionId: connB, agentId: agentA } } });
    assert.equal(r2.status, 400);
    // hand-built graph with a foreign reference is invalid (cannot be activated)
    const sneaky = await b.client.post(b.w('/automations'), {
      graph: {
        nodes: [
          { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
          { id: 'x', type: 'action.app', name: 'Send', position: { x: 0, y: 100 }, config: { connectionId: connA, action: 'send_message', params: { recipient_id: '1', text: 'hi' } } },
        ],
        edges: [{ id: 'e', source: 't', target: 'x' }],
      },
    });
    assert.equal(sneaky.status, 201);
    assert.ok(sneaky.body.automation.issues.length > 0, 'foreign connection flagged');
    const run = await b.client.post(b.w(`/automations/${sneaky.body.automation.id}/run`), { mode: 'test' });
    assert.equal(run.status, 422);
  });

  it('enforces roles: viewers read, members work, admins configure, owners delete', async () => {
    const people = {
      viewer: await h.signup('viewer@example.com', 'Vera'),
      member: await h.signup('member@example.com', 'Max'),
      admin: await h.signup('admin@example.com', 'Ada'),
    };
    for (const [role, p] of Object.entries(people)) {
      const inv = await a.client.post(a.w('/invites'), { email: `${role}@example.com`, role });
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      const token = inv.body.link.split('/invite/')[1];
      const acc = await p.client.post(`/api/auth/invites/${token}/accept`);
      assert.equal(acc.status, 200);
    }
    const v = people.viewer.client;
    const m = people.member.client;
    const ad = people.admin.client;
    assert.equal((await v.get(a.w('/agents'))).status, 200);
    assert.equal((await v.post(a.w('/knowledge'), { name: 'n', content: 'some text here' })).status, 403);
    assert.equal((await v.post(a.w(`/agents/${agentA}/chat`), { text: 'hi' })).status, 403);
    assert.equal((await m.post(a.w('/knowledge'), { name: 'n', content: 'some text here' })).status, 201);
    assert.equal((await m.post(a.w('/agents'), { name: 'x', title: 'y' })).status, 403, 'members cannot hire');
    assert.equal((await m.patch(a.w(''), { name: 'Renamed' })).status, 403);
    assert.equal((await m.post(a.w('/pause'))).status, 403);
    assert.equal((await ad.post(a.w('/agents'), { name: 'Ada’s hire', title: 'Ops' })).status, 201);
    assert.equal((await ad.patch(a.w(''), { description: 'ok' })).status, 200);
    assert.equal((await ad.del(a.w(''))).status, 403, 'only owners delete a workspace');
    assert.equal((await ad.patch(a.w(`/members/${a.user.id}`), { role: 'viewer' })).status, 403, 'admins cannot demote an owner');
    // the last owner cannot leave or be demoted
    const leave = await a.client.del(a.w(`/members/${a.user.id}`));
    assert.equal(leave.status, 409);
    const demote = await a.client.patch(a.w(`/members/${a.user.id}`), { role: 'admin' });
    assert.equal(demote.status, 409);
    // removing a member
    assert.equal((await ad.del(a.w(`/members/${people.viewer.user.id}`))).status, 200);
    assert.equal((await v.get(a.w('/agents'))).status, 404);
  });

  it('only accepts an invite from the invited email address', async () => {
    const inv = await a.client.post(a.w('/invites'), { email: 'invitee@example.com', role: 'member' });
    const token = inv.body.link.split('/invite/')[1];
    const stranger = await h.signup('stranger@example.com');
    assert.equal((await stranger.client.post(`/api/auth/invites/${token}/accept`)).status, 403);
    assert.equal((await h.client().get(`/api/auth/invites/${token}`)).body.workspaceName, 'Alpha Co');
    // a brand-new person can sign up through the invite even when sign-ups are closed
    h.svc.config.allowSignup = false;
    try {
      const c = h.client();
      assert.equal((await c.post('/api/auth/signup/send-otp', { email: 'random@example.com', phone: '+15555551112' })).status, 403);
      const phone = '+15555551113';
      const otp = await h.signupOtp(c, 'invitee@example.com', phone, token);
      const ok = await c.post('/api/auth/signup', { email: 'invitee@example.com', phone, password: 'a-very-good-password', name: 'Invitee', invite: token, ...otp });
      assert.equal(ok.status, 201);
      assert.ok(ok.body.workspaces.some((w: any) => w.name === 'Alpha Co'));
    } finally {
      h.svc.config.allowSignup = true;
    }
    // single use
    assert.equal((await h.client().get(`/api/auth/invites/${token}`)).status, 404);
  });

  it('only the owner can delete a workspace, and must type its name', async () => {
    const tmp = await h.workspace({ name: 'Disposable' });
    assert.equal((await tmp.client.call('DELETE', tmp.w(''), { confirmName: 'wrong' })).status, 400);
    assert.equal((await tmp.client.call('DELETE', tmp.w(''), { confirmName: 'Disposable' })).status, 200);
    assert.equal((await tmp.client.get(tmp.w(''))).status, 404);
  });
});

describe('secrets and audit trail', () => {
  it('keeps app credentials encrypted at rest and out of every API response', async () => {
    const { client: c, w } = await h.workspace({ name: 'Vault Co' });
    const r = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN, appSecret: 'super-secret-app-secret-value' } });
    assert.equal(r.status, 201);
    const row = h.svc.db.get<any>('SELECT * FROM connections WHERE id = ?', r.body.connection.id);
    assert.ok(!row.credentials_enc.includes(IG_TOKEN));
    assert.ok(!JSON.stringify(row).includes('super-secret-app-secret-value'));
    for (const p of ['/apps', `/agents`, '/overview', '/activity']) {
      const body = JSON.stringify((await c.get(w(p))).body);
      assert.ok(!body.includes(IG_TOKEN) && !body.includes('super-secret'), p);
    }
    await c.post(w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } });
    const activity = JSON.stringify((await c.get(w('/activity'))).body);
    assert.ok(!activity.includes(TG_TOKEN));
  });

  it('encrypts a workspace’s own Gemini key and validates it before saving', async () => {
    const { client: c, w } = await h.workspace({ name: 'Key Co' });
    h.llm.script('ok');
    const r = await c.put(w('/ai-key'), { key: 'AIzaSyTestKeyTestKeyTestKeyTestKey12345' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.workspace.ownGeminiKey, true);
    const row = h.svc.db.get<any>(`SELECT gemini_key_enc FROM workspaces WHERE name = 'Key Co'`);
    assert.ok(row.gemini_key_enc && !row.gemini_key_enc.includes('AIzaSy'));
    assert.equal((await c.put(w('/ai-key'), { key: 'short' })).status, 400);
    assert.equal((await c.put(w('/ai-key'), { key: null })).body.workspace.ownGeminiKey, false);
  });

  it('platform settings are admin-only and stored encrypted', async () => {
    const admin = h.client();
    await admin.post('/api/auth/login', { email: 'first@example.com', password: 'a-very-good-password' });
    const normal = (await h.signup()).client;
    assert.equal((await normal.get('/api/admin/platform')).status, 403);
    assert.equal((await h.client().get('/api/admin/platform')).status, 401);
    const put = await admin.put('/api/admin/platform', { values: { 'google.client_id': 'cid-123.apps.googleusercontent.com', 'google.client_secret': 'GOCSPX-supersecretvalue' } });
    assert.equal(put.status, 200);
    assert.equal(put.body.settings['google.client_secret'].configured, true);
    assert.ok(!JSON.stringify(put.body).includes('GOCSPX-supersecretvalue'));
    const raw = JSON.stringify(h.svc.db.all('SELECT * FROM system_settings'));
    assert.ok(!raw.includes('GOCSPX-supersecretvalue'));
    assert.equal((await admin.put('/api/admin/platform', { values: { 'not.a.key': 'x' } })).status, 400);
    const view = await admin.get('/api/admin/platform');
    assert.equal(view.body.oauthSetup.find((f: any) => f.family === 'google').redirectUri, `${h.baseUrl}/api/oauth/callback/google`);
  });

  it('keeps an append-only audit trail that cannot be edited or deleted', async () => {
    const { client: c, w, wid } = await h.workspace({ name: 'Audit Co' });
    await c.post(w('/agents'), { name: 'Auditor', title: 'Support' });
    const entries = (await c.get(w('/activity'))).body.entries;
    assert.ok(entries.some((e: any) => e.action === 'agent.created'));
    assert.ok(entries.some((e: any) => e.action === 'workspace.created'));
    assert.throws(() => h.svc.db.run(`UPDATE audit_log SET action = 'x' WHERE workspace_id = ?`, wid), /append-only|audit/i);
    assert.throws(() => h.svc.db.run(`DELETE FROM audit_log WHERE workspace_id = ?`, wid), /append-only|audit/i);
  });
});
