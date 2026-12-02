import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AiProviderConfig, Config } from '../../server/config.ts';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';

const provider = (id: AiProviderConfig['id'], apiKey: string): AiProviderConfig => {
  const models = (model: string) => ({ smart: `${model}-smart`, balanced: model, economy: `${model}-economy` });
  const details: Record<AiProviderConfig['id'], Omit<AiProviderConfig, 'id' | 'apiKey'>> = {
    google: { name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-test', models: models('gemini-test'), dashboardUrl: 'https://aistudio.google.com/rate-limit' },
    agnes: { name: 'Agnes AI', baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-test', models: models('agnes-test'), dashboardUrl: 'https://platform.agnes-ai.com' },
    blaze: { name: 'BlazeAPI', baseUrl: 'https://api.blazeapi.org/paid/v1', model: 'blaze-test', models: models('blaze-test'), dashboardUrl: 'https://blazeapi.org' },
    cohere: { name: 'Cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'cohere-test', models: models('cohere-test'), dashboardUrl: 'https://dashboard.cohere.com' },
    nvidia: { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia-test', models: models('nvidia-test'), dashboardUrl: 'https://build.nvidia.com' },
    openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter-test', models: models('openrouter-test'), dashboardUrl: 'https://openrouter.ai/settings/keys', quotaEndpoint: 'openrouter' },
    requesty: { name: 'Requesty', baseUrl: 'https://router.requesty.ai/v1', model: 'requesty-test', models: models('requesty-test'), dashboardUrl: 'https://requesty.ai' },
    xkiro: { name: 'xKiro', baseUrl: 'https://api.xkiro.com/v1', model: 'xkiro-test', models: models('xkiro-test'), dashboardUrl: 'https://xkiro.com', quotaEndpoint: 'xkiro' },
  };
  return { id, apiKey, ...details[id] };
};

const geminiConfig = (apiKey: string | undefined): Config['gemini'] => ({
  apiKey,
  models: { smart: 'gemini-smart-test', balanced: 'gemini-balanced-test', economy: 'gemini-economy-test' },
  fallbackModels: ['gemini-fallback-test-1', 'gemini-fallback-test-2', 'gemini-fallback-test-3', 'gemini-fallback-test-4'],
  embeddingModel: 'gemini-embedding-test',
  liveModel: 'gemini-live-test',
  videoModel: 'gemini-video-test',
  liveUrl: 'wss://example.test/gemini',
});

const fundCredits = (h: Harness, workspaceId: string) => {
  h.svc.db.run(
    'INSERT INTO credit_wallets (workspace_id, balance_paise, updated_at) VALUES (?,?,?)',
    workspaceId,
    1_000_000,
    new Date().toISOString(),
  );
};

describe('AI provider settings', () => {
  let h: Harness;
  let client: Client;
  let w: (path: string) => string;
  let directRequests = 0;

  before(async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/key')) {
        return new Response(JSON.stringify({ data: { limit: 10, limit_remaining: 3.25 } }), { status: 200 });
      }
      if (url.endsWith('/usage')) {
        return new Response(JSON.stringify({ free_tokens: { limit_per_day: 5_000_000, used_today: 250_000 } }), { status: 200 });
      }
      if (url.endsWith('/chat/completions')) {
        directRequests++;
        if (url.includes('openrouter.ai')) return new Response('invalid key', { status: 401 });
        return new Response(JSON.stringify({
          model: 'xkiro-test',
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }), { status: 200 });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    };
    h = await createHarness({
      fetcher,
      overrides: {
        aiProviders: {
          order: ['openrouter', 'xkiro', 'google'],
          providers: [
            provider('google', 'google-secret-for-test'),
            provider('openrouter', 'openrouter-secret-for-test'),
            provider('xkiro', 'xkiro-secret-for-test'),
          ],
        },
      },
    });
    const workspace = await h.workspace();
    ({ client, w } = workspace);
    fundCredits(h, workspace.wid);
  });
  after(async () => h.close());

  it('returns real-time quota (used, remaining, limit) and usage metadata without exposing server keys', async () => {
    const response = await client.get(w('/ai/providers'));
    assert.equal(response.status, 200);
    assert.ok(response.body.fetchedAt);
    const providers = response.body.providers;
    const or = providers.find((p: any) => p.id === 'openrouter');
    assert.equal(or.quota.limit, 10);
    assert.equal(or.quota.remaining, 3.25);
    assert.equal(or.quota.used, 6.75);
    assert.equal(or.quota.percentUsed, 67.5);
    const xk = providers.find((p: any) => p.id === 'xkiro');
    assert.equal(xk.quota.limit, 5_000_000);
    assert.equal(xk.quota.remaining, 4_750_000);
    assert.equal(xk.quota.used, 250_000);
    assert.equal(xk.quota.percentUsed, 5);
    const serialized = JSON.stringify(response.body);
    assert.doesNotMatch(serialized, /google-secret-for-test|openrouter-secret-for-test|xkiro-secret-for-test/);
  });

  it('saves an admin-selected primary provider and requires server configuration', async () => {
    const saved = await client.put(w('/ai/provider'), { provider: 'xkiro' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.workspace.aiProvider, 'xkiro');
    const status = await client.get(w('/ai/providers'));
    assert.equal(status.body.preferredProvider, 'xkiro');
    assert.equal((await client.put(w('/ai/provider'), { provider: 'blaze' })).status, 400);
  });

  it('does not expose provider configuration to unrelated accounts', async () => {
    const { client } = await h.signup();
    assert.equal((await client.get(w('/ai/providers')).then((result) => result.status)), 404);
  });

  it('tests every configured provider independently without exposing keys', async () => {
    directRequests = 0;
    const response = await client.post(w('/ai/test'));

    assert.equal(response.status, 200, JSON.stringify(response.body));
    const result = response.body.result;
    assert.equal(result.ok, false);
    assert.equal(result.providers.length, 3);
    assert.equal(result.providers.find((item: any) => item.provider === 'google').ok, true);
    assert.equal(result.providers.find((item: any) => item.provider === 'openrouter').ok, false);
    assert.equal(result.providers.find((item: any) => item.provider === 'xkiro').ok, true);
    assert.equal(directRequests, 2, 'each configured direct provider receives one request');
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /google-secret-for-test|openrouter-secret-for-test|xkiro-secret-for-test/);
  });
});

describe('all-provider key test', () => {
  it('tests Gemini and other configured keys regardless of the preferred provider', async () => {
    let directRequests = 0;
    const workspaceGeminiKey = 'AQ.WorkspaceKeyForTesting0123456789abcdefghijklmnop';
    const serverGeminiKey = 'AQ.ServerKeyForTesting0123456789abcdefghijklmnop';
    const h = await createHarness({
      realGemini: true,
      fetcher: async () => {
        directRequests++;
        return new Response(JSON.stringify({
          model: 'cohere-test',
          choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }), { status: 200 });
      },
      overrides: {
        gemini: geminiConfig(serverGeminiKey),
        aiProviders: {
          order: ['cohere', 'google'],
          providers: [
            provider('cohere', 'cohere-secret-for-test'),
            provider('google', serverGeminiKey),
          ],
        },
      },
    });
    try {
      h.world.geminiKeys.add(workspaceGeminiKey);
      h.world.geminiKeys.add(serverGeminiKey);
      const workspace = await h.workspace();
      const { client, w } = workspace;
      fundCredits(h, workspace.wid);
      assert.equal((await client.put(w('/ai/provider'), { provider: 'cohere' })).status, 200);
      assert.equal((await client.put(w('/ai-key'), { key: workspaceGeminiKey })).status, 200);

      const response = await client.post(w('/ai/test'));

      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.result.ok, true);
      const google = response.body.result.providers.filter((item: any) => item.provider === 'google');
      const cohere = response.body.result.providers.find((item: any) => item.provider === 'cohere');
      assert.equal(google.length, 2, 'distinct workspace and server Google keys are both tested');
      assert.deepEqual(google.map((item: any) => item.keySource).sort(), ['server', 'workspace']);
      assert.ok(google.every((item: any) => item.ok && item.models.length === 7));
      assert.equal(cohere.ok, true);
      assert.equal(directRequests, 1, 'the preferred provider is tested independently');
      assert.ok(h.world.to('gemini').length > 0, 'Gemini receives the test requests');
      assert.doesNotMatch(JSON.stringify(response.body), /WorkspaceKeyForTesting|ServerKeyForTesting|cohere-secret-for-test/);
    } finally {
      await h.close();
    }
  });

  it('still tests configured direct providers when no Gemini key is configured', async () => {
    let directRequests = 0;
    const h = await createHarness({
      realProviders: true,
      fetcher: async () => {
        directRequests++;
        return new Response(JSON.stringify({
          model: 'cohere-test',
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }), { status: 200 });
      },
      overrides: {
        gemini: geminiConfig(undefined),
        aiProviders: {
          order: ['cohere'],
          providers: [provider('cohere', 'cohere-secret-for-test')],
        },
      },
    });
    try {
      const workspace = await h.workspace();
      const { client, w } = workspace;
      fundCredits(h, workspace.wid);

      const response = await client.post(w('/ai/test'));

      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.result.ok, true);
      assert.equal(response.body.result.providers.length, 1);
      assert.equal(response.body.result.providers[0].provider, 'cohere');
      assert.equal(directRequests, 1);
    } finally {
      await h.close();
    }
  });
});

