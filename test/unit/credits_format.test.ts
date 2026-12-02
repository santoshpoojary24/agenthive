import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkAmount, formatWhen, PRESET_AMOUNTS_INR, rupees, rupeesShort, signedRupees, usdFor } from '../../web/src/shell/credits/format.ts';

describe('credits screens: money in words', () => {
  it('writes rupees the Indian way, with paise', () => {
    assert.equal(rupees(0), '₹0.00');
    assert.equal(rupees(125_050), '₹1,250.50');
    assert.equal(rupees(10_000_000), '₹1,00,000.00');
    assert.equal(rupeesShort(500), '₹500');
    assert.equal(rupeesShort(100_000), '₹1,00,000');
  });

  it('spells out which way money moved', () => {
    assert.equal(signedRupees(50_000), '+₹500.00');
    assert.equal(signedRupees(-12), '−₹0.12');
  });

  it('says what rupees cover in dollars at the server rate, and never divides by zero', () => {
    assert.equal(usdFor(500, 90), '$5.56');
    assert.equal(usdFor(900, 90), '$10.00');
    assert.equal(usdFor(500, 0), '$0.00');
  });

  it('writes a date for people, and nothing for a date it cannot read', () => {
    assert.match(formatWhen('2026-12-01T10:10:00.000Z'), /^1 Dec, \d{1,2}:\d{2}\s?(am|pm)$/i);
    assert.equal(formatWhen('not a date'), '');
    assert.equal(formatWhen(''), '');
  });

  it('offers quick amounts that are all inside the server limits', () => {
    for (const inr of PRESET_AMOUNTS_INR) assert.ok(inr >= 100 && inr <= 100_000, String(inr));
    assert.deepEqual([...PRESET_AMOUNTS_INR], [...PRESET_AMOUNTS_INR].sort((a, b) => a - b));
  });
});

describe('credits screens: the amount box', () => {
  const check = (t: string) => checkAmount(t, 100, 100_000);

  it('accepts rupees, with commas, a rupee sign or up to two decimals', () => {
    assert.deepEqual(check('500'), { ok: true, inr: 500 });
    assert.deepEqual(check(' 1,000 '), { ok: true, inr: 1000 });
    assert.deepEqual(check('₹ 2500'), { ok: true, inr: 2500 });
    assert.deepEqual(check('100.50'), { ok: true, inr: 100.5 });
    assert.deepEqual(check('100'), { ok: true, inr: 100 });
    assert.deepEqual(check('100000'), { ok: true, inr: 100_000 });
  });

  it('says nothing while the box is empty, so a fresh form is not scolded', () => {
    assert.deepEqual(check(''), { ok: false, message: null });
    assert.deepEqual(check('   '), { ok: false, message: null });
  });

  it('explains an amount that is too small, too large or not an amount', () => {
    assert.deepEqual(check('99'), { ok: false, message: 'The smallest top-up is ₹100.' });
    assert.deepEqual(check('100001'), { ok: false, message: 'The largest top-up is ₹1,00,000.' });
    for (const bad of ['abc', '12.345', '-500', '1e3', '5 00', '0x10', '.5', '500.']) {
      assert.deepEqual(check(bad), { ok: false, message: 'Enter an amount in rupees, like 500.' }, bad);
    }
  });

  it('uses the limits the server reports, not fixed ones', () => {
    assert.deepEqual(checkAmount('50', 50, 200), { ok: true, inr: 50 });
    assert.deepEqual(checkAmount('201', 50, 200), { ok: false, message: 'The largest top-up is ₹200.' });
  });
});
