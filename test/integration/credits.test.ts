import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';

const KEY_ID = 'rzp_test_fixture123';
const KEY_SECRET = 'razorpay-test-secret';

describe('prepaid AI credits', () => {
  let h: Harness;
  let client: Client;
  let wid: string;
  let w: (path: string) => string;
  let order: { id: string; amount: number; currency: string } | undefined;

  before(async () => {
    h = await createHarness({
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/v1/orders') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          order = { id: 'order_test_credits', amount: body.amount, currency: body.currency };
          return new Response(JSON.stringify(order), { status: 200 });
        }
        if (url.pathname.endsWith('/v1/payments/pay_test_credits')) {
          return new Response(JSON.stringify({
            id: 'pay_test_credits',
            order_id: order?.id,
            amount: order?.amount,
            currency: order?.currency,
            status: 'captured',
            captured: true,
          }), { status: 200 });
        }
        throw new Error(`Unexpected Razorpay request: ${url}`);
      },
      overrides: {
        razorpay: { keyId: KEY_ID, keySecret: KEY_SECRET, inrPerUsd: 90 },
      },
    });
    ({ client, wid, w } = await h.workspace());
  });

  after(async () => h.close());

  it('only credits a wallet after a server-verified Razorpay test payment', async () => {
    const empty = await client.get(w('/credits'));
    assert.equal(empty.status, 200);
    assert.equal(empty.body.balancePaise, 0);
    assert.equal(empty.body.currency, 'INR');
    assert.equal(empty.body.paymentsEnabled, true);
    assert.equal(empty.body.testMode, true, 'rzp_test_ keys are test mode');
    assert.equal(empty.body.minTopupInr, 100);
    assert.equal(empty.body.maxTopupInr, 100_000);
    assert.equal(empty.body.inrPerUsd, 90);

    assert.equal((await client.post(w('/credits/order'), { amountInr: 99 })).status, 400);
    const created = await client.post(w('/credits/order'), { amountInr: 100 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.keyId, KEY_ID);
    assert.equal(created.body.amountPaise, 10_000);

    const payment = { orderId: created.body.orderId, paymentId: 'pay_test_credits' };
    const invalid = await client.post(w('/credits/verify'), { ...payment, signature: '0'.repeat(64) });
    assert.equal(invalid.status, 400);
    assert.equal((await client.get(w('/credits'))).body.balancePaise, 0);

    const signature = crypto.createHmac('sha256', KEY_SECRET).update(`${payment.orderId}|${payment.paymentId}`).digest('hex');
    const verified = await client.post(w('/credits/verify'), { ...payment, signature });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.balancePaise, 10_000);

    const duplicate = await client.post(w('/credits/verify'), { ...payment, signature });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.balancePaise, 10_000);
    assert.equal(duplicate.body.transactions.filter((item: any) => item.type === 'topup').length, 1);
  });

  it('deducts paid-provider usage in INR and keeps Gemini available at zero balance', () => {
    assert.doesNotThrow(() => h.svc.usage.assertProviderCanSpend(wid, 'openrouter'));
    assert.doesNotThrow(() => h.svc.usage.assertProviderCanSpend(wid, 'google'));

    h.svc.usage.record({
      workspaceId: wid,
      purpose: 'wallet-test',
      model: 'gpt-4o-mini',
      provider: 'openrouter',
      costUsd: 0.01,
      tokensIn: 100,
      tokensOut: 100,
    });
    assert.equal(h.svc.credits.balancePaise(wid), 9_910);
    h.svc.usage.record({
      workspaceId: wid,
      purpose: 'gemini-wallet-test',
      model: 'gemini-3.8-flash',
      provider: 'google',
      costUsd: 0.01,
      tokensIn: 100,
      tokensOut: 100,
    });
    assert.equal(h.svc.credits.balancePaise(wid), 9_910);

    h.svc.credits.debitUsage(wid, 100, 90, 'test-drain-wallet');
    assert.equal(h.svc.credits.balancePaise(wid), 0);
    assert.throws(() => h.svc.usage.assertProviderCanSpend(wid, 'openrouter'), (error: any) => error.code === 'credits_exhausted');
    assert.doesNotThrow(() => h.svc.usage.assertProviderCanSpend(wid, 'google'));
  });
});