describe('AI provider fallback', () => {
  let h: Harness;
  let client: Client;
  let workspaceId: string;
  let w: (path: string) => string;
  let directRequests = 0;
  let directFails = true;
  const requestedModels: string[] = [];

  before(async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      directRequests++;
      requestedModels.push(JSON.parse(String(init?.body)).model);
      return directFails
        ? new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
        : new Response(JSON.stringify({
            model: 'cohere-test',
            choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 9, completion_tokens: 3 },
          }), { status: 200 });
    };
    h = await createHarness({
      realProviders: true,
      fetcher,
      overrides: {
        aiProviders: {
          order: ['cohere', 'google'],
          providers: [
            provider('cohere', 'cohere-secret-for-test'),
            provider('google', 'test-key-not-used'),
          ],
        },
      },
    });
    h.world.geminiKeys.add('test-key-not-used');
    ({ wid: workspaceId, client, w } = await h.workspace());
    fundCredits(h, workspaceId);
  });
  after(async () => h.close());

  it('tries the next configured provider after a rate limit and records the provider used', async () => {
    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-fallback-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'balanced', maxOutputTokens: 16 },
    );
    assert.equal(directRequests, 1);
    assert.equal(result.provider, 'google');
    const usage = h.svc.db.get<{ provider: string; cost_known: number }>(
      `SELECT provider, cost_known FROM usage_ledger WHERE workspace_id = ? AND purpose = 'provider-fallback-test'`,
      workspaceId,
    );
    assert.equal(usage?.provider, 'google');
    assert.equal(usage?.cost_known, 1);
  });

  it('estimates wallet cost from token usage when a provider omits its charge', async () => {
    directFails = false;
    const balanceBefore = h.svc.credits.balancePaise(workspaceId);
    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-unpriced-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'balanced', maxOutputTokens: 16 },
    );
    assert.equal(result.provider, 'cohere');
    const usage = h.svc.db.get<{ provider: string; cost_known: number; cost_usd: number }>(
      `SELECT provider, cost_known, cost_usd FROM usage_ledger WHERE workspace_id = ? AND purpose = 'provider-unpriced-test'`,
      workspaceId,
    );
    assert.equal(usage?.provider, 'cohere');
    assert.equal(usage?.cost_known, 0);
    assert.ok(Math.abs((usage?.cost_usd ?? 0) - 0.000018) < 1e-10);
    assert.equal(h.svc.credits.balancePaise(workspaceId), balanceBefore - 1);
    assert.equal(h.svc.usage.summary(workspaceId).unpricedCalls, 1);
  });

  it('uses the workspace-selected provider before the server fallback order', async () => {
    directFails = true;
    h.svc.workspaces.patchSettings(workspaceId, { aiProvider: 'google' });
    const before = directRequests;
    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-preference-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'balanced', maxOutputTokens: 16 },
    );
    assert.equal(result.provider, 'google');
    assert.equal(directRequests, before);
  });

  it('uses the selected thinking-level model for direct providers', async () => {
    directFails = false;
    h.svc.workspaces.patchSettings(workspaceId, { aiProvider: null });
    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-smart-tier-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'smart', maxOutputTokens: 16 },
    );
    assert.equal(result.provider, 'cohere');
    assert.equal(requestedModels.at(-1), 'cohere-test-smart');
  });

  it('uses Gemini and makes no paid-provider request after the wallet is empty', async () => {
    h.svc.credits.debitUsage(workspaceId, 1000, 90, 'drain-provider-test-wallet');
    h.svc.workspaces.patchSettings(workspaceId, { aiProvider: 'cohere' });
    const catalog = await client.get(w('/ai/models'));
    const cohere = catalog.body.providers.find((p: any) => p.id === 'cohere');
    assert.equal(cohere.locked, true);
    assert.deepEqual(cohere.models, []);

    const before = directRequests;
    const playground = await client.post(w('/ai/playground/run'), { providerId: 'cohere', prompt: 'hello' });
    assert.equal(playground.status, 402);
    assert.equal(directRequests, before);
    const externalPlayground = await client.post(w('/ai/playground/run'), {
      providerType: 'openai',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'ad-hoc-key',
      prompt: 'hello',
    });
    assert.equal(externalPlayground.status, 402);
    assert.equal(directRequests, before);

    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-zero-balance-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'balanced', maxOutputTokens: 16 },
    );
    assert.equal(result.provider, 'google');
    assert.equal(directRequests, before);
    assert.equal(h.svc.credits.balancePaise(workspaceId), 0);
  });
});

