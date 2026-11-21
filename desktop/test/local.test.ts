import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { buildServerEnv, choosePort, portIsFree, resolveServerEntry } from '../src/local';
import { probeServer } from '../src/probe';
import { lineSplitter } from '../src/logfile';
import { Supervisor, type ChildHandle } from '../src/supervisor';

const root = path.resolve(__dirname, '..', '..');
const entry = path.join(root, 'dist', 'server', 'index.js');
const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('starting the local server', () => {
  it('gives it only what it needs, and keeps it on this computer', () => {
    const env = buildServerEnv({ PATH: '/usr/bin', HOME: '/home/a', GEMINI_API_KEY: 'AIzaLeak', APP_SECRET: 'wrong', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '', SECRET_TOKEN: 'x', HTTPS_PROXY: 'http://proxy:3128' }, { port: 38417, dataDir: '/data/agenthive', secret: 's'.repeat(40) });
    assert.equal(env.HOST, '127.0.0.1', 'reachable only from this computer');
    assert.equal(env.PORT, '38417');
    assert.equal(env.APP_SECRET, 's'.repeat(40), 'the app’s own key, not one from the person’s shell');
    assert.equal(env.APP_URL, 'http://127.0.0.1:38417');
    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(env.COOKIE_SECURE, 'false');
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.HTTPS_PROXY, 'http://proxy:3128');
    for (const leaked of ['GEMINI_API_KEY', 'SECRET_TOKEN', 'NODE_OPTIONS']) assert.equal(env[leaked], undefined, `${leaked} must not be passed on`);
  });

  it('finds the server program, installed or in development', () => {
    const has = new Set(['/res/server/dist/server/index.js', '/repo/dist/server/index.js']);
    const exists = (p: string) => has.has(p.replace(/\\/g, '/'));
    assert.equal(resolveServerEntry({ packaged: true, resourcesPath: '/res', devRoot: '/repo', exists })?.replace(/\\/g, '/'), '/res/server/dist/server/index.js');
    assert.equal(resolveServerEntry({ packaged: false, resourcesPath: '/res', devRoot: '/repo', exists })?.replace(/\\/g, '/'), '/repo/dist/server/index.js');
    assert.equal(resolveServerEntry({ packaged: true, resourcesPath: '/nowhere', devRoot: '/repo', exists }), null);
  });

  it('uses the saved port when it is free and the next free one when it is not', async () => {
    const busy = net.createServer();
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
    const p = (busy.address() as net.AddressInfo).port;
    assert.equal(await portIsFree(p), false);
    const chosen = await choosePort(p);
    assert.ok(chosen > p && chosen < p + 50);
    assert.equal(await choosePort(p, async (x) => x === p + 3), p + 3);
    await assert.rejects(() => choosePort(p, async () => false), /No free port/);
    busy.close();
  });
});

describe('asking an address whether it is AgentHive', () => {
  const serve = (handler: http.RequestListener) =>
    new Promise<{ url: string; close: () => void }>((resolve) => {
      const s = http.createServer(handler);
      s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`, close: () => s.close() }));
    });
  it('accepts a real health answer and explains every other kind of answer', async () => {
    const good = await serve((_q, res) => res.setHeader('content-type', 'application/json').end('{"ok":true}'));
    assert.deepEqual(await probeServer(good.url), { ok: true });
    good.close();
    for (const [name, h, re] of [
      ['a web page', (_q: any, res: any) => res.end('<html>hi</html>'), /not an AgentHive server/],
      ['an error', (_q: any, res: any) => { res.statusCode = 502; res.end('bad gateway'); }, /status 502/],
      ['a redirect', (_q: any, res: any) => { res.statusCode = 302; res.setHeader('location', 'https://elsewhere.example.com/'); res.end(); }, /redirects/],
      ['ok:false', (_q: any, res: any) => res.end('{"ok":false}'), /not an AgentHive server/],
    ] as const) {
      const s = await serve(h);
      const r = await probeServer(s.url);
      assert.equal(r.ok, false, name);
      if (!r.ok) assert.match(r.reason, re, name);
      s.close();
    }
    const hang = await serve(() => {});
    const slow = await probeServer(hang.url, 300);
    assert.equal(slow.ok, false);
    if (!slow.ok) assert.match(slow.reason, /too long/);
    hang.close();
    const closed = await probeServer('http://127.0.0.1:1');
    assert.equal(closed.ok, false);
    if (!closed.ok) assert.match(closed.reason, /Could not reach/);
  });
});

describe('the real server, kept alive by the supervisor', { skip: fs.existsSync(entry) ? false : 'run "npm run build" in the project folder first' }, () => {
  it('starts, answers, comes back after being killed with its data intact, and stops on request', { timeout: 120_000 }, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahd-real-'));
    dirs.push(dataDir);
    const port = await choosePort(39100);
    const env = { ...buildServerEnv(process.env, { port, dataDir, secret: 'k'.repeat(48) }), ELECTRON_RUN_AS_NODE: undefined } as NodeJS.ProcessEnv; // plain node here; Electron's node in the app
    const lines: string[] = [];
    const pids: number[] = [];
    const launch = (): ChildHandle => {
      const c = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      pids.push(c.pid!);
      const split = lineSplitter((l) => lines.push(l));
      return {
        kill: (s) => void c.kill(s),
        onExit: (cb) => c.on('exit', cb),
        onOutput: (cb) => {
          c.stdout!.on('data', (d) => cb(String(d)));
          c.stderr!.on('data', (d) => cb(String(d)));
          c.stdout!.on('data', (d) => split.push(String(d)));
        },
      };
    };
    const sup = new Supervisor({ launch, log: () => {}, probe: async () => (await probeServer(`http://127.0.0.1:${port}`, 2000)).ok }, { backoffMs: [200], probeEveryMs: 200, watchEveryMs: 1000 });
    const until = async (state: string, ms = 60_000) => {
      const end = Date.now() + ms;
      while (sup.state !== state) {
        if (Date.now() > end) assert.fail(`still ${sup.state} after ${ms} ms; log: ${lines.slice(-8).join(' | ')}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    sup.start();
    await until('running');
    // the server is the real one: it answers and its web app is served
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<div id="root">/);
    // it listens on this computer only
    const outside = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4');
    if (outside) assert.equal((await probeServer(`http://${outside.address}:${port}`, 1000)).ok, false, 'not reachable from the network');
    // make an account so there is data to keep
    const signup = await fetch(`http://127.0.0.1:${port}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a-very-good-password', name: 'Owner' }) });
    assert.equal(signup.status, 201);
    assert.ok(fs.readdirSync(dataDir).some((f) => f.endsWith('.db') || f.endsWith('.sqlite')), 'the database is in the data folder');
    // kill it the hard way, as a crash would
    process.kill(pids[0]!, 'SIGKILL');
    await until('backoff', 10_000);
    await until('running');
    assert.equal(pids.length, 2);
    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a-very-good-password' }) });
    assert.equal(login.status, 200, 'the account is still there after the restart');
    await sup.stop();
    assert.equal(sup.state, 'stopped');
    assert.equal((await probeServer(`http://127.0.0.1:${port}`, 500)).ok, false, 'it is really stopped');
    assert.ok(lines.some((l) => /AgentHive is running/.test(l)), 'its log lines are captured');
    assert.ok(!lines.join('\n').includes('k'.repeat(48)), 'the key never appears in its output');
  });
});
