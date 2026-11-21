// A real run of the desktop app in a virtual screen: setup page, "run on this computer", the real server under Electron's own Node,
// the security rules inside the real window, crash recovery, closing, quitting, and coming back with the data intact.
//   cd desktop && npm run build && xvfb-run -a npx tsx scripts/smoke.ts          (needs ../dist from "npm run build" in the project folder)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';

const root = path.resolve(__dirname, '..');
const shots = path.join(root, 'smoke-shots');
fs.mkdirSync(shots, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ahd-smoke-'));
const PORT = 38417;
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n       ${String((e as Error).message).split('\n').slice(0, 6).join('\n       ')}`);
  }
};
const until = async (fn: () => Promise<boolean> | boolean, what: string, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};
const healthy = async () => {
  try {
    return (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
};
// SMOKE_PACKAGED=release/linux-unpacked/agenthive tests the installed layout (the server and its packages inside the app) instead of the project folder.
const packaged = process.env.SMOKE_PACKAGED ? path.resolve(process.env.SMOKE_PACKAGED) : null;
const launch = () => electron.launch({ executablePath: packaged ?? path.join(root, 'node_modules', 'electron', 'dist', 'electron'), args: [...(packaged ? [] : [root]), '--no-sandbox', `--user-data-dir=${userData}`], env: { ...process.env, NODE_ENV: 'production' } as Record<string, string> });
const serverPids = () => {
  try {
    return execFileSync('pgrep', ['-f', packaged ? `${path.dirname(packaged)}/resources/server/dist/server/index.js` : `${path.resolve(root, '..')}/dist/server/index.js`]).toString().trim().split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
};

void (async () => {
let app!: ElectronApplication;
let page!: Page;
console.log('Desktop app smoke test (real Electron, virtual screen)');

await step('the first run shows the choice of cloud or this computer, and refuses an unsafe server address', async () => {
  app = await launch();
  page = await app.firstWindow();
  await page.getByRole('heading', { name: 'Welcome to AgentHive' }).waitFor({ timeout: 30_000 });
  await page.screenshot({ path: path.join(shots, '1-setup.png') });
  await page.getByLabel('Address of your AgentHive server').fill('http://example.com');
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('#cloud-error').getByText(/https/).waitFor();
  await page.getByLabel('Address of your AgentHive server').fill('https://nothing-here.invalid');
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.locator('#cloud-error').getByText(/Could not reach/).waitFor({ timeout: 20_000 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8').toString() || '{}').mode ?? null, null, 'nothing was saved');
});

await step('"Start on this computer" starts the real server and shows AgentHive', async () => {
  await page.getByRole('button', { name: 'Start on this computer' }).click();
  await until(() => page.url().startsWith('http://127.0.0.1:'), 'the window to move to the local server', 90_000);
  await page.getByRole('heading').first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: path.join(shots, '2-local-app.png') });
  assert.ok(await healthy());
  assert.ok(fs.existsSync(path.join(userData, 'data')), 'the data folder is in the app’s own folder');
});
const port = () => new URL(page.url()).port;

await step('inside the window the website has no Node, no app controls, and cannot leave', async () => {
  assert.equal(await page.evaluate(() => typeof (globalThis as any).require), 'undefined');
  assert.equal(await page.evaluate(() => typeof (globalThis as any).process), 'undefined');
  assert.equal(await page.evaluate(() => typeof (window as any).desktop), 'undefined', 'the setup page’s controls are not handed to the website');
  assert.equal(await page.evaluate(() => (window as any).agenthiveDesktop?.isDesktop), true);
  // opened links go to the browser, never into a new app window
  await app.evaluate(({ shell }) => { (globalThis as any).__opened = []; (shell as any).openExternal = async (u: string) => void (globalThis as any).__opened.push(u); });
  const here = page.url();
  await page.evaluate(() => window.open('https://example.org/x'));
  await page.evaluate(() => { location.href = 'https://example.org/y'; });
  await page.evaluate(() => { location.href = 'file:///etc/passwd'; });
  await page.waitForTimeout(800);
  assert.equal(page.url(), here, 'the window stayed on AgentHive');
  assert.equal((await app.windows()).length, 1);
  const opened: string[] = await app.evaluate(() => (globalThis as any).__opened);
  assert.deepEqual(opened.sort(), ['https://example.org/x', 'https://example.org/y']);
  // permissions other than the microphone and notifications are refused
  const geo = await page.evaluate(() => new Promise<string>((r) => navigator.geolocation.getCurrentPosition(() => r('granted'), (e) => r(`denied:${e.code}`), { timeout: 4000 })));
  assert.match(geo, /denied/);
});

await step('the app can be used: an account is made on this computer', async () => {
  const r = await page.evaluate(async () => (await fetch('/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a-very-good-password', name: 'Owner' }) })).status);
  assert.equal(r, 201);
});

await step('a crash of the server is repaired by itself and the account survives', async () => {
  const before = serverPids();
  assert.ok(before.length >= 1, 'found the server process');
  for (const p of before) process.kill(p, 'SIGKILL');
  await until(async () => !(await healthy()), 'the server to be gone', 10_000);
  await until(healthy, 'the server to come back', 60_000);
  const after = serverPids();
  assert.ok(after.length >= 1 && !after.some((p) => before.includes(p)), 'a new server process');
  await page.waitForTimeout(1500);
  const login = await page.evaluate(async () => (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a-very-good-password' }) })).status);
  assert.equal(login, 200);
});

await step('closing the window asks first (nothing silently stops the automations), and "Keep running" keeps everything', async () => {
  await app.evaluate(({ dialog }) => { (globalThis as any).__asked = 0; (dialog as any).showMessageBox = async () => { (globalThis as any).__asked++; return { response: 1 }; }; });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await until(async () => (await app.evaluate(() => (globalThis as any).__asked)) === 1, 'the question', 5000);
  assert.ok(await healthy(), 'the server is still running');
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
});

await step('quitting stops the server cleanly and the app exits', async () => {
  const proc = app.process();
  await app.evaluate(({ dialog }) => { (dialog as any).showMessageBox = async () => ({ response: 0 }); });
  const exited = new Promise<number | null>((r) => proc.once('exit', (c) => r(c)));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close()).catch(() => {});
  const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 30_000))]);
  assert.notEqual(code, 'timeout', 'the app exited');
  await until(async () => !(await healthy()), 'the server to stop', 15_000);
  assert.equal(serverPids().length, 0, 'no server process is left behind');
});

await step('starting again remembers the choice, goes straight in, and the account is still there', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
  assert.equal(cfg.mode, 'local');
  assert.equal(cfg.localPort, 38417, 'the saved port');
  assert.equal(fs.statSync(path.join(userData, 'config.json')).mode & 0o777, 0o600);
  app = await launch();
  page = await app.firstWindow();
  await until(() => page.url().startsWith('http://127.0.0.1:'), 'the window to open the local server', 90_000);
  const login = await page.evaluate(async () => (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'a-very-good-password' }) })).status);
  assert.equal(login, 200, 'the same key unlocks the same data');
  const secretFile = fs.readdirSync(userData).find((f) => f.startsWith('app-secret'));
  assert.ok(secretFile, 'the key is stored');
  if (secretFile === 'app-secret.txt') console.log('       (this machine has no OS key store, so the key is protected by file permissions only)');
  assert.ok(fs.existsSync(path.join(userData, 'logs', 'server.log')) && fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8').includes('AgentHive is running'));
  const log = fs.readFileSync(path.join(userData, 'logs', 'server.log'), 'utf8') + fs.readFileSync(path.join(userData, 'logs', 'desktop.log'), 'utf8');
  assert.ok(!/a-very-good-password/.test(log), 'no password in the logs');
});

await app.close().catch(() => {});
for (const p of serverPids()) process.kill(p, 'SIGKILL');
fs.rmSync(userData, { recursive: true, force: true });
console.log(failures ? `\n${failures} step(s) failed` : '\nall steps passed');
process.exit(failures ? 1 : 0);
})();
