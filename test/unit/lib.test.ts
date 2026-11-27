import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SecretBox, hashPassword, hmacSha256Hex, newId, pkcePair, safeEqual, verifyPassword } from '../../server/lib/crypto.ts';
import { describeCron, isValidCron, isValidTimezone, nextCronRun } from '../../server/lib/cron.ts';
import { evaluateCondition, evaluateExpression, renderDeep, renderString } from '../../server/lib/template.ts';
import { isPrivateAddress, safeFetch, validateUrlShape } from '../../server/lib/ssrf.ts';
import { redactDeep, redactString } from '../../server/lib/logger.ts';
import { RateLimiter } from '../../server/lib/rate-limit.ts';
import { chunkText } from '../../server/services/knowledge.ts';
import { splitForInstagram, parseInstagramWebhook, rateLimitBackoffMs } from '../../server/connectors/instagram.ts';
import { safeReturn } from '../../server/services/oauth.ts';
import { validateParams, coerceParams, S } from '../../server/connectors/types.ts';

describe('crypto', () => {
  const box = new SecretBox('x'.repeat(40));
  it('encrypts and decrypts, with a different ciphertext each time', () => {
    const a = box.encrypt('secret token', 'conn:1');
    const b = box.encrypt('secret token', 'conn:1');
    assert.notEqual(a, b);
    assert.equal(box.decrypt(a, 'conn:1'), 'secret token');
    assert.ok(!a.includes('secret'));
  });
  it('binds ciphertext to its context so rows cannot be swapped', () => {
    const a = box.encrypt('secret token', 'conn:1');
    assert.throws(() => box.decrypt(a, 'conn:2'));
  });
  it('detects tampering and wrong keys', () => {
    const a = box.encrypt('hello', 'x');
    const tampered = a.slice(0, -3) + (a.endsWith('AAA') ? 'BBB' : 'AAA');
    assert.throws(() => box.decrypt(tampered, 'x'));
    assert.throws(() => new SecretBox('y'.repeat(40)).decrypt(a, 'x'));
  });
  it('round-trips JSON', () => {
    const v = { accessToken: 'a', extra: { n: 1 } };
    assert.deepEqual(box.decryptJson(box.encryptJson(v, 'k'), 'k'), v);
  });
  it('hashes passwords with a random salt and verifies them', async () => {
    const h1 = await hashPassword('correct horse');
    const h2 = await hashPassword('correct horse');
    assert.notEqual(h1, h2);
    assert.ok(await verifyPassword('correct horse', h1));
    assert.ok(!(await verifyPassword('wrong horse', h1)));
    assert.ok(!(await verifyPassword('anything', 'garbage')));
  });
  it('safeEqual is length-safe and exact', () => {
    assert.ok(safeEqual('abc', 'abc'));
    assert.ok(!safeEqual('abc', 'abd'));
    assert.ok(!safeEqual('abc', 'abcd'));
  });
  it('produces known HMAC and prefixed ids and PKCE pairs', () => {
    assert.equal(hmacSha256Hex('key', 'The quick brown fox jumps over the lazy dog'), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
    assert.match(newId('ws'), /^ws_[a-z0-9]{16}$/);
    const p = pkcePair();
    assert.ok(p.verifier.length >= 43 && p.challenge.length >= 43);
  });
});

describe('cron', () => {
  it('validates expressions', () => {
    assert.ok(isValidCron('0 9 * * *'));
    assert.ok(isValidCron('*/15 * * * 1-5'));
    assert.ok(!isValidCron('61 * * * *'));
    assert.ok(!isValidCron('hello'));
    assert.ok(!isValidCron('* * * *'));
  });
  it('finds the next run in the given timezone', () => {
    // 09:00 India time = 03:30 UTC
    const next = nextCronRun('0 9 * * *', new Date('2026-11-07T00:00:00Z'), 'Asia/Kolkata')!;
    assert.equal(next.toISOString(), '2026-11-07T03:30:00.000Z');
    const after = nextCronRun('0 9 * * *', next, 'Asia/Kolkata')!;
    assert.equal(after.toISOString(), '2026-11-08T03:30:00.000Z');
  });
  it('handles weekdays and steps', () => {
    // 2026-11-07 is a Saturday; next weekday 09:00 UTC is Monday 9th
    assert.equal(nextCronRun('0 9 * * 1-5', new Date('2026-11-07T10:00:00Z'), 'UTC')!.toISOString(), '2026-11-09T09:00:00.000Z');
    assert.equal(nextCronRun('*/15 * * * *', new Date('2026-11-07T10:07:00Z'), 'UTC')!.toISOString(), '2026-11-07T10:15:00.000Z');
  });
  it('knows valid timezones and describes schedules', () => {
    assert.ok(isValidTimezone('Asia/Kolkata'));
    assert.ok(!isValidTimezone('Mars/Base'));
    assert.match(describeCron('0 9 * * *'), /9/);
  });
});

describe('templates', () => {
  const scope = { trigger: { text: 'Hello', sender: { name: 'Asha' }, n: 3, items: [1, 2, 3], empty: '' }, steps: { a: { output: { json: { ok: true } } } } };
  it('renders values and keeps raw types for single expressions', () => {
    assert.equal(renderString('Hi {{ trigger.sender.name }}!', scope), 'Hi Asha!');
    assert.equal(renderString('{{ trigger.n }}', scope), 3);
    assert.deepEqual(renderString('{{ trigger.items }}', scope), [1, 2, 3]);
    assert.equal(renderString('{{ steps.a.output.json.ok }}', scope), true);
  });
  it('supports filters, including defaults with quoted literals', () => {
    assert.equal(renderString('{{ trigger.missing | default("a customer") }}', scope), 'a customer');
    assert.equal(renderString('{{ trigger.empty | default("fallback") }}', scope), 'fallback');
    assert.equal(renderString('{{ trigger.text | upper }}', scope), 'HELLO');
    assert.equal(renderString('{{ trigger.items | length }}', scope), 3);
    assert.equal(renderString('{{ trigger.items | join(", ") }}', scope), '1, 2, 3');
    assert.equal(renderString('{{ trigger.text | truncate(3) }}', scope), 'He…');
  });
  it('never executes code', () => {
    assert.doesNotThrow(() => renderString('{{ constructor.constructor("return process")() }}', scope));
    assert.doesNotThrow(() => renderString('{{ process.env }}', scope));
    const r = renderString('{{ __proto__ }} {{ trigger.__proto__ }} {{ this }}', scope);
    assert.ok(!String(r).includes('[object'));
    assert.equal(evaluateExpression('process.exit(1)', scope), undefined);
  });
  it('renders deeply through objects and arrays', () => {
    assert.deepEqual(renderDeep({ a: ['{{ trigger.text }}', { b: '{{ trigger.n }}' }] }, scope), { a: ['Hello', { b: 3 }] });
  });
  it('wraps untrusted values when asked (prompt-injection defence)', () => {
    const out = renderString('Customer said: {{ trigger.text }}', scope, { wrap: (t) => `<<${t}>>` }) as string;
    assert.equal(out, 'Customer said: <<Hello>>');
  });
  it('evaluates conditions', () => {
    assert.ok(evaluateCondition({ left: '{{ trigger.n }}', op: 'gt', right: '2' }, scope));
    assert.ok(!evaluateCondition({ left: '{{ trigger.text }}', op: 'equals', right: 'bye' }, scope));
    assert.ok(evaluateCondition({ left: '{{ trigger.text }}', op: 'contains', right: 'ell' }, scope));
    assert.ok(evaluateCondition({ left: '{{ trigger.empty }}', op: 'is_empty', right: '' }, scope));
    assert.ok(evaluateCondition({ left: '{{ steps.a.output.json.ok }}', op: 'is_true', right: '' }, scope));
    assert.ok(evaluateCondition({ left: '{{ trigger.missing }}', op: 'is_not_empty', right: '' }, scope) === false);
  });
});

describe('SSRF guard', () => {
  it('flags private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.ok(isPrivateAddress(ip), ip);
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);
  });
  it('rejects bad URL shapes', () => {
    assert.throws(() => validateUrlShape('ftp://example.com/x'));
    assert.throws(() => validateUrlShape('http://example.com/x'));
    assert.throws(() => validateUrlShape('https://user:pass@example.com/'));
    assert.throws(() => validateUrlShape('https://localhost/x'));
    assert.throws(() => validateUrlShape('https://metadata.google.internal/'));
    assert.doesNotThrow(() => validateUrlShape('https://example.com/x'));
  });
  it('refuses to connect to private addresses even by IP literal or numeric tricks', async () => {
    for (const u of ['https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data/', 'https://2130706433/', 'https://0x7f000001/']) {
      await assert.rejects(() => safeFetch(u, { timeoutMs: 1500 }), /./, u);
    }
  });
});

