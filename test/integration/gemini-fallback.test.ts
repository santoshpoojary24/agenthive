import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';
import { GeminiProvider, explainRateLimits, rateDetail } from '../../server/services/llm/gemini.ts';
import { LlmError } from '../../server/services/llm/types.ts';

const KEY = 'AQ.FreeTierKeyWithoutProQuotaAbcdefghijklmnop0123456789';
const MODELS = { smart: 'gemini-4-argon', balanced: 'gemini-3.8-flash', economy: 'gemini-3.5-flash-lite' };
const FALLBACKS = ['gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const ASK = { system: 's', messages: [{ role: 'user' as const, text: 'hi' }], maxOutputTokens: 16 };

describe('Gemini: a free key that cannot use the biggest model still works', () => {
  let h: Harness;
  const provider = () => new GeminiProvider(KEY, MODELS, 'embed', h.world.base('gemini'), FALLBACKS);
  const modelsCalled = () => h.world.to('gemini').map((c) => /\/models\/([^/:]+):/.exec(c.path)?.[1]);

  before(async () => {
    h = await createHarness();
    h.world.geminiKeys.add(KEY);
  });
  after(async () => h.close());

  it('reads the reason out of Google\'s quota answers', () => {
    assert.equal(rateDetail('quota exceeded, limit: 0, model: x\nPlease retry in 34.2s.').scope, 'zero');
    assert.equal(rateDetail('"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"').scope, 'day');
    const m = rateDetail('"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier","retryDelay":"34s"');
    assert.equal(m.scope, 'minute');
    assert.equal(m.retryAfterSec, 34);
  });

  it('moves straight to the next model when one has no quota, and answers with it', async () => {
    h.world.geminiModelLimits.clear();
    h.world.calls = [];
    h.world.geminiModelLimits.set('gemini-4-argon', 'zero');
    const res = await provider().generate({ ...ASK, tier: 'smart' });
    assert.equal(res.text, 'ok');
    assert.equal(res.model, 'gemini-3.8-flash');
    assert.deepEqual(modelsCalled(), ['gemini-4-argon', 'gemini-3.8-flash'], 'one try on the model that said no, not three');
  });

  it('remembers that model said no and does not ask it again for a while', async () => {
    h.world.geminiModelLimits.clear();
    h.world.geminiModelLimits.set('gemini-4-argon', 'minute');
    const p = provider();
    await p.generate({ ...ASK, tier: 'smart' });
    h.world.calls = [];
    const again = await p.generate({ ...ASK, tier: 'smart' });
    assert.equal(again.model, 'gemini-3.8-flash');
    assert.deepEqual(modelsCalled(), ['gemini-3.8-flash']);
  });

  it('falls back through every model and uses the extra ones when the three tiers are all out', async () => {
    h.world.geminiModelLimits.clear();
    h.world.calls = [];
    for (const m of Object.values(MODELS)) h.world.geminiModelLimits.set(m, 'day');
    const res = await provider().generate({ ...ASK, tier: 'balanced' });
    assert.equal(res.model, 'gemini-3.6-flash');
  });

  it('skips a model that does not exist for this key and a model that is overloaded', async () => {
    h.world.geminiModelLimits.clear();
    h.world.calls = [];
    h.world.geminiModelLimits.set('gemini-4-argon', 'missing');
    h.world.geminiModelLimits.set('gemini-3.8-flash', 'overloaded');
    const res = await provider().generate({ ...ASK, tier: 'smart' });
    assert.equal(res.model, 'gemini-3.5-flash-lite');
    const calls = modelsCalled();
    assert.equal(calls.filter((m) => m === 'gemini-4-argon').length, 1, 'a missing model is not retried');
    assert.equal(calls.filter((m) => m === 'gemini-3.8-flash').length, 3, 'an overloaded one is retried a little first');
  });

  it('a model this key is not allowed to use (paid-only on a free key) is skipped, and the key is not called rejected', async () => {
    h.world.geminiModelLimits.clear();
    h.world.calls = [];
    h.world.geminiModelLimits.set('gemini-4-argon', 'denied');
    const res = await provider().generate({ ...ASK, tier: 'smart' });
    assert.equal(res.model, 'gemini-3.8-flash');
    assert.equal(modelsCalled().filter((m) => m === 'gemini-4-argon').length, 1);
    // ...but if every model refuses the key, that is a key problem and is said as one.
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) h.world.geminiModelLimits.set(m, 'denied');
    await assert.rejects(() => provider().generate({ ...ASK, tier: 'smart' }), (e: unknown) => e instanceof LlmError && e.kind === 'auth' && /not allowed/.test(e.message));
  });

  it('uses the current Google model names, not the old -latest aliases', async () => {
    const { loadConfig } = await import('../../server/config.ts');
    const g = loadConfig({ NODE_ENV: 'test', DATA_DIR: h.config.dataDir } as any).gemini;
    assert.deepEqual(g.models, { smart: 'gemini-4-argon', balanced: 'gemini-3.8-flash', economy: 'gemini-3.5-flash-lite' });
    assert.ok(g.fallbackModels.includes('gemini-3.6-flash'));
    assert.ok(![...Object.values(g.models), ...g.fallbackModels].some((m) => /latest/.test(m)));
  });

  it('when nothing has quota, the error says what is wrong and what to do (never just "busy")', async () => {
    h.world.geminiModelLimits.clear();
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) h.world.geminiModelLimits.set(m, 'zero');
    await assert.rejects(
      () => provider().generate({ ...ASK, tier: 'smart' }),
      (e: unknown) =>
        e instanceof LlmError &&
        e.kind === 'rate_limit' &&
        /no allowance/.test(e.message) &&
        /aistudio\.google\.com\/rate-limit/.test(e.message) &&
        e.detail?.scope === 'zero' &&
        !/wait a minute/i.test(e.message),
    );
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) h.world.geminiModelLimits.set(m, 'day');
    await assert.rejects(() => provider().generate({ ...ASK, tier: 'smart' }), (e: unknown) => e instanceof LlmError && /midnight Pacific/.test(e.message));
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) h.world.geminiModelLimits.set(m, 'minute');
    await assert.rejects(() => provider().generate({ ...ASK, tier: 'smart' }), (e: unknown) => e instanceof LlmError && /about 34 seconds/.test(e.message));
  });

  it('recovers by itself: a model that was cooling down is tried again when everything else is also out', async () => {
    h.world.geminiModelLimits.clear();
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) h.world.geminiModelLimits.set(m, 'minute');
    const p = provider();
    await assert.rejects(() => p.generate({ ...ASK, tier: 'smart' }));
    h.world.geminiModelLimits.clear(); // quota came back
    const res = await p.generate({ ...ASK, tier: 'smart' });
    assert.equal(res.text, 'ok');
  });

  it('a rejected key still stops straight away (another model will not help)', async () => {
    h.world.geminiModelLimits.clear();
    h.world.calls = [];
    const p = new GeminiProvider('AQ.notARealKeyAtAll0123456789012345678', MODELS, 'e', h.world.base('gemini'), FALLBACKS);
    await assert.rejects(() => p.generate({ ...ASK, tier: 'smart' }), (e: unknown) => e instanceof LlmError && e.kind === 'auth');
    assert.equal(h.world.to('gemini').length, 1);
  });

  it('explains the three situations in plain words', () => {
    assert.match(explainRateLimits([{ model: 'a', detail: { scope: 'zero' } }]), /no allowance/);
    assert.match(explainRateLimits([{ model: 'a', detail: { scope: 'day' } }]), /used up/);
    assert.match(explainRateLimits([{ model: 'a', detail: { scope: 'minute', retryAfterSec: 20 } }]), /20 seconds/);
  });
});

