import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { costOf, priceFor } from '../../server/services/usage.ts';

describe('AI price estimates for the current Gemini models', () => {
  const before = new Date('2026-11-17T00:00:00Z');
  it('knows the current models and does not treat them as free', () => {
    assert.deepEqual(priceFor('gemini-4-argon', before), { input: 2, output: 10 });
    assert.deepEqual(priceFor('gemini-3.8-flash', before), { input: 0.75, output: 3.75 });
    assert.deepEqual(priceFor('gemini-3.6-flash', before), { input: 0.75, output: 3.75 });
    assert.deepEqual(priceFor('gemini-3.5-flash-lite', before), { input: 0.3, output: 2.5 });
    assert.deepEqual(priceFor('gemini-3.1-flash-lite', before), { input: 0.25, output: 1.5 });
    assert.deepEqual(priceFor('gemini-2.5-flash-lite', before), { input: 0.1, output: 0.4 });
    assert.ok(priceFor('gemini-9-something-new', before).input > 0, 'an unknown model is assumed to cost something');
  });
  it('uses the higher price from the date Google says it starts', () => {
    assert.equal(priceFor('gemini-4-argon', new Date('2026-12-02T00:00:00Z')).output, 20);
    assert.equal(priceFor('gemini-3.8-flash', new Date('2026-12-31T00:00:00Z')).output, 3.75);
    assert.equal(priceFor('gemini-3.8-flash', new Date('2027-01-02T00:00:00Z')).output, 7.5);
  });
  it('live voice and embeddings keep their own rows', () => {
    assert.equal(priceFor('gemini-3.8-live', before).input, 3);
    assert.equal(priceFor('gemini-embedding-001', before).output, 0);
  });
  it('costOf multiplies tokens by the price', () => {
    assert.ok(Math.abs(costOf('gemini-3.5-flash-lite', 1_000_000, 1_000_000) - 2.8) < 1e-9);
  });
});
