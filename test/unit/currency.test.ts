import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  CURRENCIES,
  DEFAULT_CURRENCY,
  amountField,
  currencyCode,
  formatMoney,
  fromUsd,
  rateFor,
  setCurrency,
  setRate,
  toUsd,
  usdFromField,
} from '../../web/src/lib/currency.ts';

describe('currency: costs are kept in dollars and shown in rupees by default', () => {
  beforeEach(() => {
    setCurrency('INR');
    for (const c of CURRENCIES) setRate(c.code, null);
  });

  it('starts in rupees', () => {
    assert.equal(DEFAULT_CURRENCY, 'INR');
    assert.equal(currencyCode(), 'INR');
  });

  it('formats rupees with the rupee sign and Indian digit grouping', () => {
    assert.equal(formatMoney(1, 'INR', 90), '₹90.00');
    assert.equal(formatMoney(0, 'INR', 90), '₹0.00');
    assert.equal(formatMoney(0.0001, 'INR', 90), '<₹0.01');
    assert.equal(formatMoney(1500, 'INR', 90), '₹1,35,000', 'lakh grouping, no paise on big amounts');
    assert.equal(formatMoney(5, 'USD', 1), '$5.00');
  });

  it('a person can change the currency and the rate, and money follows', () => {
    assert.equal(fromUsd(2), 180);
    setRate('INR', 95);
    assert.equal(rateFor('INR'), 95);
    assert.equal(fromUsd(2), 190);
    setRate('INR', null);
    assert.equal(rateFor('INR'), 90);
    setCurrency('USD');
    assert.equal(fromUsd(2), 2);
    setCurrency('XYZ'); // not a currency we know: ignored
    assert.equal(currencyCode(), 'USD');
  });

  it('ignores nonsense rates', () => {
    setRate('INR', 0);
    setRate('INR', -3);
    setRate('INR', Number.NaN);
    assert.equal(rateFor('INR'), 90);
  });

  it('a limit typed in rupees goes to the server in dollars and comes back as the same number', () => {
    assert.equal(usdFromField('450'), 5);
    assert.equal(amountField(5), '450');
    assert.equal(amountField(null), '');
    setRate('INR', 83.5);
    const usd = usdFromField('1000');
    assert.equal(amountField(usd), '1000', 'no drift on the round trip');
    assert.ok(Math.abs(toUsd(1000) - 11.976) < 0.001);
  });
});
