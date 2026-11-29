import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { createHarness, metaSignature, type Client, type Harness } from '../helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN } from '../fakes/world.ts';
import { servePrecompressed } from '../../server/http/precompressed.ts';
import { Db } from '../../server/db/index.ts';

/** A plain request that does not decode the answer, so we see exactly what travels over the wire. */
function fetchRaw(port: number, p: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

describe('pre-compressed app files', () => {
  let dir: string;
  let server: http.Server;
  let port: number;
  const js = 'export const hello = "world";\n'.repeat(200);

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-pre-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), js);
    fs.writeFileSync(path.join(dir, 'assets', 'app.js.br'), zlib.brotliCompressSync(Buffer.from(js)));
    fs.writeFileSync(path.join(dir, 'assets', 'app.js.gz'), zlib.gzipSync(Buffer.from(js)));
    fs.writeFileSync(path.join(dir, 'assets', 'plain.js'), js); // no compressed copy
    fs.writeFileSync(path.join(dir, 'secret.js.br'), zlib.brotliCompressSync(Buffer.from('top secret')));
    const app = express();
    app.use('/assets', servePrecompressed(path.join(dir, 'assets'), 'public, max-age=31536000, immutable'));
    app.use('/assets', express.static(path.join(dir, 'assets')));
    app.use((_req, res) => res.status(404).send('nope'));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends the Brotli copy to a browser that accepts it, with long-lived caching', async () => {
    const r = await fetchRaw(port, '/assets/app.js', { 'accept-encoding': 'gzip, deflate, br' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    assert.equal(r.headers['vary'], 'Accept-Encoding');
    assert.match(String(r.headers['content-type']), /javascript/);
    assert.match(String(r.headers['cache-control']), /immutable/);
    assert.equal(zlib.brotliDecompressSync(r.body).toString(), js);
    assert.ok(r.body.length < js.length / 5, 'much smaller than the original');
  });

  it('falls back to gzip, then to the plain file', async () => {
    const gz = await fetchRaw(port, '/assets/app.js', { 'accept-encoding': 'gzip' });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(gz.body).toString(), js);
    const plain = await fetchRaw(port, '/assets/app.js', { 'accept-encoding': 'identity' });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), js);
    const noCopy = await fetchRaw(port, '/assets/plain.js', { 'accept-encoding': 'br' });
    assert.equal(noCopy.status, 200);
    assert.equal(noCopy.headers['content-encoding'], undefined, 'no compressed copy exists, so the normal handler answers');
  });

  it('answers a repeat visit with 304 Not Modified', async () => {
    const first = await fetchRaw(port, '/assets/app.js', { 'accept-encoding': 'br' });
    const again = await fetchRaw(port, '/assets/app.js', { 'accept-encoding': 'br', 'if-none-match': String(first.headers.etag) });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
  });

  it('cannot be used to read files outside the assets folder', async () => {
    for (const p of ['/assets/..%2fsecret.js', '/assets/../secret.js', '/assets/%2e%2e/secret.js', '/assets/..%5csecret.js']) {
      const r = await fetchRaw(port, p, { 'accept-encoding': 'br' });
      assert.notEqual(r.headers['content-encoding'], 'br', p);
      assert.ok(!r.body.toString().includes('top secret'), p);
    }
  });
});

