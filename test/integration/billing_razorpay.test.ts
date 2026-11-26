import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { hmacSha256Hex } from '../../server/lib/crypto.ts';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import type { AiProviderConfig, Config } from '../../server/config.ts';

const nvidiaProvider = (): AiProviderConfig => ({
  id: 'nvidia',
  name: 'NVIDIA NIM',
  apiKey: 'nvapi-test-key-secret',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  model: 'nvidia-test-model',
  models: { smart: 'nvidia-test-model', balanced: 'nvidia-test-model', economy: 'nvidia-test-model' },
  dashboardUrl: 'https://build.nvidia.com',
});

const googleServerProvider = (): AiProviderConfig => ({
  id: 'google',
  name: 'Google Gemini',
  apiKey: 'AIzaServerGeminiSharedKeyTest000000000001',
  baseUrl: 'https://generativelanguage.googleapis.com',
  model: 'gemini-2.5-flash',
  models: { smart: 'gemini-2.5-flash', balanced: 'gemini-2.5-flash', economy: 'gemini-2.5-flash' },
  dashboardUrl: 'https://aistudio.google.com/rate-limit',
});

describe('Razorpay Test Mode credits, real-time deduction & zero-credit Gemini-only lock', () => {
  let h: Harness;
  let client: Client;
  let wid: string;
  const w = (p: string) => `/api/w/${wid}${p}`;

  const WORKSPACE_GEMINI_KEY = 'AQ.Ab8RN6WorkspaceOnlyGeminiTestKey000000000001';
  const RZP_KEY_ID = 'rzp_test_agenthive12345';
  const RZP_KEY_SECRET = 'rzp_secret_for_tests_only_987654';
  const RZP_WEBHOOK_SECRET = 'rzp_wh_secret_for_tests_only_123456';

  let nvidiaCalls = 0;

  before(async () => {
    const customFetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('integrate.api.nvidia.com') || url.includes('api.openai.com')) {
        nvidiaCalls++;
        if (url.endsWith('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'nvidia-test-model' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            model: 'nvidia-test-model',
            choices: [{ message: { content: 'ok from non-gemini' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1200, completion_tokens: 400 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/razorpay/')) {
        return fetch(input, init);
      }
      return fetch(input, init);
    };

    h = await createHarness({
      fetcher: customFetcher,
      realProviders: true,
      overrides: {
        initialWorkspaceCreditsUsd: 0,
        gemini: {
          apiKey: 'AIzaServerGeminiSharedKeyTest000000000001',
          models: { smart: 'gemini-2.5-flash', balanced: 'gemini-2.5-flash', economy: 'gemini-2.5-flash' },
          fallbackModels: ['gemini-2.5-flash-lite'],
          embeddingModel: 'gemini-embedding-test',
          liveModel: 'gemini-live-test',
          videoModel: 'gemini-video-test',
          liveUrl: 'wss://example.test/gemini',
        } satisfies Config['gemini'],
        aiProviders: {
          order: ['nvidia', 'google'],
          providers: [nvidiaProvider(), googleServerProvider()],
        },
      },
    });
    h.world.geminiKeys.add(WORKSPACE_GEMINI_KEY);
    h.world.geminiKeys.add('AIzaServerGeminiSharedKeyTest000000000001');

    const created = await h.workspace({ name: 'Credits Studio', email: 'billing@acme.test' });
    client = created.client;
    wid = created.wid;
  });

  after(() => h.close());

  it('locks all AI at $0 credits until workspace Gemini key OR Razorpay credits are added', async () => {
    const b0 = await client.get(w('/billing'));
    assert.equal(b0.status, 200);
    assert.equal(b0.body.balanceUsd, 0);
    assert.equal(b0.body.creditsExhausted, true);
    assert.equal(b0.body.nonGeminiLocked, true);
    assert.equal(b0.body.ownGeminiKey, false);

    // Provider status shows both nvidia and shared server google locked at 0 credits
    const st = await client.get(w('/ai/providers'));
    assert.equal(st.status, 200);
    assert.equal(st.body.credits.creditsExhausted, true);
    assert.equal(st.body.providers.find((p: any) => p.id === 'nvidia').locked, true);
    assert.equal(st.body.providers.find((p: any) => p.id === 'google').locked, true);

    // Playground run & Assistant stop cleanly with 402 credits_exhausted when balance is 0 and no own Gemini key
    const pgStopped = await client.post(w('/ai/playground/run'), { providerId: 'nvidia', prompt: 'hello' });
    assert.equal(pgStopped.status, 402);
    assert.equal(pgStopped.body.error.code, 'credits_exhausted');

    const conv = await client.post(w('/assistant/conversations'), {});
    const askStopped = await client.post(w(`/assistant/conversations/${conv.body.conversation.id}/messages`), { text: 'Make a workflow' });
    assert.equal(askStopped.status, 402);
    assert.equal(askStopped.body.error.code, 'credits_exhausted');
  });

  it('allows ONLY Gemini keys in free tier (0 credits) while blocking non-Gemini keys', async () => {
    // Adding non-Gemini external key in free tier is refused (402 credits_exhausted)
    const addNonGemini = await client.post(w('/ai/keys'), {
      providerId: 'openai',
      name: 'Custom OpenAI Key',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-locked-123456',
      defaultModel: 'gpt-4o-mini',
    });
    assert.equal(addNonGemini.status, 402);
    assert.equal(addNonGemini.body.error.code, 'credits_exhausted');

    // Adding an OpenAI-formatted key disguised under google is also refused in free tier
    const addSkGoogle = await client.post(w('/ai/keys'), {
      providerId: 'google',
      name: 'Fake Google Key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'sk-disguised-openai-key',
    });
    assert.equal(addSkGoogle.status, 402);
    assert.equal(addSkGoogle.body.error.code, 'credits_exhausted');

    // Adding workspace's own Gemini key (both via /ai-key and external google key) IS allowed in free tier!
    const gk = await client.put(w('/ai-key'), { key: WORKSPACE_GEMINI_KEY });
    assert.equal(gk.status, 200);
    assert.equal(gk.body.workspace.ownGeminiKey, true);
    assert.equal(gk.body.workspace.creditsExhausted, true);

    const extGoogle = await client.post(w('/ai/keys'), {
      providerId: 'google',
      name: 'External Gemini Override',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: WORKSPACE_GEMINI_KEY,
    });
    assert.equal(extGoogle.status, 201);
    assert.equal(extGoogle.body.key.locked, false);

    // Selecting locked non-Gemini provider fails with 402
    const switchLocked = await client.put(w('/ai/provider'), { provider: 'nvidia' });
    assert.equal(switchLocked.status, 402);
    assert.equal(switchLocked.body.error.code, 'credits_exhausted');

    // Playground against NVIDIA and adhoc OpenAI key MUST stay locked in free tier
    const pgNvidia = await client.post(w('/ai/playground/run'), { providerId: 'nvidia', prompt: 'hi' });
    assert.equal(pgNvidia.status, 402);
    assert.equal(pgNvidia.body.error.code, 'credits_exhausted');

    const pgAdhoc = await client.post(w('/ai/playground/run'), {
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-adhoc-123456',
      prompt: 'hi',
    });
    assert.equal(pgAdhoc.status, 402);
    assert.equal(pgAdhoc.body.error.code, 'credits_exhausted');
    assert.equal(nvidiaCalls, 0);

    // Workspace's own Gemini key DOES work in free tier!
    const pgGoogle = await client.post(w('/ai/playground/run'), { providerId: 'google', prompt: 'Say ok' });
    assert.equal(pgGoogle.status, 200);
    assert.equal(pgGoogle.body.result.ok, true);
    assert.equal(pgGoogle.body.result.provider, 'google');
  });

  it('rejects rzp_live keys, creates Razorpay Test orders, verifies HMAC signature & webhook, and deducts money in real time via SSE until locked again', async () => {
    // Reject live keys cleanly
    const liveAttempt = await client.put('/api/admin/platform', { values: { 'razorpay.key_id': 'rzp_live_blocked999' } });
    assert.equal(liveAttempt.status, 400);

    // Save Razorpay Test Mode credentials
    const setRzp = await client.put('/api/admin/platform', {
      values: {
        'razorpay.key_id': RZP_KEY_ID,
        'razorpay.key_secret': RZP_KEY_SECRET,
        'razorpay.webhook_secret': RZP_WEBHOOK_SECRET,
      },
    });
    assert.equal(setRzp.status, 200);

    // Connect SSE stream to observe live topup & deduction events
    const cookieHeader = [...client.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    const ac = new AbortController();
    const sseRes = await fetch(`${h.baseUrl}${w('/billing/stream')}`, {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const receivedEvents: any[] = [];
    const readLoop = (async () => {
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const line = frame.split('\n').find((l) => l.startsWith('data: '));
            if (line) receivedEvents.push(JSON.parse(line.slice(6)));
          }
        }
      } catch {
        /* aborted */
      }
    })();

    try {
      // Create Razorpay Test order via real /v1/orders fake endpoint
      const ord = await client.post(w('/billing/razorpay/order'), { amountInr: 90, fxRatePerUsd: 90 });
      assert.equal(ord.status, 201);
      assert.equal(ord.body.mode, 'razorpay_test');
      assert.equal(ord.body.keyId, RZP_KEY_ID);
      assert.equal(ord.body.amountPaise, 9000);
      assert.equal(ord.body.amountUsd, 1);

      // Forged signature is rejected
      const badVerify = await client.post(w('/billing/razorpay/verify'), {
        orderId: ord.body.orderId,
        providerPaymentId: 'pay_test_001',
        razorpaySignature: 'deadbeef0000',
      });
      assert.equal(badVerify.status, 400);

      // Valid HMAC-SHA256 signature credits $1.00 & unlocks providers
      const validSig = hmacSha256Hex(RZP_KEY_SECRET, `${ord.body.providerOrderId}|pay_test_001`);
      const okVerify = await client.post(w('/billing/razorpay/verify'), {
        orderId: ord.body.orderId,
        providerPaymentId: 'pay_test_001',
        razorpaySignature: validSig,
      });
      assert.equal(okVerify.status, 200);
      assert.equal(okVerify.body.balanceUsd, 1);
      assert.equal(okVerify.body.creditsExhausted, false);

      // Duplicate verification is idempotent and does not double-credit
      const dupVerify = await client.post(w('/billing/razorpay/verify'), {
        orderId: ord.body.orderId,
        providerPaymentId: 'pay_test_001',
        razorpaySignature: validSig,
      });
      assert.equal(dupVerify.status, 200);
      assert.equal(dupVerify.body.alreadyPaid, true);
      assert.equal(dupVerify.body.balanceUsd, 1);

      // Now non-Gemini external keys can be added & run, and deduct money from credits!
      const addExtPaid = await client.post(w('/ai/keys'), {
        providerId: 'openai',
        name: 'Custom OpenAI Key',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-unlocked-123456',
        defaultModel: 'gpt-4o-mini',
      });
      assert.equal(addExtPaid.status, 201);
      assert.equal(addExtPaid.body.key.locked, false);

      const pgUnlocked = await client.post(w('/ai/playground/run'), { providerId: 'nvidia', prompt: 'Say unlocked' });
      assert.equal(pgUnlocked.status, 200);
      assert.equal(pgUnlocked.body.result.ok, true);
      assert.equal(nvidiaCalls, 1);

      const afterCall = await client.get(w('/billing'));
      assert.ok(afterCall.body.balanceUsd < 1 && afterCall.body.balanceUsd > 0, `expected real-time deduction from $1.00, got ${afterCall.body.balanceUsd}`);
      assert.ok(afterCall.body.transactions.some((t: any) => t.kind === 'deduction' && t.amountUsd < 0));

      // Also verify webhook endpoint (/webhooks/razorpay) validates x-razorpay-signature
      const ord2 = await client.post(w('/billing/razorpay/order'), { amountInr: 45, fxRatePerUsd: 90 });
      assert.equal(ord2.status, 201);
      const whBody = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_wh_999', order_id: ord2.body.providerOrderId, method: 'upi', livemode: false } } },
      });
      const badWh = await fetch(`${h.baseUrl}/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'wrong' },
        body: whBody,
      });
      assert.equal(badWh.status, 401);

      const goodWh = await fetch(`${h.baseUrl}/webhooks/razorpay`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': hmacSha256Hex(RZP_WEBHOOK_SECRET, whBody),
        },
        body: whBody,
      });
      assert.equal(goodWh.status, 200);
      const balAfterWh = await client.get(w('/billing'));
      assert.ok(balAfterWh.body.balanceUsd > 1.3, 'webhook must credit additional ₹45 ($0.50)');

      // Drain balance via real metered UsageService.record until credits vanish -> locks non-Gemini again!
      h.svc.usage.record({
        workspaceId: wid,
        purpose: 'agent_drain_test',
        model: 'nvidia-test-model',
        provider: 'nvidia',
        costUsd: balAfterWh.body.balanceUsd + 0.25,
        tokensIn: 500,
        tokensOut: 500,
      });

      const lockedAgain = await client.get(w('/billing'));
      assert.equal(lockedAgain.body.balanceUsd, 0);
      assert.equal(lockedAgain.body.creditsExhausted, true);
      assert.equal(lockedAgain.body.nonGeminiLocked, true);

      const nvidiaRelocked = await client.post(w('/ai/playground/run'), { providerId: 'nvidia', prompt: 'Should fail' });
      assert.equal(nvidiaRelocked.status, 402);
      assert.equal(nvidiaRelocked.body.error.code, 'credits_exhausted');

      const extRelocked = await client.post(w('/ai/playground/run'), { providerId: 'openai', prompt: 'Should also fail' });
      assert.equal(extRelocked.status, 402);
      assert.equal(extRelocked.body.error.code, 'credits_exhausted');

      // Only workspace Gemini key STILL works!
      const geminiStillWorks = await client.post(w('/ai/playground/run'), { providerId: 'google', prompt: 'Still alive' });
      assert.equal(geminiStillWorks.status, 200);
      assert.equal(geminiStillWorks.body.result.ok, true);

      // Verify SSE emitted topup + deduction events
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(receivedEvents.some((e) => e.kind === 'topup' && e.deltaUsd > 0), 'expected topup SSE event');
      assert.ok(receivedEvents.some((e) => e.kind === 'deduction' && e.deltaUsd < 0), 'expected deduction SSE event');
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
      await readLoop.catch(() => {});
    }
  });
});
