import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AiProviderConfig, Config } from '../../server/config.ts';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';

const provider = (id: AiProviderConfig['id'], apiKey: string): AiProviderConfig => {
  const details: Record<AiProviderConfig['id'], Omit<AiProviderConfig, 'id' | 'apiKey'>> = {
    google: { name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-test', dashboardUrl: 'https://aistudio.google.com/rate-limit' },
    agnes: { name: 'Agnes AI', baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-test', dashboardUrl: 'https://platform.agnes-ai.com' },
    blaze: { name: 'BlazeAPI', baseUrl: 'https://api.blazeapi.org/paid/v1', model: 'blaze-test', dashboardUrl: 'https://blazeapi.org' },
    cohere: { name: 'Cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'cohere-test', dashboardUrl: 'https://dashboard.cohere.com' },
    nvidia: { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia-test', dashboardUrl: 'https://build.nvidia.com' },
    openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter-test', dashboardUrl: 'https://openrouter.ai/settings/keys', quotaEndpoint: 'openrouter' },
    requesty: { name: 'Requesty', baseUrl: 'https://router.requesty.ai/v1', model: 'requesty-test', dashboardUrl: 'https://requesty.ai' },
    xkiro: { name: 'xKiro', baseUrl: 'https://api.xkiro.com/v1', model: 'xkiro-test', dashboardUrl: 'https://xkiro.com', quotaEndpoint: 'xkiro' },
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

  before(async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/key')) {
        return new Response(JSON.stringify({ data: { limit: 10, limit_remaining: 3.25 } }), { status: 200 });
      }
      if (url.endsWith('/usage')) {
        return new Response(JSON.stringify({ free_tokens: { limit_per_day: 5_000_000, used_today: 250_000 } }), { status: 200 });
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
});

describe('Gemini-only key test', () => {
  it('tests the Gemini key even when another provider is selected', async () => {
    let directRequests = 0;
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
        gemini: geminiConfig('gemini-key-for-test'),
        aiProviders: {
          order: ['cohere', 'google'],
          providers: [
            provider('cohere', 'cohere-secret-for-test'),
            provider('google', 'google-server-key-for-test'),
          ],
        },
      },
    });
    try {
      h.world.geminiKeys.add('gemini-key-for-test');
      const { client, w } = await h.workspace();
      assert.equal((await client.put(w('/ai/provider'), { provider: 'cohere' })).status, 200);

      const response = await client.post(w('/ai/test'));

      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.result.keySource, 'platform');
      assert.equal(response.body.result.ok, true);
      assert.equal(response.body.result.models.length, 7);
      assert.equal(directRequests, 0, 'the selected non-Gemini provider is never called');
      assert.ok(h.world.to('gemini').length > 0, 'Gemini receives the test requests');
    } finally {
      await h.close();
    }
  });

  it('does not test another provider when no Gemini key is configured', async () => {
    let directRequests = 0;
    const h = await createHarness({
      realProviders: true,
      fetcher: async () => {
        directRequests++;
        return new Response('{}', { status: 200 });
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
      assert.equal(response.body.result.keySource, null);
      assert.equal(response.body.result.ok, false);
      assert.match(response.body.result.summary, /No Gemini API key is configured/);
      assert.equal(directRequests, 0);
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

  before(async () => {
    const fetcher: typeof fetch = async () => {
      directRequests++;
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
});