describe('multi-model selection across NVIDIA, Agents, Assistant and Engineer', () => {
  it('discovers models, routes per-surface/per-agent models, and falls back on 404/empty/402 errors', async () => {
    const calls: { url: string; model?: string }[] = [];
    const h = await createHarness({
      realProviders: true,
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/models')) {
          if (url.includes('nvidia.com')) {
            return new Response(JSON.stringify({
              data: [
                { id: 'nvidia/nemotron-3-ultra-550b-a55b' },
                { id: 'meta/llama-3.3-70b-instruct' },
                { id: 'deepseek-ai/deepseek-r1' },
              ],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (url.endsWith('/chat/completions')) {
          const body = JSON.parse(String(init?.body));
          calls.push({ url, model: body.model });
          if (body.model === 'broken-model-404') {
            return new Response(JSON.stringify({ error: { message: 'Model not found' } }), { status: 404 });
          }
          return new Response(JSON.stringify({
            model: body.model,
            choices: [{ message: { content: 'Answered with selected model.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 4 },
          }), { status: 200 });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
      overrides: {
        aiProviders: {
          order: ['nvidia', 'openrouter', 'google'],
          providers: [
            provider('nvidia', 'nvidia-secret-for-test'),
            provider('openrouter', 'openrouter-secret-for-test'),
            provider('google', 'google-secret-for-test'),
          ],
        },
      },
    });
    try {
      const workspace = await h.workspace();
      const { client, w, wid } = workspace;
      fundCredits(h, wid);

      // 1. Catalog discovers live NVIDIA models
      const catalog = await client.get(w('/ai/models'));
      assert.equal(catalog.status, 200);
      const nvidia = catalog.body.providers.find((p: any) => p.id === 'nvidia');
      assert.ok(nvidia.models.includes('meta/llama-3.3-70b-instruct'));
      assert.ok(nvidia.models.includes('deepseek-ai/deepseek-r1'));

      // 2. Agent assigned to a specific NVIDIA model uses that exact model (not Nemotron)
      const createdAgent = await client.post(w('/agents'), {
        name: 'Maya',
        title: 'Support',
        aiProvider: 'nvidia',
        aiModel: 'meta/llama-3.3-70b-instruct',
      });
      assert.equal(createdAgent.status, 201, JSON.stringify(createdAgent.body));
      assert.equal(createdAgent.body.agent.aiProvider, 'nvidia');
      assert.equal(createdAgent.body.agent.aiModel, 'meta/llama-3.3-70b-instruct');

      const chat = await client.post(w(`/agents/${createdAgent.body.agent.id}/chat`), { text: 'Hello' });
      assert.equal(chat.status, 200);
      assert.equal(calls.at(-1)?.model, 'meta/llama-3.3-70b-instruct');

      // 3. Auto-recovery within NVIDIA when an old/404 model is tried -> finds a working NVIDIA model
      const patchedAgent = await client.patch(w(`/agents/${createdAgent.body.agent.id}`), {
        aiProvider: 'nvidia',
        aiModel: 'broken-model-404',
      });
      assert.equal(patchedAgent.status, 200);
      const recoveredRes = await h.svc.llm.generate(
        { workspaceId: wid, purpose: 'in-provider-recovery-test', preferredProvider: 'nvidia', preferredModel: 'broken-model-404' },
        { system: 'Hi', messages: [{ role: 'user', text: 'hi' }], tier: 'balanced' },
      );
      assert.equal(recoveredRes.provider, 'nvidia');
      assert.notEqual(recoveredRes.model, 'broken-model-404');

      // 3b. Cross-provider fallback when every NVIDIA candidate fails (e.g. broken NVIDIA model -> OpenRouter)
      const fallbackRes = await h.svc.llm.generate(
        { workspaceId: wid, purpose: 'fallback-openrouter-test', preferredProvider: 'openrouter', preferredModel: 'broken-model-404' },
        { system: 'Hi', messages: [{ role: 'user', text: 'hi' }], tier: 'balanced' },
      );
      assert.equal(fallbackRes.provider, 'openrouter');

      // 3c. POST /ai/discover finds working models on each configured key and caches them
      const discover = await client.post(w('/ai/discover'));
      assert.equal(discover.status, 200, JSON.stringify(discover.body));
      const nvidiaDiscovered = discover.body.result.providers.find((p: any) => p.provider === 'nvidia');
      assert.equal(nvidiaDiscovered.ok, true);
      assert.ok(nvidiaDiscovered.models.some((m: any) => m.ok && m.model === 'meta/llama-3.3-70b-instruct'));

      const catalogAfter = await client.get(w('/ai/models'));
      const nvidiaCatalogAfter = catalogAfter.body.providers.find((p: any) => p.id === 'nvidia');
      assert.ok(nvidiaCatalogAfter.workingModels.includes('meta/llama-3.3-70b-instruct'));

      // 4. Assistant conversation stores per-conversation aiProvider & aiModel
      const conv = await client.post(w('/assistant/conversations'), {
        aiProvider: 'nvidia',
        aiModel: 'deepseek-ai/deepseek-r1',
      });
      assert.equal(conv.status, 201);
      assert.equal(conv.body.conversation.aiProvider, 'nvidia');
      assert.equal(conv.body.conversation.aiModel, 'deepseek-ai/deepseek-r1');

      const convPatch = await client.patch(w(`/assistant/conversations/${conv.body.conversation.id}`), {
        aiProvider: 'openrouter',
        aiModel: 'openrouter/auto',
      });
      assert.equal(convPatch.status, 200);
      assert.equal(convPatch.body.conversation.aiProvider, 'openrouter');
      assert.equal(convPatch.body.conversation.aiModel, 'openrouter/auto');

      // 5. AI Engineer session stores per-session aiProvider & aiModel
      const eng = await client.post(w('/engineer/sessions'), {
        prompt: 'Build a hello world CLI in TypeScript',
        aiProvider: 'nvidia',
        aiModel: 'meta/llama-3.3-70b-instruct',
      });
      assert.equal(eng.status, 201);
      assert.equal(eng.body.session.aiProvider, 'nvidia');
      assert.equal(eng.body.session.aiModel, 'meta/llama-3.3-70b-instruct');

      const engPatch = await client.patch(w(`/engineer/sessions/${eng.body.session.id}`), {
        aiProvider: 'nvidia',
        aiModel: 'deepseek-ai/deepseek-r1',
      });
      assert.equal(engPatch.status, 200);
      assert.equal(engPatch.body.session.aiModel, 'deepseek-ai/deepseek-r1');
    } finally {
      await h.close();
    }
  });
});

describe('working-only models, external API keys & Playground', () => {
  it('lists the provider’s chat models without spending anything, manages encrypted external keys, and runs Playground probes/prompts', async () => {
    const adhocSecret = 'gsk_adhoc_secret_998877';
    const savedSecret = 'gsk_saved_secret_112233';
    const badSecret = 'gsk_bad_secret_000000';
    const h = await createHarness({
      realProviders: true,
      fetcher: async (input, init) => {
        const url = String(input);
        const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? (init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
        if (url.endsWith('/models')) {
          if (url.includes('api.groq.com')) {
            return new Response(JSON.stringify({
              data: [
                { id: 'llama-3.3-70b-versatile' },
                { id: 'broken-model-404' },
                { id: 'whisper-large-v3' },
              ],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            data: [
              { id: 'meta/llama-3.3-70b-instruct' },
              { id: 'broken-model-404' },
              { id: 'antigravity-preview-05-2026' },
            ],
          }), { status: 200 });
        }
        if (url.endsWith('/chat/completions')) {
          if (auth.includes(badSecret)) {
            return new Response(`Invalid API key ${badSecret}`, { status: 401 });
          }
          const body = JSON.parse(String(init?.body));
          if (body.model === 'broken-model-404') {
            return new Response(JSON.stringify({ error: { message: 'Model not deployed' } }), { status: 404 });
          }
          return new Response(JSON.stringify({
            model: body.model,
            choices: [{
              message: {
                content: '{"status":"ok"}',
                ...(body.tools ? { tool_calls: [{ id: 'tc_1', function: { name: 'ping_tool', arguments: '{"message":"pong"}' } }] } : {}),
              },
              finish_reason: 'stop',
            }],
            usage: { prompt_tokens: 9, completion_tokens: 6 },
          }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-limit-requests': '100',
              'x-ratelimit-remaining-requests': '92',
            },
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
      overrides: {
        aiProviders: {
          order: ['nvidia'],
          providers: [provider('nvidia', 'nvidia-test-key')],
        },
      },
    });
    try {
      const workspace = await h.workspace();
      const { client, w, wid } = workspace;
      fundCredits(h, wid);

      // 1. The catalog offers what the provider lists, minus non-chat models (antigravity-preview-05-2026). Listing is free:
      //    nothing is marked as working until a model has really answered.
      const catalog = await client.get(w('/ai/models'));
      assert.equal(catalog.status, 200);
      const nvidia = catalog.body.providers.find((p: any) => p.id === 'nvidia');
      assert.ok(nvidia.models.includes('meta/llama-3.3-70b-instruct'));
      assert.ok(nvidia.models.includes('broken-model-404'), 'a model the provider lists is offered');
      assert.deepEqual(nvidia.workingModels, []);
      assert.ok(!nvidia.models.includes('antigravity-preview-05-2026'));

      // 2. External key validation rejects bad schemes and credentialed URLs via validateUrlShape
      const badScheme = await client.post(w('/ai/keys'), {
        providerId: 'custom',
        name: 'Bad Scheme',
        baseUrl: 'ftp://invalid.example/v1',
        apiKey: savedSecret,
      });
      assert.equal(badScheme.status, 400);

      const userinfoUrl = await client.post(w('/ai/keys'), {
        providerId: 'custom',
        name: 'Userinfo URL',
        baseUrl: 'https://user:pass@api.example.com/v1',
        apiKey: savedSecret,
      });
      assert.equal(userinfoUrl.status, 400);

      // 3. Save encrypted custom external key (Groq) and verify secret is masked
      const createdKey = await client.post(w('/ai/keys'), {
        providerId: 'groq',
        name: 'Groq Cloud',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: savedSecret,
        defaultModel: 'llama-3.3-70b-versatile',
      });
      assert.equal(createdKey.status, 201, JSON.stringify(createdKey.body));
      assert.equal(createdKey.body.key.providerId, 'groq');
      assert.ok(!JSON.stringify(createdKey.body).includes(savedSecret));

      const listed = await client.get(w('/ai/keys'));
      assert.equal(listed.status, 200);
      assert.equal(listed.body.keys.length, 1);
      assert.ok(!JSON.stringify(listed.body).includes(savedSecret));

      // 4. Custom external provider appears in /ai/models with the models it lists & routes AI calls
      const catalogWithGroq = await client.get(w('/ai/models'));
      const groq = catalogWithGroq.body.providers.find((p: any) => p.id === 'groq');
      assert.ok(groq);
      assert.equal(groq.isExternal, true);
      assert.ok(groq.models.includes('llama-3.3-70b-versatile'));
      assert.ok(!groq.models.includes('whisper-large-v3'), 'speech models are not chat models');

      const setPref = await client.put(w('/ai/provider'), { provider: 'groq', model: 'llama-3.3-70b-versatile' });
      assert.equal(setPref.status, 200, JSON.stringify(setPref.body));

      const routed = await h.svc.llm.generate(
        { workspaceId: wid, purpose: 'external-provider-route-test' },
        { system: 'Hi', messages: [{ role: 'user', text: 'ping' }], tier: 'balanced' },
      );
      assert.equal(routed.provider, 'groq');
      assert.equal(routed.model, 'llama-3.3-70b-versatile');

      // 4b. Real-time quota endpoint reflects captured live headers & usage stats immediately
      const statusLive = await client.get(w('/ai/providers'));
      assert.equal(statusLive.status, 200);
      const groqStatus = statusLive.body.providers.find((p: any) => p.id === 'groq');
      assert.equal(groqStatus.quota.kind, 'rate_limit');
      assert.equal(groqStatus.quota.used, 8);
      assert.equal(groqStatus.quota.remaining, 92);
      assert.equal(groqStatus.quota.limit, 100);
      assert.equal(groqStatus.quota.percentUsed, 8);
      assert.equal(groqStatus.usage.calls, 1, 'only the live request is metered: listing models sends nothing');
      assert.equal(groqStatus.usage.todayCalls, 1);

      // 5. Playground probes an ad-hoc external key before saving
      const probe = await client.post(w('/ai/playground/probe'), {
        providerType: 'openai',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: adhocSecret,
      });
      assert.equal(probe.status, 200, JSON.stringify(probe.body));
      assert.equal(probe.body.result.ok, true);
      assert.ok(probe.body.result.workingModels.some((m: any) => m.model === 'llama-3.3-70b-versatile'));
      assert.ok(probe.body.result.failedModels.some((m: any) => m.model === 'broken-model-404'));

      // 6. Playground runs prompt with tools + JSON mode and redacts secret on 401 errors
      const runOk = await client.post(w('/ai/playground/run'), {
        providerType: 'openai',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: adhocSecret,
        model: 'llama-3.3-70b-versatile',
        prompt: 'Test ping tool',
        json: true,
        testTools: true,
      });
      assert.equal(runOk.status, 200);
      assert.equal(runOk.body.result.ok, true);
      assert.equal(runOk.body.result.toolCalls[0].name, 'ping_tool');
      assert.ok(runOk.body.result.latencyMs >= 0);

      const runFail = await client.post(w('/ai/playground/run'), {
        providerType: 'openai',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: badSecret,
        model: 'llama-3.3-70b-versatile',
        prompt: 'Should fail auth',
      });
      assert.equal(runFail.status, 200);
      assert.equal(runFail.body.result.ok, false);
      assert.equal(runFail.body.result.kind, 'auth');
      assert.ok(!String(runFail.body.result.error).includes(badSecret));

      // 7. Deleting external key removes it cleanly
      const del = await client.del(w(`/ai/keys/${createdKey.body.key.id}`));
      assert.equal(del.status, 200);
      const afterDel = await client.get(w('/ai/keys'));
      assert.equal(afterDel.body.keys.length, 0);
    } finally {
      await h.close();
    }
  });
});
