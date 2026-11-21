import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AgentHiveApi, ApiError, normalizeServerUrl } from '../src/core/api.ts';
import { applyItems, planApply } from '../src/core/apply.ts';
import { ChatController } from '../src/core/chat.ts';
import { buildContext, gitignoreMatcher } from '../src/core/context.ts';
import { runDeviceFlow } from '../src/core/device.ts';
import { cleanRelPath, resolveInside } from '../src/core/paths.ts';
import { parseFromWebview } from '../src/core/protocol.ts';
import { applyEvent, emptyView } from '../src/core/reducer.ts';
import { relativeTime } from '../src/core/text.ts';
import type { ChatEvent, EventsPage, Session } from '../src/core/types.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ahx-'));
const ev = (id: number, kind: string, agent = 'Analyst', text = '', data: any = null): ChatEvent => ({ id, turn: 1, agent, kind, text, data, createdAt: new Date().toISOString() });

describe('paths the AI may write to', () => {
  it('accepts normal project paths', () => {
    for (const ok of ['src/index.ts', './src/a.ts', 'README.md', '.env.example', '.github/workflows/ci.yml']) assert.equal(cleanRelPath(ok).ok, true, ok);
    assert.deepEqual(cleanRelPath('app\\main.py'), { ok: true, rel: 'app/main.py' });
  });
  it('refuses everything that could leave the project, hide, or touch secrets', () => {
    const bad = ['../x', 'a/../../b', '/etc/passwd', 'C:\\x', 'c:/x', '~/x', '.env', 'config/.env.local', '.git/config', 'x/.git/hooks/pre-commit', 'node_modules/x/i.js', 'keys/a.pem', 'id_rsa', 'a//b', 'a/./b', 'x\u0000y', 'x\ny', '', '  ', 'a /b', 'a/b.', 'y'.repeat(201), 'a/b/c/d/e/f/g/h/i', 'a|b', 'a:b', 7, null, undefined, {}];
    for (const b of bad) assert.equal(cleanRelPath(b as any).ok, false, String(b));
  });
  it('keeps writes inside the folder, even through links', () => {
    const root = tmp();
    const outside = tmp();
    fs.mkdirSync(path.join(root, 'src'));
    fs.symlinkSync(outside, path.join(root, 'escape'));
    fs.mkdirSync(path.join(root, 'folder'));
    const rootReal = fs.realpathSync(root);
    const ok = resolveInside(root, 'src/new/file.ts');
    assert.deepEqual(ok, { ok: true, abs: path.join(rootReal, 'src', 'new', 'file.ts') });
    for (const rel of ['escape/stolen.txt', 'escape', 'folder', '../up.txt']) assert.equal(resolveInside(root, rel).ok, false, rel);
    assert.equal(resolveInside(path.join(root, 'missing'), 'a.txt').ok, false);
  });
});

