import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';

let h: Harness;
let owner: Awaited<ReturnType<Harness['workspace']>>;
let member: { client: Client; user: any };
let viewer: { client: Client; user: any };
let second: { id: string };

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
/** A tool with no cookies at all, the way the editor extension calls the server. */
const tool = (token: string) => {
  const c = h.client();
  return {
    get: (u: string) => c.call('GET', u, undefined, bearer(token)),
    post: (u: string, b: unknown = {}) => c.call('POST', u, b, bearer(token)),
    del: (u: string) => c.call('DELETE', u, undefined, bearer(token)),
  };
};
/** The whole handshake: the tool asks, the person approves on the website, the tool collects. */
const connect = async (who: { client: Client }, workspaceId = owner.wid, name = 'VS Code on my laptop') => {
  const t = h.client();
  const start = await t.post('/api/device/start', { client: 'vscode', name });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const ok = await who.client.post('/api/device/approve', { userCode: start.body.userCode, workspaceId });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const got = await t.post('/api/device/token', { deviceCode: start.body.deviceCode });
  assert.equal(got.body.status, 'approved', JSON.stringify(got.body));
  return got.body.token as string;
};

before(async () => {
  h = await createHarness();
  owner = await h.workspace({ name: 'Dev Access Co', email: 'dev-owner@example.com' });
  const join = async (role: 'viewer' | 'member', email: string) => {
    const p = await h.signup(email);
    const inv = await owner.client.post(owner.w('/invites'), { email, role });
    assert.equal((await p.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`)).status, 200);
    return p;
  };
  member = await join('member', 'dev-member@example.com');
  viewer = await join('viewer', 'dev-viewer@example.com');
  const w2 = await owner.client.post('/api/workspaces', { name: 'Second Co', businessType: 'x', timezone: 'Asia/Kolkata', monthlyBudgetUsd: 5 });
  second = { id: w2.body.workspace.id };
  h.world.geminiKeys.add('test-key-not-used');
  h.llm.reset();
  h.llm.fallback = (req) => {
    if (/Your role: ANALYST/.test(req.system)) return JSON.stringify({ thinking: 'Clear.', understanding: 'x', ready: true });
    return JSON.stringify({});
  };
});
after(async () => h.close());

describe('connecting an editor without typing a password into it', () => {
  it('walks through the code handshake and hands the token over exactly once', async () => {
    const t = h.client();
    const start = await t.post('/api/device/start', { client: 'vscode', name: 'VS Code on my laptop' });
    assert.match(start.body.userCode, /^[BCDFGHJKLMNPQRSTVWXZ2-9]{4}-[BCDFGHJKLMNPQRSTVWXZ2-9]{4}$/);
    assert.ok(start.body.deviceCode.length >= 40);
    assert.equal(start.body.verificationUrl, `${h.baseUrl}/connect/vscode?code=${start.body.userCode}`);
    assert.equal(start.body.intervalSec, 3);

    assert.equal((await t.post('/api/device/token', { deviceCode: start.body.deviceCode })).body.status, 'pending');
    assert.equal((await t.post('/api/device/token', { deviceCode: start.body.deviceCode })).body.status, 'slow_down', 'polling faster than the interval is told to slow down');
    h.svc.db.run('UPDATE device_codes SET last_polled_at = ?', new Date(Date.now() - 10_000).toISOString());

    // what the approval page shows
    const look = (await owner.client.get(`/api/device/lookup?code=${start.body.userCode.toLowerCase()}`)).body;
    assert.deepEqual({ valid: look.valid, client: look.client, name: look.name }, { valid: true, client: 'vscode', name: 'VS Code on my laptop' });
    assert.equal((await t.post('/api/device/token', { deviceCode: start.body.deviceCode })).body.status, 'pending');

    assert.equal((await owner.client.post('/api/device/approve', { userCode: start.body.userCode, workspaceId: owner.wid })).status, 200);

    // between approval and collection the token is encrypted, never plain
    const row = h.svc.db.get<{ token_enc: string }>('SELECT token_enc FROM device_codes WHERE user_code = ?', start.body.userCode.replace('-', ''))!;
    assert.match(row.token_enc, /^v1\./);

    h.svc.db.run('UPDATE device_codes SET last_polled_at = ?', new Date(Date.now() - 10_000).toISOString());
    const got = (await t.post('/api/device/token', { deviceCode: start.body.deviceCode })).body;
    assert.equal(got.status, 'approved');
    assert.match(got.token, /^ahp_[A-Za-z0-9_-]{43}$/);
    assert.equal(got.workspace.id, owner.wid);
    assert.equal(got.user.email, 'dev-owner@example.com');
    assert.ok(new Date(got.expiresAt).getTime() > Date.now() + 80 * 86_400_000);

    // collected once: the code is dead afterwards, and the server keeps only a hash
    assert.equal((await t.post('/api/device/token', { deviceCode: start.body.deviceCode })).body.status, 'expired');
    assert.equal(h.svc.db.get<{ token_enc: string | null }>('SELECT token_enc FROM device_codes WHERE user_code = ?', start.body.userCode.replace('-', ''))!.token_enc, null);
    const stored = h.svc.db.all<{ token_hash: string; prefix: string }>('SELECT token_hash, prefix FROM api_tokens');
    assert.ok(stored.every((s) => s.token_hash !== got.token && !s.token_hash.startsWith('ahp_')));
    assert.ok(stored.some((s) => s.prefix === got.token.slice(0, 8)));
    assert.equal((await owner.client.post('/api/device/approve', { userCode: start.body.userCode, workspaceId: owner.wid })).status, 400, 'a used code cannot be approved again');
  });

  it('lets the person say no, and treats expired, unknown and malformed codes as dead', async () => {
    const t = h.client();
    const a = (await t.post('/api/device/start', {})).body;
    await owner.client.post('/api/device/deny', { userCode: a.userCode });
    assert.equal((await t.post('/api/device/token', { deviceCode: a.deviceCode })).body.status, 'denied');
    assert.equal((await owner.client.post('/api/device/approve', { userCode: a.userCode, workspaceId: owner.wid })).status, 400);

    const b = (await t.post('/api/device/start', {})).body;
    h.svc.db.run('UPDATE device_codes SET expires_at = ? WHERE user_code = ?', new Date(Date.now() - 1000).toISOString(), b.userCode.replace('-', ''));
    assert.equal((await owner.client.get(`/api/device/lookup?code=${b.userCode}`)).body.valid, false);
    assert.equal((await owner.client.post('/api/device/approve', { userCode: b.userCode, workspaceId: owner.wid })).status, 400);
    assert.equal((await t.post('/api/device/token', { deviceCode: b.deviceCode })).body.status, 'expired');

    assert.equal((await owner.client.get('/api/device/lookup?code=ZZZZ-ZZZZ')).body.valid, false);
    assert.equal((await owner.client.get('/api/device/lookup?code=')).body.valid, false);
    assert.equal((await t.post('/api/device/token', { deviceCode: 'x'.repeat(43) })).body.status, 'expired');
    assert.equal((await t.post('/api/device/token', { deviceCode: 'short' })).status, 400);
  });

  it('needs a signed-in person to approve, a member role at least, and a workspace they belong to', async () => {
    const t = h.client();
    const a = (await t.post('/api/device/start', {})).body;
    assert.equal((await h.client().post('/api/device/approve', { userCode: a.userCode, workspaceId: owner.wid })).status, 401, 'no sign-in');
    assert.equal((await h.client().get(`/api/device/lookup?code=${a.userCode}`)).status, 401);
    assert.equal((await viewer.client.post('/api/device/approve', { userCode: a.userCode, workspaceId: owner.wid })).status, 403, 'a viewer has nothing an editor could do');
    const stranger = await h.signup('dev-stranger@example.com');
    assert.equal((await stranger.client.post('/api/device/approve', { userCode: a.userCode, workspaceId: owner.wid })).status, 404, 'not in that workspace');
    assert.equal(h.svc.db.get<{ status: string }>('SELECT status FROM device_codes WHERE user_code = ?', a.userCode.replace('-', ''))!.status, 'pending', 'every refusal left the code untouched');
  });
});

describe('what an editor token can and cannot do', () => {
  let token: string;
  let dev: ReturnType<typeof tool>;
  before(async () => {
    token = await connect(owner);
    dev = tool(token);
  });

  it('knows who it is, and uses the AI Engineer', async () => {
    const me = await dev.get('/api/dev/whoami');
    assert.equal(me.status, 200);
    assert.deepEqual({ via: me.body.via, ws: me.body.workspace.id, email: me.body.user.email }, { via: 'token', ws: owner.wid, email: 'dev-owner@example.com' });
    const made = await dev.post(owner.w('/engineer/sessions'), { prompt: 'Build a tiny CLI', source: 'web' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.session.source, 'vscode', 'a chat started with an editor token is labelled as such');
    const id = made.body.session.id;
    await h.waitFor(async () => (await dev.get(owner.w(`/engineer/sessions/${id}`))).body.session.status === 'failed' || null, 'the pretend model to finish', 15_000).catch(() => null);
    assert.equal((await dev.get(owner.w('/engineer/sessions'))).status, 200);
    assert.equal((await dev.get(owner.w(`/engineer/sessions/${id}/events?after=0`))).status, 200);
  });

  it('can read the team’s workflows and employees, but change nothing', async () => {
    for (const p of ['/automations', '/agents', '/runs', '/runs?limit=5']) assert.equal((await dev.get(owner.w(p))).status, 200, p);
    // a workflow with a webhook: the website shows its address to a member, an editor connection does not
    const made = await owner.client.post(owner.w('/automations'), { name: 'Hooked', graph: { nodes: [{ id: 't', type: 'trigger.webhook', name: 'Hook', position: { x: 0, y: 0 }, config: {} }], edges: [] } });
    assert.equal(made.status < 300, true, JSON.stringify(made.body));
    const id = made.body.automation.id;
    assert.match((await owner.client.get(owner.w(`/automations/${id}`))).body.automation.webhook.url, /\/hooks\//);
    const seen = (await dev.get(owner.w(`/automations/${id}`))).body.automation;
    assert.equal(seen.webhook.url, '', 'the address that can start it is not handed to an editor');
    assert.equal(seen.graph.nodes.length, 1, 'but the workflow itself is shown');
    assert.equal((await dev.get(owner.w(`/automations/${id}/runs`))).status, 403, 'only routes that exist are on the list');
    assert.equal((await dev.post(owner.w('/automations'), { name: 'sneaky' })).status, 403);
    assert.equal((await dev.post(owner.w('/automations/x/run'), {})).status, 403);
    assert.equal((await dev.post(owner.w('/automations/x/status'), { status: 'active' })).status, 403);
    assert.equal((await dev.del(owner.w('/automations/x'))).status, 403);
  });

  it('is kept out of everything else: sign-in, accounts, billing, connections, people, other workspaces, admin', async () => {
    for (const [m, p] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/workspaces'],
      ['GET', owner.w('/inbox')],
      ['GET', owner.w('/members')],
      ['GET', owner.w('/apps')],
      ['GET', owner.w('/dev-tokens')],
      ['GET', owner.w('/knowledge')],
      ['GET', owner.w('/settings')],
      ['GET', '/api/admin/overview'],
      ['GET', '/api/agency/clients'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/device/approve'],
    ] as const) {
      const r = await h.client().call(m, p, m === 'POST' ? {} : undefined, bearer(token));
      assert.equal(r.status, 403, `${m} ${p} -> ${r.status}`);
      assert.match(r.body.error.message, /editor connection/i);
    }
  });

  it('is tied to one workspace, even for a person who belongs to two', async () => {
    assert.equal((await dev.get(`/api/w/${second.id}/engineer/sessions`)).status, 404);
    assert.equal((await owner.client.get(`/api/w/${second.id}/engineer/sessions`)).status, 200, 'the same person can, on the website');
    assert.equal((await dev.post(`/api/w/${second.id}/engineer/sessions`, { prompt: 'Build something' })).status, 404);
  });

  it('never carries more power than a member, even for an owner', async () => {
    const memberToken = await connect(member);
    const theirs = (await tool(memberToken).post(owner.w('/engineer/sessions'), { prompt: 'The member’s own build' })).body.session.id;
    assert.equal((await dev.post(owner.w(`/engineer/sessions/${theirs}/cancel`))).status, 403, 'the owner’s token is not an owner');
    assert.equal((await owner.client.post(owner.w(`/engineer/sessions/${theirs}/cancel`))).status, 200, 'the owner on the website is');
    assert.equal((await tool(memberToken).get(owner.w('/engineer/sessions'))).status, 200);
  });

  it('is refused for a bad, missing or malformed token, and a bad token never falls back to the cookie', async () => {
    for (const bad of ['ahp_' + 'a'.repeat(43), 'nonsense', 'ahp_', 'Bearer', token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a')]) {
      assert.equal((await h.client().call('GET', '/api/dev/whoami', undefined, bearer(bad))).status, 401, bad);
    }
    assert.equal((await h.client().get('/api/dev/whoami')).status, 401);
    // the website's cookie plus a wrong token is still a refusal
    assert.equal((await owner.client.call('GET', owner.w('/agents'), undefined, bearer('ahp_' + 'z'.repeat(43)))).status, 401);
    // and the website's cookie alone still works on whoami, without a workspace
    const viaCookie = await owner.client.get('/api/dev/whoami');
    assert.deepEqual({ via: viaCookie.body.via, ws: viaCookie.body.workspace }, { via: 'session', ws: null });
  });
});

describe('managing and ending connections', () => {
  it('lists connections without their secrets, and stops a token the moment it is revoked', async () => {
    const token = await connect(owner, owner.wid, 'Revoke me');
    const list = (await owner.client.get(owner.w('/dev-tokens'))).body.tokens as any[];
    const mine = list.find((t) => t.name === 'Revoke me')!;
    assert.ok(mine);
    assert.equal(mine.prefix, token.slice(0, 8));
    assert.doesNotMatch(JSON.stringify(list), new RegExp(token.slice(8, 30)));
    assert.equal((await tool(token).get('/api/dev/whoami')).status, 200);

    assert.equal((await tool(token).del(owner.w(`/dev-tokens/${mine.id}`))).status, 403, 'a token cannot disconnect itself or others');
    assert.equal((await member.client.del(owner.w(`/dev-tokens/${mine.id}`))).status, 403, 'another member cannot');
    assert.equal((await owner.client.del(owner.w(`/dev-tokens/${mine.id}`))).status, 200);
    assert.equal((await tool(token).get('/api/dev/whoami')).status, 401);
    assert.equal((await owner.client.del(owner.w(`/dev-tokens/${mine.id}`))).status, 404, 'already gone');
    const audit = h.svc.db.all<{ action: string }>(`SELECT action FROM audit_log WHERE workspace_id = ? AND action LIKE 'devtoken.%'`, owner.wid).map((a) => a.action);
    assert.ok(audit.includes('devtoken.create') && audit.includes('devtoken.revoke'));
  });

  it('shows a person only their own connections, and an admin everyone’s', async () => {
    await connect(member, owner.wid, 'Member laptop');
    const theirs = (await member.client.get(owner.w('/dev-tokens'))).body.tokens as any[];
    assert.ok(theirs.length >= 1 && theirs.every((t) => t.mine));
    const all = (await owner.client.get(owner.w('/dev-tokens'))).body.tokens as any[];
    assert.ok(all.some((t) => t.mine) && all.some((t) => !t.mine), 'the owner sees their own and the member’s');
  });

  it('stops working when the person leaves the workspace', async () => {
    const leaver = await h.signup('dev-leaver@example.com');
    const inv = await owner.client.post(owner.w('/invites'), { email: 'dev-leaver@example.com', role: 'member' });
    await leaver.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
    const token = await connect(leaver);
    assert.equal((await tool(token).get(owner.w('/agents'))).status, 200);
    assert.equal((await owner.client.del(owner.w(`/members/${leaver.user.id}`))).status, 200);
    assert.equal((await tool(token).get(owner.w('/agents'))).status, 401);
  });

  it('stops working when it expires', async () => {
    const token = await connect(owner, owner.wid, 'Short lived');
    h.svc.db.run(`UPDATE api_tokens SET expires_at = ? WHERE name = 'Short lived'`, new Date(Date.now() - 1000).toISOString());
    assert.equal((await tool(token).get('/api/dev/whoami')).status, 401);
    assert.ok(h.svc.devAccess.purge() >= 0);
  });

  it('keeps at most ten live connections per person: the eleventh retires the oldest', async () => {
    const lone = await h.workspace({ name: 'Many Laptops', email: 'dev-many@example.com' });
    const tokens: string[] = [];
    // straight through the service: the public handshake is rate limited by address, which is tested separately
    for (let i = 0; i < 11; i++) {
      const d = h.svc.devAccess.startDevice({ client: 'vscode', name: `Laptop ${i}` });
      h.svc.devAccess.approve({ id: lone.user.id, name: lone.user.name } as any, d.userCode, lone.wid);
      tokens.push(h.svc.devAccess.collect(d.deviceCode).token!);
    }
    assert.equal((await tool(tokens[0]!).get('/api/dev/whoami')).status, 401, 'the oldest was retired');
    assert.equal((await tool(tokens[10]!).get('/api/dev/whoami')).status, 200);
    assert.equal(((await lone.client.get(lone.w('/dev-tokens'))).body.tokens as any[]).length, 10);
  });
});

describe('abuse of the public handshake', () => {
  it('slows down anyone who asks for codes in bulk, and caps how many wait at once', async () => {
    const t = h.client();
    let refused = 0;
    for (let i = 0; i < 30; i++) if ((await t.post('/api/device/start', {})).status === 429) refused++;
    assert.ok(refused > 0, 'the address limit kicks in');
    const polls: number[] = [];
    for (let i = 0; i < 50; i++) polls.push((await t.post('/api/device/token', { deviceCode: 'q'.repeat(43) })).status);
    assert.ok(polls.includes(429), 'and so does the polling limit');
  });

  it('serves the packaged VS Code extension .vsix binary directly without SPA HTML fallback', async () => {
    const okRes = await fetch(`${h.baseUrl}/downloads/agenthive-vscode.vsix`);
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-disposition') ?? '', /agenthive-vscode\.vsix/);
    const buf = Buffer.from(await okRes.arrayBuffer());
    assert.ok(buf.length > 5000, 'VSIX file is non-empty binary archive');
    assert.equal(buf[0], 0x50, 'starts with ZIP PK header P');
    assert.equal(buf[1], 0x4b, 'starts with ZIP PK header K');

    const miss = await fetch(`${h.baseUrl}/downloads/does-not-exist.vsix`);
    assert.equal(miss.status, 404);
  });
});