describe('Gemini key diagnostics and the Assistant on a free key', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;

  before(async () => {
    h = await createHarness({ realGemini: true });
    h.config.gemini.apiKey = KEY;
    ({ client: c, w } = await h.workspace());
    h.world.geminiKeys.add(KEY);
    const r = await c.put(w('/ai-key'), { key: KEY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });
  after(async () => h.close());

  const setAll = (limit: 'zero' | 'day' | 'minute' | null, except: string[] = []) => {
    h.world.geminiModelLimits.clear();
    if (!limit) return;
    for (const m of [...Object.values(MODELS), ...FALLBACKS]) if (!except.includes(m)) h.world.geminiModelLimits.set(m, limit);
  };

  it('lists which models answer, and suggests a level the key can use', async () => {
    setAll(null);
    h.world.geminiModelLimits.set('gemini-4-argon', 'zero');
    await c.patch(w(''), { aiTier: 'smart' });
    const r = await c.post(w('/ai/test'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const res = r.body.result;
    const google = res.providers.find((p: any) => p.provider === 'google');
    assert.equal(res.ok, true);
    assert.equal(google.models.find((m: any) => m.model === 'gemini-4-argon').ok, false);
    assert.match(google.models.find((m: any) => m.model === 'gemini-4-argon').reason, /no allowance/);
    assert.equal(google.models.filter((m: any) => m.ok).length, 6);
    assert.equal(google.suggestedTier, 'balanced');
    assert.match(google.summary, /6 of 7/);
    assert.ok(!JSON.stringify(r.body).includes(KEY), 'the key is never sent back');
  });

  it('says so when no model works, and stops at once for a rejected key', async () => {
    setAll('zero');
    const r = await c.post(w('/ai/test'));
    assert.equal(r.body.result.ok, false);
    assert.match(r.body.result.providers.find((p: any) => p.provider === 'google').summary, /no allowance/);
    setAll(null);
    h.world.geminiKeys.delete(KEY);
    h.world.calls = [];
    const bad = await c.post(w('/ai/test'));
    assert.equal(bad.body.result.ok, false);
    assert.match(bad.body.result.providers.find((p: any) => p.provider === 'google').summary, /rejected/);
    assert.equal(h.world.to('gemini').length, 1, 'one probe, not five');
    h.world.geminiKeys.add(KEY);
  });

  it('only admins can run it, and it is slowed down', async () => {
    setAll(null);
    const { client: stranger } = await h.signup();
    assert.equal((await stranger.post(w('/ai/test'))).status, 404);
    let blocked = 0;
    for (let i = 0; i < 4; i++) if ((await c.post(w('/ai/test'))).status === 400) blocked++;
    assert.ok(blocked >= 1);
  });

  it('the Assistant answers on a key that has no Pro quota, using the level the workspace chose', async () => {
    setAll(null);
    h.world.calls = [];
    await c.patch(w(''), { aiTier: 'balanced' });
    h.world.geminiModelLimits.set('gemini-4-argon', 'zero');
    const conv = (await c.post(w('/assistant/conversations'), {})).body.conversation.id as string;
    await c.post(w(`/assistant/conversations/${conv}/messages`), { text: 'hello there' });
    const done = await h.waitFor(async () => {
      const x = (await c.get(w(`/assistant/conversations/${conv}`))).body;
      const last = x.messages.at(-1);
      return last?.role === 'assistant' && last.status !== 'working' ? x : undefined;
    }, 'the Assistant to answer', 20_000);
    const reply = done.messages.at(-1);
    assert.equal(reply.status, 'done', reply.text);
    assert.ok(!h.world.to('gemini').some((x) => /gemini-4-argon/.test(x.path)), 'it did not even ask the Pro model');
  });

  it('the Assistant tells the person the real reason when the key has no allowance at all', async () => {
    setAll('zero');
    const conv = (await c.post(w('/assistant/conversations'), {})).body.conversation.id as string;
    await c.post(w(`/assistant/conversations/${conv}/messages`), { text: 'hello again' });
    const done = await h.waitFor(async () => {
      const x = (await c.get(w(`/assistant/conversations/${conv}`))).body;
      const last = x.messages.at(-1);
      return last?.role === 'assistant' && last.status !== 'working' ? x : undefined;
    }, 'the Assistant to fail', 20_000);
    const reply = done.messages.at(-1);
    assert.equal(reply.status, 'error');
    assert.match(reply.text, /no allowance/);
    assert.doesNotMatch(reply.text, /wait a minute and ask again/i);
  });
});
