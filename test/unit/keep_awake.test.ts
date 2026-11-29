import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../../server/lib/logger.ts';
import { keepAwakeTarget, startKeepAwake } from '../../server/lib/keep-awake.ts';

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** A logger that remembers what was said, so the test can read it. */
function recordingLog() {
  const lines: Array<{ level: string; msg: string }> = [];
  const base = createLogger({ silent: true });
  const log = {
    ...base,
    debug: (msg: string) => void lines.push({ level: 'debug', msg }),
    info: (msg: string) => void lines.push({ level: 'info', msg }),
    warn: (msg: string) => void lines.push({ level: 'warn', msg }),
    error: (msg: string) => void lines.push({ level: 'error', msg }),
    child: () => log,
  };
  return { log, lines };
}

describe('keep awake: when it runs and where it asks', () => {
  it('is on for Render (RENDER_EXTERNAL_URL) and asks the public address, every 10 minutes', () => {
    const t = keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'https://agenthive-dy89.onrender.com' }));
    assert.deepEqual(t, { url: 'https://agenthive-dy89.onrender.com/healthz', intervalMs: 600_000 });
  });

  it('stays off by itself anywhere else (laptop, other hosts, tests)', () => {
    assert.equal(keepAwakeTarget(env({})), null);
    assert.equal(keepAwakeTarget(env({ APP_URL: 'https://agents.example.com' })), null);
  });

  it('KEEP_AWAKE=0 switches it off even on Render (paid plans never sleep)', () => {
    for (const off of ['0', 'false', 'off', 'No']) assert.equal(keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEP_AWAKE: off })), null, off);
  });

  it('KEEP_AWAKE=1 turns it on for another host, using APP_URL', () => {
    assert.equal(keepAwakeTarget(env({ KEEP_AWAKE: '1', APP_URL: 'https://agents.example.com/' }))?.url, 'https://agents.example.com/healthz');
    assert.equal(keepAwakeTarget(env({ KEEP_AWAKE: '1' })), null, 'nothing to ask when there is no address');
  });

  it('KEEP_AWAKE_URL wins, and only the site address is used (no path, no query)', () => {
    const t = keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEP_AWAKE_URL: 'https://my.domain.in/some/page?x=1' }));
    assert.equal(t?.url, 'https://my.domain.in/healthz');
  });

  it('the interval is kept under Render’s 15 minutes and above one minute', () => {
    const at = (m: string) => keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEP_AWAKE_MINUTES: m }))?.intervalMs;
    assert.equal(at('5'), 300_000);
    assert.equal(at('60'), 14 * 60_000, 'a longer wish is cut back so the instance cannot fall asleep in between');
    assert.equal(at('0.1'), 60_000);
    assert.equal(at('abc'), 600_000);
    assert.equal(at('-3'), 600_000);
  });

  it('ignores an address that is not a web address', () => {
    assert.equal(keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'not a url' })), null);
    assert.equal(keepAwakeTarget(env({ RENDER_EXTERNAL_URL: 'ftp://x.onrender.com' })), null);
  });
});

describe('keep awake: asking, failing and stopping', () => {
  const on = env({ RENDER_EXTERNAL_URL: 'https://agenthive-dy89.onrender.com' });

  it('does nothing and returns nothing when it is not switched on', () => {
    const { log } = recordingLog();
    assert.equal(startKeepAwake({ env: env({}), log, fetcher: (async () => { throw new Error('must not be called'); }) as typeof fetch }), null);
  });

  it('asks the public /healthz repeatedly, says once that it works, and stops when told to', async () => {
    const { log, lines } = recordingLog();
    const urls: string[] = [];
    const fetcher = (async (u: any) => {
      urls.push(String(u));
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const k = startKeepAwake({ env: on, log, fetcher, timing: { firstMs: 5, intervalMs: 20 } })!;
    await sleep(120);
    k.stop();
    const n = urls.length;
    assert.ok(n >= 3, `asked ${n} times`);
    assert.ok(urls.every((u) => u === 'https://agenthive-dy89.onrender.com/healthz'));
    assert.equal(lines.filter((l) => /keep-awake: working/.test(l.msg)).length, 1, 'the success is announced once, not every time');
    assert.equal(k.status().failuresInARow, 0);
    assert.ok(k.status().lastOkAt);
    await sleep(80);
    assert.equal(urls.length, n, 'no more requests after stop()');
  });

  it('a failure is quiet, three in a row are called out with the reason and the way out, and recovery is noted', async () => {
    const { log, lines } = recordingLog();
    let mode: 'down' | 'up' = 'down';
    const fetcher = (async () => {
      if (mode === 'down') throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const k = startKeepAwake({ env: on, log, fetcher, timing: { firstMs: 2, intervalMs: 10 } })!;
    await until(() => k.status().failuresInARow >= 3, 'three failures in a row');
    await until(() => k.status().failuresInARow >= 5, 'two more failures');
    const warns = lines.filter((l) => l.level === 'warn');
    assert.equal(warns.length, 1, 'one warning for the run of failures, not one per failed request');
    assert.match(warns[0]!.msg, /could not look up the address/);
    assert.match(warns[0]!.msg, /outside uptime checker/);
    assert.match(warns[0]!.msg, /onrender\.com\/healthz/);
    mode = 'up';
    await until(() => k.status().failuresInARow === 0, 'the first answer after the outage');
    k.stop();
    assert.ok(lines.some((l) => /answers again/.test(l.msg)));
  });

  it('an error answer (the wrong address, a redirect, a crash) counts as a failure and says what came back', async () => {
    const { log, lines } = recordingLog();
    const fetcher = (async () => new Response('nope', { status: 502 })) as typeof fetch;
    const k = startKeepAwake({ env: on, log, fetcher, timing: { firstMs: 2, intervalMs: 10 } })!;
    await sleep(100);
    k.stop();
    assert.ok(k.status().failuresInARow >= 3);
    assert.match(lines.find((l) => l.level === 'warn')!.msg, /HTTP 502/);
  });

  it('never keeps the process alive and never throws into it', async () => {
    const { log } = recordingLog();
    const fetcher = (async () => { throw new Error('boom'); }) as typeof fetch;
    const k = startKeepAwake({ env: on, log, fetcher, timing: { firstMs: 1, intervalMs: 5 } })!;
    await sleep(40);
    k.stop();
    k.stop(); // stopping twice is fine
  });
});
