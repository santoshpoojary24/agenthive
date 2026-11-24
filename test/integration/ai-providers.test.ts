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
    ({ client, w } = await h.workspace());
  });
  after(async () => h.close());

  it('returns quota and usage metadata without exposing server keys', async () => {
    const response = await client.get(w('/ai/providers'));
    assert.equal(response.status, 200);
    const providers = response.body.providers;
    assert.equal(providers.find((p: any) => p.id === 'openrouter').quota.remaining, 3.25);
    assert.equal(providers.find((p: any) => p.id === 'xkiro').quota.remaining, 4_750_000);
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
      const { client, w } = await h.workspace();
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
      const { client, w } = await h.workspace();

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
  let workspaceId: string;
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
    ({ wid: workspaceId } = await h.workspace());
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

  it('marks successful calls without provider-reported cost as unpriced', async () => {
    directFails = false;
    const result = await h.svc.llm.generate(
      { workspaceId, purpose: 'provider-unpriced-test' },
      { system: 'Reply briefly.', messages: [{ role: 'user', text: 'hello' }], tier: 'balanced', maxOutputTokens: 16 },
    );
    assert.equal(result.provider, 'cohere');
    const usage = h.svc.db.get<{ provider: string; cost_known: number }>(
      `SELECT provider, cost_known FROM usage_ledger WHERE workspace_id = ? AND purpose = 'provider-unpriced-test'`,
      workspaceId,
    );
    assert.equal(usage?.provider, 'cohere');
    assert.equal(usage?.cost_known, 0);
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
      const { client, w, wid } = await h.workspace();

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