describe('the server compresses what it sends and answers repeat polls from memory', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let baseUrl: string;
  let n = 0;

  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    baseUrl = (h as any).baseUrl ?? '';
    await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } });
  });
  after(async () => h.close());

  const dm = async (from: string) => {
    const raw = JSON.stringify({ object: 'instagram', entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid: `mid.pf${++n}`, text: 'Hello' } }] }] });
    await c.raw('POST', '/webhooks/instagram', raw, { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) });
    await h.idle();
  };

  it('compresses larger JSON answers when the browser accepts it, and leaves tiny ones alone', async () => {
    const big = await c.raw('GET', w('/agent-templates'), undefined, { 'accept-encoding': 'gzip' });
    assert.equal(big.status, 200);
    assert.equal(big.headers.get('content-encoding'), 'gzip');
    assert.equal(big.headers.get('cache-control'), 'no-store', 'API answers are still never cached');
    const body = (await big.json()) as { templates: unknown[] };
    assert.ok(body.templates.length > 0, 'and it still decodes to the same data');
    const tiny = await c.raw('GET', '/healthz', undefined, { 'accept-encoding': 'gzip' });
    assert.equal(tiny.headers.get('content-encoding'), null);
  });

  it('the workspace summary costs no database queries while nothing changes, and is fresh the moment something does', async () => {
    const db = h.svc.db;
    const cost = async () => {
      const b = db.stats().queries;
      const r = await c.get(w(''));
      assert.equal(r.status, 200);
      return { queries: db.stats().queries - b, body: r.body };
    };
    await db.run('SELECT 1'); // any earlier write must not be mistaken for a change below
    const first = await cost();
    assert.equal(first.body.counts.inboxUnread, 0);
    const repeat = await cost();
    // Both pay for the sign-in check; only the first one builds the summary (13 queries at the time of writing).
    assert.ok(first.queries - repeat.queries >= 10, `first poll ${first.queries} queries, repeat ${repeat.queries}`);
    assert.deepEqual(repeat.body, first.body);
    await dm('PF_1');
    const after = await c.get(w(''));
    assert.equal(after.body.counts.inboxUnread, 1, 'a new message shows up on the very next poll');
  });

  it('the Home overview is answered from memory too, and updates after a change', async () => {
    const db = h.svc.db;
    const a = await c.get(w('/overview'));
    assert.equal(a.status, 200);
    const before = db.stats().queries;
    const b = await c.get(w('/overview'));
    const used = db.stats().queries - before;
    assert.ok(used <= 6, `a repeat used ${used} queries (it used 28 before)`);
    assert.deepEqual(b.body, a.body);
    const agents = a.body.numbers.activeAutomations;
    await c.post(w('/knowledge'), { name: 'Hours', content: 'We open at 9.' });
    const changed = await c.get(w('/overview'));
    assert.equal(changed.status, 200);
    assert.notDeepEqual(changed.body.setup, a.body.setup);
    assert.equal(changed.body.numbers.activeAutomations, agents);
  });

  it('different people never see each other’s remembered answers', async () => {
    const other = await h.workspace();
    const mine = await c.get(w('/overview'));
    const theirs = await other.client.get(other.w('/overview'));
    assert.equal(theirs.status, 200);
    assert.equal(theirs.body.setup.find((s: any) => s.key === 'knowledge').done, false);
    assert.equal(mine.body.setup.find((s: any) => s.key === 'knowledge').done, true);
    assert.equal((await c.get(other.w(''))).status, 404, 'and no access to another workspace');
  });
});

describe('Db.memo', () => {
  it('keeps an answer until any write happens, or it gets too old', async () => {
    const db = new Db(':memory:');
    db.exec('CREATE TABLE t (n INTEGER)');
    let runs = 0;
    const read = () => db.memo('k', 60, () => (runs++, db.get<{ c: number }>('SELECT COUNT(*) AS c FROM t')!.c));
    assert.equal(read(), 0);
    assert.equal(read(), 0);
    assert.equal(runs, 1, 'second read came from memory');
    db.run('INSERT INTO t VALUES (1)');
    assert.equal(read(), 1, 'a write makes the next read fresh');
    assert.equal(runs, 2);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(read(), 1);
    assert.equal(runs, 3, 'an old answer is recomputed even with no writes');
    assert.notEqual(db.memo('other', 1000, () => 'x'), undefined);
  });

  it('counts the queries and time it spends', () => {
    const db = new Db(':memory:');
    const a = db.stats();
    db.exec('CREATE TABLE t (n INTEGER)');
    db.run('INSERT INTO t VALUES (1)');
    db.get('SELECT * FROM t');
    db.all('SELECT * FROM t');
    const b = db.stats();
    assert.equal(b.queries - a.queries, 4);
    assert.ok(b.ms >= a.ms);
  });
});

describe('connections behind a hosting proxy', () => {
  it('stay open longer than the proxy keeps its own, so a reused connection is never found closed', async () => {
    const { tuneServer, KEEP_ALIVE_MS } = await import('../../server/http/proxy-timeouts.ts');
    const server = http.createServer((_req, res) => res.end('ok'));
    tuneServer(server);
    assert.ok(server.keepAliveTimeout >= 61_000, 'longer than a typical 60 s proxy idle limit');
    assert.equal(server.keepAliveTimeout, KEEP_ALIVE_MS);
    assert.ok(server.headersTimeout > server.keepAliveTimeout, 'Node requires headersTimeout to be larger');
    assert.equal(server.requestTimeout, 60_000);
  });

  it('a keep-alive connection is still usable after being idle for longer than Node’s old 5 s default', async () => {
    const { tuneServer } = await import('../../server/http/proxy-timeouts.ts');
    const server = http.createServer((_req, res) => res.end('ok'));
    tuneServer(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () =>
      new Promise<{ body: string; socketId: string }>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, agent }, (res) => {
            // Read the port now: once the answer has ended, Node lets go of the socket and `res.socket` is null.
            const socketId = `${res.socket?.localPort}`;
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ body, socketId }));
            res.on('error', reject);
          })
          .on('error', reject)
          .setTimeout(8_000, function (this: http.ClientRequest) {
            this.destroy(new Error('no answer within 8 s'));
          });
      });
    try {
      const first = await get();
      await new Promise((r) => setTimeout(r, 5_600));
      const second = await get();
      assert.equal(second.body, 'ok');
      assert.equal(second.socketId, first.socketId, 'the very same connection was reused');
    } finally {
      agent.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