describe('applying files', () => {
  it('plans create, update and unchanged, refuses bad paths, writes only what is asked, and never touches outside', () => {
    const root = tmp();
    const outside = tmp();
    fs.writeFileSync(path.join(root, 'same.txt'), 'same\n');
    fs.writeFileSync(path.join(root, 'old.txt'), 'old\n');
    fs.symlinkSync(outside, path.join(root, 'link'));
    const plan = planApply(root, [
      { path: 'new/dir/a.ts', content: 'a\n' },
      { path: 'same.txt', content: 'same\n' },
      { path: 'old.txt', content: 'new\n' },
      { path: '../evil.txt', content: 'x' },
      { path: 'link/evil.txt', content: 'x' },
      { path: '.env', content: 'S=1' },
    ]);
    assert.deepEqual(plan.map((p) => p.action), ['create', 'same', 'update', 'refused', 'refused', 'refused']);
    assert.equal(plan[2]!.existing, 'old\n');
    assert.ok(plan.filter((p) => p.action === 'refused').every((p) => p.reason));
    const res = applyItems(root, plan);
    assert.deepEqual(res.written, ['new/dir/a.ts', 'old.txt']);
    assert.equal(fs.readFileSync(path.join(root, 'new/dir/a.ts'), 'utf8'), 'a\n');
    assert.equal(fs.readFileSync(path.join(root, 'old.txt'), 'utf8'), 'new\n');
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside the project');
    assert.equal(fs.existsSync(path.join(path.dirname(root), 'evil.txt')), false);
  });
  it('checks again at write time: a link made after planning is caught', () => {
    const root = tmp();
    const outside = tmp();
    const plan = planApply(root, [{ path: 'later/a.txt', content: 'x' }]);
    assert.equal(plan[0]!.action, 'create');
    fs.symlinkSync(outside, path.join(root, 'later'));
    const res = applyItems(root, plan);
    assert.equal(res.written.length, 0);
    assert.equal(res.failed.length, 1);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

describe('what the editor shares', () => {
  it('shares nothing unless allowed, and never secrets, dependencies, binaries or ignored files', () => {
    const names = ['package.json', 'src/a.ts', 'src/a.ts', '.env', 'config/.env.production', 'node_modules/x/i.js', '.git/HEAD', 'logo.png', 'dist/out.js', 'secrets/key.pem', 'notes/ignored.log', '../outside.txt', 'README.md'];
    const ignored = gitignoreMatcher('# comment\n*.log\n/private\n!keep.log\n');
    assert.deepEqual(buildContext({ names, ignored }, { names: false, active: false }), { note: 'Opened from VS Code' });
    const ctx = buildContext({ names, ignored }, { names: true, active: false });
    assert.deepEqual(ctx.tree, ['README.md', 'package.json', 'src/a.ts']);
    assert.equal(ctx.files, undefined);
  });
  it('caps names and the active file, and refuses an active .env', () => {
    const many = Array.from({ length: 900 }, (_, i) => `src/f${i}.ts`);
    assert.equal(buildContext({ names: many }, { names: true, active: false }).tree!.length, 400);
    const big = buildContext({ active: { path: 'src/a.ts', content: 'x'.repeat(50_000) } }, { names: false, active: true });
    assert.equal(big.files![0]!.content.length, 12_000);
    assert.equal(buildContext({ active: { path: '.env', content: 'SECRET=1' } }, { names: false, active: true }).files, undefined);
    assert.equal(buildContext({ active: { path: 'src/a.ts', content: 'x' } }, { names: false, active: false }).files, undefined);
  });
  it('understands the common .gitignore rules', () => {
    const m = gitignoreMatcher('node_modules\n*.log\n/build\ndocs/generated/\n');
    assert.equal(m('a/b/node_modules/x.js'), true);
    assert.equal(m('server.log'), true);
    assert.equal(m('build/x.js'), true);
    assert.equal(m('src/build/x.js'), false, 'anchored to the top');
    assert.equal(m('docs/generated/a.md'), true);
    assert.equal(m('src/a.ts'), false);
  });
});

describe('server addresses', () => {
  it('accepts https and local http only', () => {
    assert.equal(normalizeServerUrl('https://agenthive.example.com/'), 'https://agenthive.example.com');
    assert.equal(normalizeServerUrl(' http://localhost:3000/x '), 'http://localhost:3000');
    assert.equal(normalizeServerUrl('http://127.0.0.1:47380'), 'http://127.0.0.1:47380');
    for (const bad of ['http://example.com', 'ftp://x', 'javascript:alert(1)', 'https://user:pw@example.com', 'agenthive.example.com', '', 'file:///etc/passwd']) assert.equal(normalizeServerUrl(bad), null, bad);
    assert.throws(() => new AgentHiveApi('http://example.com'), /https/);
  });
});

describe('signing in with a code', () => {
  const server = (script: any[]) => {
    const seen: string[] = [];
    const fetch = async (url: string, init?: any) => {
      seen.push(`${init?.method} ${url.replace('https://hive.test', '')}`);
      if (url.endsWith('/api/device/start')) return { ok: true, status: 200, text: async () => JSON.stringify({ deviceCode: 'd'.repeat(43), userCode: 'BCDF-2345', verificationUrl: 'https://hive.test/connect/vscode?code=BCDF-2345', expiresInSec: 600, intervalSec: 3 }) };
      const next = script.shift();
      if (next instanceof Error) throw next;
      if (next?.http) return { ok: false, status: next.http, text: async () => JSON.stringify({ error: { code: 'rate_limited', message: 'slow' } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify(next) };
    };
    return { fetch, seen };
  };
  const approved = { status: 'approved', token: 'ahp_' + 'a'.repeat(43), expiresAt: '2027-01-01', workspace: { id: 'wsp_1', name: 'Co' }, user: { id: 'u', name: 'M', email: 'm@x.com' } };

  it('waits through pending and slow_down, then returns the token', async () => {
    const s = server([{ status: 'pending' }, { status: 'slow_down' }, { status: 'pending' }, approved]);
    const waits: number[] = [];
    let shown = '';
    const r = await runDeviceFlow('https://hive.test', 'VS Code', { fetch: s.fetch, sleep: async (ms) => void waits.push(ms), onCode: (c) => void (shown = c.userCode) });
    assert.equal(shown, 'BCDF-2345');
    assert.equal(r.token, approved.token);
    assert.deepEqual(waits, [3000, 3000, 5000, 5000], 'slow_down makes it wait longer');
  });
  it('survives a network blip and a rate limit', async () => {
    const s = server([new TypeError('fetch failed'), { http: 429 }, approved]);
    const r = await runDeviceFlow('https://hive.test', 'VS Code', { fetch: s.fetch, sleep: async () => {}, onCode: () => {} });
    assert.equal(r.status, 'approved');
  });
  it('says plainly when it was declined or expired', async () => {
    await assert.rejects(runDeviceFlow('https://hive.test', 'x', { fetch: server([{ status: 'denied' }]).fetch, sleep: async () => {}, onCode: () => {} }), /declined/);
    await assert.rejects(runDeviceFlow('https://hive.test', 'x', { fetch: server([{ status: 'expired' }]).fetch, sleep: async () => {}, onCode: () => {} }), /expired/);
  });
  it('can be cancelled', async () => {
    const ac = new AbortController();
    const s = server([{ status: 'pending' }]);
    await assert.rejects(runDeviceFlow('https://hive.test', 'x', { fetch: s.fetch, signal: ac.signal, sleep: async () => ac.abort(), onCode: () => {} }), (e: any) => e.name === 'AbortError');
  });
});

describe('the chat view', () => {
  it('builds up from events, ignores repeats and old ids, and skips kinds it does not know', () => {
    let v = emptyView();
    v = applyEvent(v, ev(1, 'user', 'You', 'Build a thing'));
    v = applyEvent(v, ev(2, 'status', 'Analyst', 'Reading your request…'));
    assert.deepEqual(v.activity, { agent: 'Analyst', text: 'Reading your request…' });
    assert.equal(v.items.length, 1, 'a "now doing" line is not a message');
    v = applyEvent(v, ev(3, 'thinking', 'Analyst', 'It is clear.'));
    assert.equal(v.activity, null, 'a result ends the "now doing" line');
    v = applyEvent(v, ev(3, 'thinking', 'Analyst', 'duplicate'));
    v = applyEvent(v, ev(2, 'thinking', 'Analyst', 'old'));
    v = applyEvent(v, ev(4, 'from_the_future', 'Analyst', '???'));
    assert.equal(v.items.length, 2);
    assert.equal(v.lastId, 4, 'the unknown event still moves the bookmark forward');
    v = applyEvent(v, ev(5, 'status', 'System', 'Gemini is busy. Trying again shortly.'));
    assert.equal(v.items.at(-1)!.kind, 'status', 'a System status stays visible');
    v = applyEvent(v, ev(6, 'file', 'Developer', 'Wrote src/a.ts', { path: 'src/a.ts', action: 'create', bytes: 12, purpose: 'The thing' }));
    assert.deepEqual(Object.keys(v.files), ['src/a.ts']);
  });
});

describe('messages from the chat page', () => {
  it('accepts well-formed messages and drops everything else', () => {
    assert.deepEqual(parseFromWebview({ type: 'send', text: 'hi' }), { type: 'send', text: 'hi' });
    assert.deepEqual(parseFromWebview({ type: 'apply', paths: 'all' }), { type: 'apply', paths: 'all' });
    assert.deepEqual(parseFromWebview({ type: 'answer', answers: [{ id: 'r1q1', answer: 'TS' }] }), { type: 'answer', answers: [{ id: 'r1q1', answer: 'TS' }] });
    const bad: unknown[] = [null, 5, 'x', {}, { type: 'nope' }, { type: 'send' }, { type: 'send', text: '   ' }, { type: 'send', text: 'x'.repeat(8001) }, { type: 'answer', answers: 'x' }, { type: 'answer', answers: [{ id: 1, answer: 'x' }] }, { type: 'apply', paths: [1] }, { type: 'apply', paths: Array(61).fill('a') }, { type: 'terminal', command: 'ls\nrm -rf /' }, { type: 'terminal', command: 5 }, { type: 'setContext', which: 'x', value: true }, { type: 'review', path: 'a'.repeat(201) }, { type: 'openChat' }];
    for (const b of bad) assert.equal(parseFromWebview(b), null, JSON.stringify(b)?.slice(0, 60));
  });
});

describe('the chat controller (against a scripted server)', () => {
  const session = (over: Partial<Session> = {}): Session => ({ id: 'eng_1', title: 'T', status: 'running', stage: 'clarify', turn: 1, source: 'vscode', error: null, llmCalls: 0, questions: [], mine: true, createdAt: '', updatedAt: '', ...over });
  const page = (events: ChatEvent[], status: Session['status'], extra: Partial<EventsPage> = {}): EventsPage => ({ events, lastId: events.at(-1)?.id ?? 0, status, stage: 'x', questions: [], ...extra });

  const fakeApi = (pages: (EventsPage | Error)[]) => {
    const afters: number[] = [];
    const api = {
      createSession: async () => session(),
      getSession: async () => ({ session: session({ status: 'done' }), lastEventId: 0, files: [] }),
      message: async () => session({ turn: 2 }),
      answer: async () => session(),
      retry: async () => session(),
      cancel: async () => session({ status: 'cancelled' }),
      files: async () => [],
      events: async (_w: string, _i: string, after: number) => {
        afters.push(after);
        const p = pages.shift();
        if (!p) return page([], 'done');
        if (p instanceof Error) throw p;
        return p;
      },
    };
    return { api: api as unknown as AgentHiveApi, afters };
  };
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(fn(), 'condition not reached');
  };

  it('follows a chat to the end, resuming from the last event it saw, and then stops asking', async () => {
    const { api, afters } = fakeApi([page([ev(1, 'user', 'You', 'hi'), ev(2, 'thinking')], 'running'), page([ev(3, 'done', 'Architect', 'Built')], 'done')]);
    const views: string[] = [];
    const c = new ChatController(api, 'wsp_1', { onView: (v) => views.push(v.status), onSignedOut: () => assert.fail('signed out'), waitSec: 0 });
    await c.start('Build a thing');
    await until(() => c.view.status === 'done' && afters.length >= 3);
    assert.deepEqual(afters.slice(0, 3), [0, 2, 3], 'each request resumes after the last event seen');
    assert.equal(c.view.items.length, 3);
    const n = afters.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(afters.length, n, 'a finished chat is not polled forever');
  });

  it('goes offline and comes back, without losing its place', async () => {
    const { api, afters } = fakeApi([page([ev(1, 'user')], 'running'), new ApiError(0, 'unreachable', 'offline'), new ApiError(0, 'unreachable', 'offline'), page([ev(2, 'done', 'Architect')], 'done')]);
    const seen = new Set<string>();
    const c = new ChatController(api, 'wsp_1', { onView: (v) => seen.add(v.connection), onSignedOut: () => {}, sleep: async () => {}, waitSec: 0 });
    await c.start('x');
    await until(() => c.view.status === 'done');
    assert.ok(seen.has('offline') && c.view.connection === 'ok');
    assert.deepEqual(afters.slice(0, 4), [0, 1, 1, 1]);
  });

  it('reports being signed out, and refuses a follow-up while the team is busy', async () => {
    const { api } = fakeApi([new ApiError(401, 'unauthorized', 'no')]);
    let out = 0;
    const c = new ChatController(api, 'wsp_1', { onView: () => {}, onSignedOut: () => out++, waitSec: 0 });
    await c.start('x');
    await until(() => out === 1);
    await assert.rejects(c.send('more'), /still working/);
  });

  it('stops polling when closed', async () => {
    const { api, afters } = fakeApi([page([ev(1, 'user')], 'running'), page([ev(2, 'thinking')], 'running'), page([ev(3, 'thinking')], 'running')]);
    const c = new ChatController(api, 'wsp_1', { onView: () => {}, onSignedOut: () => {}, sleep: async () => {}, waitSec: 0 });
    await c.start('x');
    c.dispose();
    const n = afters.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(afters.length <= n + 1);
  });
});

describe('small helpers', () => {
  it('says how long ago', () => {
    const now = Date.parse('2026-11-20T12:00:00Z');
    assert.equal(relativeTime('2026-11-20T11:59:50Z', now), 'just now');
    assert.equal(relativeTime('2026-11-20T11:30:00Z', now), '30 min ago');
    assert.equal(relativeTime('2026-11-20T08:00:00Z', now), '4 h ago');
    assert.equal(relativeTime('2026-11-17T12:00:00Z', now), '3 d ago');
    assert.equal(relativeTime(null), '');
    assert.equal(relativeTime('garbage'), '');
  });
});
