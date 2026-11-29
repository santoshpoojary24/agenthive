import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import { describe, it } from 'node:test';
import { api, describeNetworkError, UpstreamError } from '../../server/lib/http.ts';
import { applyNetworkDefaults } from '../../server/lib/network.ts';

/** What Node's fetch really throws: a bare "fetch failed" with the real reason hidden in `cause`. */
const nodeError = (code: string, message = `getaddrinfo ${code} graph.instagram.com`) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });
const url = 'https://graph.instagram.com/v23.0/123/messages';

function scripted(...steps: Array<Error | Response>) {
  const calls: number[] = [];
  const fetcher = (async () => {
    calls.push(Date.now());
    const next = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}
const ok = () => new Response(JSON.stringify({ message_id: 'm1' }), { status: 200 });

describe('network failures are explained and only repeated when that is safe', () => {
  it('names the real reason instead of "fetch failed"', () => {
    const cases: Array<[Error, RegExp, boolean]> = [
      [nodeError('ENOTFOUND'), /could not look up the address of graph\.instagram\.com \(DNS\)/, true],
      [nodeError('EAI_AGAIN'), /could not look up the address/, true],
      [nodeError('ECONNREFUSED'), /refused the connection/, true],
      [nodeError('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error'), /could not connect to graph\.instagram\.com in time/, true],
      [nodeError('ENETUNREACH'), /no network route/, true],
      [nodeError('ECONNRESET'), /closed before it answered/, false],
      [nodeError('UND_ERR_SOCKET', 'other side closed'), /closed before it answered/, false],
      [nodeError('UND_ERR_HEADERS_TIMEOUT'), /accepted the request but did not answer in time/, false],
      [nodeError('CERT_HAS_EXPIRED'), /secure \(TLS\) connection/, true],
      [Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), /did not answer within 20 seconds/, false],
      [new TypeError('fetch failed'), /fetch failed \(graph\.instagram\.com\)/, false],
    ];
    for (const [err, text, neverSent] of cases) {
      const d = describeNetworkError(err, 'graph.instagram.com', 20_000);
      assert.match(d.reason, text, `${(err as any).cause?.code ?? err.name}`);
      assert.equal(d.neverSent, neverSent, `neverSent for ${d.code}`);
    }
  });

  it('finds the code inside an AggregateError (several addresses tried)', () => {
    const agg = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('x'), { code: 'ENETUNREACH' }), Object.assign(new Error('y'), { code: 'ETIMEDOUT' })], '') , {}) });
    const d = describeNetworkError(agg, 'graph.instagram.com', 20_000);
    assert.equal(d.code, 'ENETUNREACH');
    assert.equal(d.neverSent, true);
  });

  it('a POST that never connected is repeated and goes through on the third try', async () => {
    const { fetcher, calls } = scripted(nodeError('EAI_AGAIN'), nodeError('EAI_AGAIN'), ok());
    const out = await api<any>(fetcher, url, { method: 'POST', json: { a: 1 } });
    assert.equal(out.message_id, 'm1');
    assert.equal(calls.length, 3);
  });

  it('when it never connects, the error carries the host, the code and the reason', async () => {
    const { fetcher, calls } = scripted(nodeError('ENOTFOUND'));
    await assert.rejects(api(fetcher, url, { method: 'POST', json: {} }), (e: any) => {
      assert.ok(e instanceof UpstreamError);
      assert.equal(e.status, 0);
      assert.equal(e.networkCode, 'ENOTFOUND');
      assert.match(e.message, /^Network error: this server could not look up the address of graph\.instagram\.com \(DNS\) \[ENOTFOUND\]$/);
      return true;
    });
    assert.equal(calls.length, 3, 'one try plus two safe repeats');
  });

  it('a POST whose connection dropped midway is NOT repeated (it may have arrived: no duplicate messages)', async () => {
    const { fetcher, calls } = scripted(nodeError('ECONNRESET', 'read ECONNRESET'));
    await assert.rejects(api(fetcher, url, { method: 'POST', json: {} }), (e: any) => e.status === 0 && e.networkCode === 'ECONNRESET');
    assert.equal(calls.length, 1);
  });

  it('a POST that timed out waiting for an answer is NOT repeated', async () => {
    const { fetcher, calls } = scripted(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    await assert.rejects(api(fetcher, url, { method: 'POST', json: {}, timeoutMs: 5000 }), /did not answer within 5 seconds/);
    assert.equal(calls.length, 1);
  });

  it('a plain GET keeps its normal retries for any network failure', async () => {
    const { fetcher, calls } = scripted(nodeError('ECONNRESET'), nodeError('ECONNRESET'), ok());
    await api(fetcher, url, { method: 'GET' });
    assert.equal(calls.length, 3);
  });

  it('safe repeats do not use up the normal retries of a GET', async () => {
    const { fetcher, calls } = scripted(nodeError('EAI_AGAIN'), nodeError('EAI_AGAIN'), nodeError('ECONNRESET'), nodeError('ECONNRESET'), ok());
    await api(fetcher, url, { method: 'GET' });
    assert.equal(calls.length, 5);
  });

  it('an HTTP error answer is not a network failure and is never repeated for a POST', async () => {
    const { fetcher, calls } = scripted(new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token', code: 190 } }), { status: 400 }));
    await assert.rejects(api(fetcher, url, { method: 'POST', json: {} }), (e: any) => e.status === 400 && /Invalid OAuth/.test(e.message));
    assert.equal(calls.length, 1);
  });

  it('connectRetries: 0 switches the safe repeats off', async () => {
    const { fetcher, calls } = scripted(nodeError('ENOTFOUND'));
    await assert.rejects(api(fetcher, url, { method: 'POST', json: {}, connectRetries: 0 }), /ENOTFOUND/);
    assert.equal(calls.length, 1);
  });
});

describe('start-up network defaults', () => {
  it('prefers IPv4 and gives each address a realistic window, unless switched off', () => {
    const on = applyNetworkDefaults({} as NodeJS.ProcessEnv);
    assert.equal(on.ipv4First, true);
    assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
    assert.equal(net.getDefaultAutoSelectFamily(), true);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2500);
    assert.equal(applyNetworkDefaults({ AGENTHIVE_IPV6_FIRST: '1' } as unknown as NodeJS.ProcessEnv).ipv4First, false);
    applyNetworkDefaults({} as NodeJS.ProcessEnv);
  });
});
