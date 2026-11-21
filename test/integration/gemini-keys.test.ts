import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';
import { geminiKeyProblem } from '../../server/services/workspaces.ts';
import { GeminiProvider, KEY_REJECTED } from '../../server/services/llm/gemini.ts';
import { LlmError } from '../../server/services/llm/types.ts';
import { redactString } from '../../server/lib/logger.ts';

const AQ_KEY = 'AQ.Ab8RN6Jx2mPqL0aTestKeyWithDotsAndDashes-and_underscores01';
const AIZA_KEY = 'AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';

describe('Gemini API keys: the new AQ. format and the old AIza format', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;

  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    h.world.geminiKeys.add(AQ_KEY).add(AIZA_KEY);
  });
  after(async () => h.close());

  it('accepts both formats and refuses obvious paste mistakes with a helpful reason', () => {
    assert.equal(geminiKeyProblem(AQ_KEY), null);
    assert.equal(geminiKeyProblem(AIZA_KEY), null);
    assert.match(geminiKeyProblem('asha@acme.test')!, /email/);
    assert.match(geminiKeyProblem(`${AQ_KEY} \n`)!, /space or line break/);
    assert.match(geminiKeyProblem('sk-proj-abcdefghijklmnopqrstuvwxyz0123')!, /OpenAI/);
    assert.match(geminiKeyProblem('short')!, /AQ\./);
  });

  it('the real Gemini client sends the key the way Google expects (header, not a bearer token) for both formats', async () => {
    const models = { smart: 'gemini-4-argon', balanced: 'gemini-3.8-flash', economy: 'gemini-3.5-flash-lite' };
    for (const key of [AQ_KEY, AIZA_KEY]) {
      h.world.calls = [];
      const p = new GeminiProvider(key, models, 'embed', h.world.base('gemini'));
      const res = await p.generate({ system: 'Reply with ok', messages: [{ role: 'user', text: 'ping' }], tier: 'economy', maxOutputTokens: 16 });
      assert.equal(res.text, 'ok');
      const call = h.world.to('gemini')[0]!;
      assert.equal(call.headers['x-goog-api-key'], key);
      assert.equal(call.headers.authorization, undefined);
      assert.equal(call.query.key, undefined, 'the key is never put in the URL');
    }
  });

  it('a key Google does not know is reported as a rejected key with guidance, not as a crash', async () => {
    const p = new GeminiProvider('AQ.thisIsNotARealKey0123456789012345', { smart: 'a', balanced: 'a', economy: 'a' }, 'e', h.world.base('gemini'));
    await assert.rejects(
      () => p.generate({ system: 's', messages: [{ role: 'user', text: 'x' }], tier: 'economy', maxOutputTokens: 8 }),
      (e: unknown) => e instanceof LlmError && e.kind === 'auth' && e.message === KEY_REJECTED && /AQ\./.test(e.message),
    );
  });

  it('Settings → AI saves an AQ. key (it used to be refused for containing a dot) and the key is never echoed back', async () => {
    const r = await c.put(w('/ai-key'), { key: AQ_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.workspace.aiKeySource, 'workspace');
    assert.ok(!JSON.stringify(r.body).includes(AQ_KEY));
    const email = await c.put(w('/ai-key'), { key: 'asha@acme.test' });
    assert.equal(email.status, 400);
    assert.match(email.body.error.message, /email/);
    const old = await c.put(w('/ai-key'), { key: AIZA_KEY });
    assert.equal(old.status, 200);
  });

  it('keys in either format are redacted from logs', () => {
    const line = redactString(`request failed for key=${AQ_KEY} and ${AIZA_KEY}`);
    assert.ok(!line.includes('Ab8RN6Jx2mPq'));
    assert.ok(!line.includes('SyA1b2C3d4E5'));
    assert.match(line, /AQ\.\*\*\*/);
  });
});
