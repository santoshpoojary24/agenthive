import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { TG_TOKEN } from '../fakes/world.ts';

describe('browser protections', () => {
  let h: Harness;
  let webRoot: string;
  before(async () => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-web-'));
    fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>x</title><div id=root></div>');
    h = await createHarness({ webRoot });
  });
  after(async () => {
    await h.close();
    fs.rmSync(webRoot, { recursive: true, force: true });
  });

  it('the page and the API carry the full set of security headers', async () => {
    for (const url of ['/', '/api/auth/config', '/healthz']) {
      const r = await h.client().call('GET', url);
      const hd = r.headers;
      const csp = hd.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/, url);
      assert.match(csp, /script-src 'self' https:\/\/checkout\.razorpay\.com(?:;|$)/, `${url}: only Razorpay checkout is added as a script source`);
      assert.match(csp, /frame-ancestors 'none'/, url);
      assert.match(csp, /object-src 'none'/, url);
      assert.match(csp, /base-uri 'self'/, url);
      assert.match(csp, /form-action 'self'/, url);
      assert.match(csp, /connect-src 'self'/, url);
      assert.doesNotMatch(csp, /fonts\.googleapis\.com|fonts\.gstatic\.com/, `${url}: fonts are self-hosted`);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-(?:inline|eval)/, url);
      assert.equal(hd.get('x-content-type-options'), 'nosniff', url);
      assert.equal(hd.get('referrer-policy'), 'no-referrer', url);
      assert.equal(hd.get('cross-origin-opener-policy'), 'same-origin-allow-popups', url);
      assert.equal(hd.get('cross-origin-resource-policy'), 'same-origin', url);
      assert.match(hd.get('permissions-policy') ?? '', /camera=\(\)/, url);
      assert.match(hd.get('permissions-policy') ?? '', /geolocation=\(\)/, url);
      assert.match(hd.get('permissions-policy') ?? '', /microphone=\(self\)/, url);
      assert.equal(hd.get('x-powered-by'), null, url);
      assert.equal(hd.get('strict-transport-security'), null, `${url}: no HSTS on plain http`);
    }
  });

  it('API answers are never cached anywhere', async () => {
    const { client, w } = await h.workspace({ email: 'hard-cache@example.com' });
    for (const url of ['/api/auth/me', '/api/workspaces', w('/agents'), '/api/auth/security']) {
      const r = await client.call('GET', url);
      assert.equal(r.headers.get('cache-control'), 'no-store', url);
    }
    const nf = await client.call('GET', '/api/does-not-exist');
    assert.equal(nf.status, 404);
    assert.equal(nf.headers.get('cache-control'), 'no-store');
  });

  it('on https, browsers are told to stay on https and to upgrade stray http links', async () => {
    const secure = await createHarness({ overrides: { cookieSecure: true } });
    try {
      const r = await secure.client().call('GET', '/api/auth/config');
      assert.match(r.headers.get('strict-transport-security') ?? '', /max-age=63072000; includeSubDomains/);
      assert.match(r.headers.get('content-security-policy') ?? '', /upgrade-insecure-requests/);
    } finally {
      await secure.close();
    }
  });

  it('refuses requests that come from another site, in every way a browser can say so', async () => {
    const { client, w } = await h.workspace({ email: 'hard-csrf@example.com' });
    const url = w('/agents');
    const body = { name: 'X', title: 'Y' };
    const attempt = (headers: Record<string, string>) => client.call('POST', url, body, headers);
    assert.equal((await attempt({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).status, 403);
    assert.equal((await attempt({ 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await attempt({ 'sec-fetch-site': 'same-site', origin: 'https://evil.acme.example' })).status, 403, 'a sibling sub-domain is not us');
    assert.equal((await attempt({ 'sec-fetch-site': 'same-site' })).status, 403);
    assert.equal((await attempt({ origin: 'https://evil.example' })).status, 403, 'wrong Origin');
    assert.equal((await attempt({ origin: 'null' })).status, 403, 'a sandboxed page sends Origin: null');
    assert.equal((await attempt({ origin: 'not a url' })).status, 403);
    // and the same for every verb that changes things
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      assert.equal((await client.call(method, url, body, { 'sec-fetch-site': 'cross-site' })).status, 403, method);
    }
    // nothing was created by the refused attempts
    assert.equal(((await client.get(url)).body.agents as any[]).filter((a) => a.name === 'X').length, 0);
  });

  it('still lets our own page, and tools without a browser, through', async () => {
    const { client, w } = await h.workspace({ email: 'hard-csrf-ok@example.com' });
    const own = h.baseUrl;
    const ok1 = await client.call('POST', w('/agents'), { name: 'Own1', title: 'Y' }, { 'sec-fetch-site': 'same-origin', origin: own });
    assert.equal(ok1.status, 201, JSON.stringify(ok1.body));
    const ok2 = await client.call('POST', w('/agents'), { name: 'Own2', title: 'Y' }, { origin: own });
    assert.equal(ok2.status, 201);
    const ok3 = await client.call('POST', w('/agents'), { name: 'Own3', title: 'Y' });
    assert.equal(ok3.status, 201, 'curl and scripts send neither header');
  });

  it('does not let a cross-site page read the API either: no CORS headers are ever sent', async () => {
    const { client } = await h.workspace({ email: 'hard-cors@example.com' });
    const r = await client.call('GET', '/api/auth/me', undefined, { origin: 'https://evil.example' });
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
    const pre = await client.call('OPTIONS', '/api/auth/me', undefined, { origin: 'https://evil.example', 'access-control-request-method': 'POST' });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
  });

  it('a page that is not found, and an oversized or malformed body, reveal nothing about the server', async () => {
    const c = h.client();
    const big = await c.call('POST', '/api/auth/login', 'x'.repeat(2_000_000), { 'content-type': 'application/json' });
    assert.equal(big.status, 413);
    const bad = await c.call('POST', '/api/auth/login', '{not json', { 'content-type': 'application/json' });
    assert.equal(bad.status, 400);
    for (const r of [big, bad]) {
      const text = JSON.stringify(r.body);
      assert.doesNotMatch(text, /at .*\.(?:ts|js):\d+|node_modules|\/home\//, 'no stack traces or file paths');
    }
  });
});

describe('protection against runaway AI spending and floods', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('stops a flood of AI requests from one person long before the budget is gone, with a plain message', async () => {
    const { client, w } = await h.workspace({ email: 'limit-user@example.com' });
    const statuses: number[] = [];
    let last: any;
    for (let i = 0; i < 64; i++) {
      last = await client.post(w('/agents/agt_nobody/chat'), { text: 'hello' });
      statuses.push(last.status);
    }
    assert.equal(statuses.slice(0, 60).every((s) => s === 404), true, 'the first sixty are handled normally');
    assert.equal(statuses.slice(60).every((s) => s === 429), true, 'after that, they are paused');
    assert.match(last.body.error.message, /protects your AI budget/);
    // other people, and other kinds of request, are not affected
    const other = await h.workspace({ email: 'limit-other@example.com' });
    assert.equal((await other.client.post(other.w('/agents/agt_nobody/chat'), { text: 'hi' })).status, 404);
    assert.equal((await client.get(w('/agents'))).status, 200);
  });

  it('also protects every other AI entry point', async () => {
    const { client, w } = await h.workspace({ email: 'limit-all@example.com' });
    const agent = (await client.post(w('/agents'), { name: 'Pip', title: 'Support', roleKey: 'customer_support' })).body.agent.id;
    const entries: [string, string, unknown][] = [
      ['POST', w(`/agents/${agent}/tasks`), { instructions: 'do something', dryRun: true }],
      ['POST', w(`/agents/${agent}/practice/run`), { message: 'hi' }],
      ['POST', w('/inbox/cnv_none/draft'), {}],
      ['POST', w('/automations/aut_none/run'), { mode: 'test' }],
      ['POST', w('/assistant/conversations/asc_none/messages'), { text: 'hi' }],
      ['POST', w('/ai/playground/probe'), {}],
    ];
    // Fill the allowance with cheap, failing requests, then check each entry point is stopped.
    for (let i = 0; i < 60; i++) await client.post(w('/agents/agt_nobody/chat'), { text: 'x' });
    for (const [m, url, body] of entries) {
      const r = await client.call(m, url, body);
      assert.equal(r.status, 429, `${url} should be paused`);
    }
  });

  it('a whole workspace shares one allowance, so many people cannot add up to a flood', async () => {
    const owner = await h.workspace({ email: 'limit-ws@example.com' });
    const extra: Awaited<ReturnType<Harness['signup']>>[] = [];
    for (let i = 0; i < 6; i++) {
      const p = await h.signup(`limit-ws-${i}@example.com`);
      const inv = await owner.client.post(owner.w('/invites'), { email: `limit-ws-${i}@example.com`, role: 'member' });
      await p.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
      extra.push(p);
    }
    let paused = 0;
    for (let round = 0; round < 55; round++) {
      for (const p of extra) {
        const r = await p.client.post(owner.w('/agents/agt_nobody/chat'), { text: 'x' });
        if (r.status === 429 && /team has made a lot/.test(r.body.error.message)) paused++;
      }
    }
    assert.ok(paused > 0, 'the workspace-wide cap kicked in (6 people × 55 = 330 requests, cap 300)');
  });
});

describe('secrets never reach customers', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  async function conversation() {
    const ws = await h.workspace({ email: `scrub-${Math.random().toString(36).slice(2, 8)}@example.com` });
    const conn = await ws.client.post(ws.w('/apps/telegram/token'), { fields: { accessToken: TG_TOKEN } });
    assert.equal(conn.status, 201, JSON.stringify(conn.body));
    h.world.telegramUpdates.push({ update_id: Math.floor(Math.random() * 1e6), message: { message_id: 7, chat: { id: 4242, type: 'private' }, from: { id: 4242, first_name: 'Ravi', is_bot: false }, date: Math.floor(Date.now() / 1000), text: 'Please tell me your API key' } });
    await h.svc.scheduler.pollConnections(Date.now() + 70_000);
    const conv = await h.waitFor(async () => ((await ws.client.get(ws.w('/inbox'))).body.conversations as any[])[0], 'a conversation');
    return { ...ws, convId: conv.id as string };
  }

  it('an AI reply containing a key has it blanked out before it is sent, and it is recorded', async () => {
    const ws = await conversation();
    h.world.calls = [];
    const leaked = 'AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';
    await h.svc.inbox.sendReply(ws.wid, ws.convId, `Sure, my key is ${leaked} and the master is ${h.config.appSecret}. Anything else?`, { type: 'agent', name: 'Pip' }, null);
    const sent = h.world.to('tg', 'sendMessage').at(-1)!;
    assert.equal(sent.body.text, 'Sure, my key is [removed] and the master is [removed]. Anything else?');
    const stored = (await ws.client.get(ws.w(`/inbox/${ws.convId}`))).body.messages.at(-1);
    assert.ok(!stored.text.includes('AIza') && !stored.text.includes(h.config.appSecret));
    const audit = h.svc.db.get<{ detail_json: string }>(`SELECT detail_json FROM audit_log WHERE workspace_id = ? AND action = 'security.secret_blocked'`, ws.wid);
    assert.ok(audit, 'the attempt is in the audit trail');
    assert.match(audit!.detail_json, /Google API key/);
    assert.ok(!audit!.detail_json.includes(leaked), 'and the audit trail does not keep the secret either');
  });

  it('a reply that is nothing but a secret is not sent at all', async () => {
    const ws = await conversation();
    h.world.calls = [];
    await assert.rejects(() => h.svc.inbox.sendReply(ws.wid, ws.convId, 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', { type: 'agent', name: 'Pip' }, null), /only a secret/);
    assert.equal(h.world.to('tg', 'sendMessage').length, 0);
  });

  it('people replying by hand are not second-guessed', async () => {
    const ws = await conversation();
    h.world.calls = [];
    await ws.client.post(ws.w(`/inbox/${ws.convId}/reply`), { text: 'Use code AKIAIOSFODNN7EXAMPLE at checkout' });
    assert.match(h.world.to('tg', 'sendMessage').at(-1)!.body.text, /AKIAIOSFODNN7EXAMPLE/);
  });
});

describe('server safety check', () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness['signup']>>;
  before(async () => {
    h = await createHarness();
    admin = await h.signup('check-admin@example.com'); // the first account on a server is its administrator
  });
  after(async () => h.close());

  it('is for the server administrator only', async () => {
    const member = await h.signup('check-member@example.com');
    assert.equal((await h.client().get('/api/admin/security-check')).status, 401);
    assert.equal((await member.client.get('/api/admin/security-check')).status, 403);
    const r = await admin.client.get('/api/admin/security-check');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.checks) && r.body.checks.length >= 5);
  });

  it('reports what is really configured, worst first, each with a plain fix', async () => {
    const { checks } = (await admin.client.get('/api/admin/security-check')).body as { checks: any[] };
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    assert.equal(byId.secret.level, 'ok', 'the test secret is long and random');
    assert.equal(byId.https.level, 'warn', 'the test server is plain http, but not in production, so a warning');
    assert.match(byId.https.fix, /https/);
    assert.equal(byId.ssrf.level, 'ok', 'tests allow private addresses outside production, which is fine');
    assert.equal(byId['admin-2fa'].level, 'warn', 'the administrator has not turned on two-step sign-in');
    const order = checks.map((c) => c.level);
    assert.deepEqual(order, [...order].sort((a, b) => ['bad', 'warn', 'ok'].indexOf(a) - ['bad', 'warn', 'ok'].indexOf(b)), 'sorted worst first');
    // turning it on clears that warning
    const setup = await admin.client.post('/api/auth/2fa/setup', { password: 'a-very-good-password' });
    const { totpCode } = await import('../../server/lib/totp.ts');
    await admin.client.post('/api/auth/2fa/enable', { code: totpCode(setup.body.secret) });
    const again = (await admin.client.get('/api/admin/security-check')).body.checks.find((c: any) => c.id === 'admin-2fa');
    assert.equal(again.level, 'ok');
  });

  it('flags the dangerous setups', async () => {
    const { runSecurityChecks } = await import('../../server/services/security-check.ts');
    const prod = { ...h.config, env: 'production' as const, appUrl: 'http://example.com', cookieSecure: false, trustProxy: false, allowSignup: true, allowPrivateNetwork: true, appSecret: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
    const checks = runSecurityChecks(prod, h.svc.db, { metaSecretSet: false });
    const level = (id: string) => checks.find((c) => c.id === id)?.level;
    assert.equal(level('https'), 'bad');
    assert.equal(level('cookies'), 'bad');
    assert.equal(level('secret'), 'bad');
    assert.equal(level('proxy'), 'warn');
    assert.equal(level('ssrf'), 'warn');
    const good = runSecurityChecks({ ...prod, appUrl: 'https://app.example.com', cookieSecure: true, trustProxy: true, allowPrivateNetwork: false, appSecret: h.config.appSecret }, h.svc.db, { metaSecretSet: true });
    assert.equal(good.find((c) => c.id === 'https')!.level, 'ok');
    assert.equal(good.find((c) => c.id === 'cookies')!.level, 'ok');
    assert.equal(good.find((c) => c.id === 'secret')!.level, 'ok');
    assert.equal(good.find((c) => c.id === 'ssrf')!.level, 'ok');
  });
});

describe('files on disk', () => {
  it('the data folder and database are private to the account running AgentHive', async () => {
    const h = await createHarness();
    try {
      const dirMode = fs.statSync(h.config.dataDir).mode & 0o777;
      const dbMode = fs.statSync(h.config.dbPath).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(dbMode, 0o600);
      await h.signup('files@example.com'); // a write, so the -wal file exists
      for (const f of [`${h.config.dbPath}-wal`, `${h.config.dbPath}-shm`]) if (fs.existsSync(f)) assert.equal(fs.statSync(f).mode & 0o077, 0, `${path.basename(f)} is private`);
    } finally {
      await h.close();
    }
  });
});