describe('logging', () => {
  it('redacts secrets in strings and objects', () => {
    assert.ok(!redactString('Bearer abcdefghijklmnop1234').includes('abcdefghijklmnop1234'));
    const o = redactDeep({ accessToken: 'tok_123', nested: { password: 'p', ok: 'fine' }, header: 'Bearer abcdefghijklmnop1234' }) as any;
    assert.equal(o.accessToken, '[redacted]');
    assert.equal(o.nested.password, '[redacted]');
    assert.equal(o.nested.ok, 'fine');
    assert.ok(!JSON.stringify(o).includes('abcdefghijklmnop1234'));
  });
});

describe('rate limiter', () => {
  it('allows up to max per window then blocks, then recovers', () => {
    const rl = new RateLimiter(1000, 3);
    const t = 1_000_000;
    assert.ok(rl.take('k', t) && rl.take('k', t + 1) && rl.take('k', t + 2));
    assert.ok(!rl.take('k', t + 3));
    assert.ok(rl.take('other', t + 3));
    assert.ok(rl.take('k', t + 1500));
    rl.stop();
  });
});

describe('knowledge chunking', () => {
  it('keeps short text whole and splits long text with overlap', () => {
    assert.deepEqual(chunkText('Short note.'), ['Short note.']);
    const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} talks about candles and wax.`).join(' ');
    const chunks = chunkText(long, 400, 60);
    assert.ok(chunks.length > 3);
    assert.ok(chunks.every((c) => c.length <= 520));
    assert.ok(chunks.join(' ').includes('Sentence number 59'));
  });
});

describe('connector helpers', () => {
  it('splits long Instagram messages at natural boundaries within the byte limit', () => {
    const text = Array.from({ length: 80 }, (_, i) => `Line ${i} has some words.`).join(' ');
    const parts = splitForInstagram(text);
    assert.ok(parts.length > 1);
    for (const p of parts) assert.ok(Buffer.byteLength(p) <= 1000);
    assert.equal(splitForInstagram('Hi 🙂').length, 1);
  });
  it('parses Instagram webhooks: messages, comments, echoes; ignores our own and receipts', () => {
    const acct = '111';
    const parsed = parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: acct,
          messaging: [
            { sender: { id: '222' }, recipient: { id: acct }, timestamp: 1, message: { mid: 'm1', text: 'hi' } },
            { sender: { id: acct }, recipient: { id: '222' }, timestamp: 2, message: { mid: 'm2', text: 'echo', is_echo: true } },
            { sender: { id: '222' }, recipient: { id: acct }, timestamp: 3, read: { mid: 'm1' } },
            { sender: { id: '333' }, recipient: { id: acct }, timestamp: 4, message: { mid: 'm3', attachments: [{ type: 'image' }] } },
          ],
          changes: [
            { field: 'comments', value: { id: 'c1', text: 'nice', from: { id: '444', username: 'bob' }, media: { id: 'media1' } } },
            { field: 'comments', value: { id: 'c2', text: 'self', from: { id: acct }, media: { id: 'media1' } } },
          ],
        },
      ],
    });
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].events.map((e) => [e.kind, e.externalId]), [['message', 'm1'], ['message', 'm3'], ['comment', 'c1']]);
    assert.equal(parsed[0].echoes.length, 1);
    assert.match(parsed[0].events[1].text ?? '', /image/);
    assert.deepEqual(parseInstagramWebhook({ object: 'page', entry: [] }), []);
    assert.deepEqual(parseInstagramWebhook(null), []);
  });
  it('backs off Instagram polling exponentially on repeated rate limits up to 60 minutes', () => {
    assert.equal(rateLimitBackoffMs(1), 15 * 60_000);
    assert.equal(rateLimitBackoffMs(2), 30 * 60_000);
    assert.equal(rateLimitBackoffMs(3), 60 * 60_000);
    assert.equal(rateLimitBackoffMs(5), 60 * 60_000);
  });
  it('validates and coerces tool arguments', () => {
    const schema = S.object({ n: S.integer('n'), flag: S.boolean('f'), tags: S.array(S.string('t'), 'tags'), mode: S.enum(['a', 'b'], 'm') }, ['n']);
    assert.equal(validateParams(schema, { n: 1 }), null);
    assert.match(validateParams(schema, {}) ?? '', /n/);
    assert.match(validateParams(schema, { n: 'x' }) ?? '', /number/);
    assert.match(validateParams(schema, { n: 1, mode: 'z' }) ?? '', /one of/);
    assert.deepEqual(coerceParams(schema, { n: '5', flag: 'true', tags: '["a"]' }), { n: 5, flag: true, tags: ['a'] });
  });
});

describe('redirect safety', () => {
  it('only allows same-site relative return paths', () => {
    assert.equal(safeReturn('/w/abc/apps'), '/w/abc/apps');
    for (const bad of ['https://evil.com', '//evil.com', '/\\evil.com', 'javascript:alert(1)', undefined, '']) assert.equal(safeReturn(bad as string), '/');
  });
});
