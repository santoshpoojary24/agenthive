import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AiProviderConfig } from '../../server/config.ts';
import { parseJsonLoose } from '../../server/lib/rows.ts';
import { discoverRemoteModels } from '../../server/services/llm/models.ts';
import { OpenAiCompatibleProvider } from '../../server/services/llm/openai-compatible.ts';
import { LlmError } from '../../server/services/llm/types.ts';

const request = {
  system: 'Be concise.',
  tier: 'balanced' as const,
  messages: [
    { role: 'user' as const, text: 'Add two numbers.' },
    { role: 'assistant' as const, toolCalls: [{ id: 'call-1', name: 'add', args: { a: 2, b: 3 } }] },
    { role: 'tool' as const, toolResults: [{ id: 'call-1', name: 'add', result: { total: 5 } }] },
  ],
  tools: [{ name: 'add', description: 'Add numbers.', parameters: { type: 'object', properties: { a: { type: 'number' } } } }],
};

const config = (id: AiProviderConfig['id']): AiProviderConfig => ({
  id,
  name: id,
  apiKey: 'secret-for-test-only',
  baseUrl: 'https://provider.example/v1',
  model: 'model-test',
  models: { smart: 'model-test-smart', balanced: 'model-test', economy: 'model-test-economy' },
  dashboardUrl: 'https://provider.example',
});

describe('OpenAI-compatible AI providers', () => {
  it('converts AgentHive tools and messages, and returns token/cost metadata', async () => {
    let sent: Record<string, any> | undefined;
    const provider = new OpenAiCompatibleProvider(config('nvidia'), async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        model: 'model-test',
        choices: [{ message: { content: 'Done.', tool_calls: [{ id: 'call-2', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 11, completion_tokens: 4 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const result = await provider.generate(request);

    assert.equal(sent?.messages[0].role, 'system');
    assert.equal(sent?.messages[3].tool_call_id, 'call-1');
    assert.equal(sent?.parallel_tool_calls, false);
    assert.equal(result.text, 'Done.');
    assert.deepEqual(result.toolCalls[0], { id: 'call-2', name: 'add', args: { a: 2, b: 3 } });
    assert.deepEqual(result.usage, { tokensIn: 11, tokensOut: 4 });
    assert.equal(result.provider, 'nvidia');
    assert.equal(result.costUsd, undefined);
  });

  it('accepts OpenRouter reported cost in USD', async () => {
    const provider = new OpenAiCompatibleProvider(config('openrouter'), async () => new Response(JSON.stringify({
      model: 'model-test',
      choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 4, cost: 0.0002 },
    }), { status: 200 }));

    const result = await provider.generate({ system: '', messages: [], tier: 'balanced' });

    assert.equal(result.costUsd, 0.0002);
  });

  it('does not expose credentials in provider errors', async () => {
    const key = 'private-test-key';
    const provider = new OpenAiCompatibleProvider({ ...config('cohere'), apiKey: key }, async () => new Response('invalid token', { status: 401 }));

    await assert.rejects(
      () => provider.generate({ system: '', messages: [], tier: 'balanced' }),
      (error: unknown) => error instanceof LlmError && error.kind === 'auth' && !error.message.includes(key),
    );
  });

  it('uses explicit req.model override and retries 400/422 without response_format', async () => {
    const bodies: Record<string, any>[] = [];
    const provider = new OpenAiCompatibleProvider(config('nvidia'), async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.response_format) {
        return new Response(JSON.stringify({ error: { message: 'response_format unsupported' } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: '<think>reasoning {"ignored":true}</think>\n{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200 });
    });

    const result = await provider.generate({
      system: 'Output json',
      messages: [{ role: 'user', text: 'hi' }],
      tier: 'balanced',
      model: 'meta/llama-3.3-70b-instruct',
      json: {},
    });

    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]?.model, 'meta/llama-3.3-70b-instruct');
    assert.equal(bodies[1]?.response_format, undefined);
    assert.equal(result.model, 'meta/llama-3.3-70b-instruct');
    assert.deepEqual(parseJsonLoose(result.text), { ok: true });
  });

  it('treats HTTP 402 as rate_limit and parses empty tool arguments safely', async () => {
    const provider402 = new OpenAiCompatibleProvider(config('openrouter'), async () => new Response(JSON.stringify({ error: { message: 'insufficient credits' } }), { status: 402 }));
    await assert.rejects(
      () => provider402.generate({ system: '', messages: [], tier: 'balanced' }),
      (error: unknown) => error instanceof LlmError && error.kind === 'rate_limit',
    );

    const providerEmptyArgs = new OpenAiCompatibleProvider(config('nvidia'), async () => new Response(JSON.stringify({
      model: 'meta/llama-3.3-70b-instruct',
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'ping', arguments: '' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }), { status: 200 }));
    const res = await providerEmptyArgs.generate({ system: '', messages: [], tier: 'balanced' });
    assert.deepEqual(res.toolCalls, [{ id: 'c1', name: 'ping', args: {} }]);
  });

  it('discovers models from OpenAI-compatible /models endpoint and merges curated NVIDIA models', async () => {
    const models = await discoverRemoteModels(config('nvidia'), async (url) => {
      assert.ok(String(url).endsWith('/models'));
      return new Response(JSON.stringify({
        data: [
          { id: 'nvidia/llama-3.1-nemotron-ultra-253b-v1' },
          { id: 'nvidia/nv-embedqa-e5-v5' }, // embedding filtered out
          { id: 'meta/llama-3.3-70b-instruct' },
        ],
      }), { status: 200 });
    });

    assert.ok(models.includes('nvidia/llama-3.1-nemotron-ultra-253b-v1'));
    assert.ok(models.includes('meta/llama-3.3-70b-instruct'));
    assert.ok(models.includes('nvidia/nemotron-3-ultra-550b-a55b'));
    assert.ok(!models.includes('nvidia/nv-embedqa-e5-v5'));
  });

  it('discovers Google Gemini generateContent models and filters out non-chat preview/image/research models', async () => {
    const models = await discoverRemoteModels(
      config('google'),
      async (url) => {
        assert.ok(String(url).includes('/v1beta/models'));
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/antigravity-preview-05-2026', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/deep-research-max-preview-04-2026', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-computer-use-preview-10-2025', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3-pro-image-preview', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-native-audio-dialog', supportedGenerationMethods: ['generateContent'] },
          ],
        }), { status: 200 });
      },
    );

    assert.ok(models.includes('gemini-3.8-flash'));
    assert.ok(models.includes('gemini-2.5-flash'));
    assert.ok(!models.includes('gemini-embedding-001'));
    assert.ok(!models.includes('antigravity-preview-05-2026'));
    assert.ok(!models.includes('deep-research-max-preview-04-2026'));
    assert.ok(!models.includes('gemini-2.5-computer-use-preview-10-2025'));
    assert.ok(!models.includes('gemini-2.5-flash-image'));
    assert.ok(!models.includes('gemini-3-pro-image-preview'));
    assert.ok(!models.includes('gemini-2.5-flash-native-audio-dialog'));
  });

  it('steps down max_tokens on HTTP 400 when a model enforces a lower token ceiling', async () => {
    const maxTokensSent: number[] = [];
    const provider = new OpenAiCompatibleProvider(config('nvidia'), async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      maxTokensSent.push(body.max_tokens);
      if (body.max_tokens > 8192) {
        return new Response(JSON.stringify({ error: { message: 'max_tokens must be <= 8192' } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: '<!DOCTYPE html><html><body>OK</body></html>' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      }), { status: 200 });
    });

    const result = await provider.generate({
      system: 'Write HTML',
      messages: [{ role: 'user', text: 'Landing page' }],
      tier: 'smart',
      maxOutputTokens: 24_000,
    });

    assert.deepEqual(maxTokensSent, [24_000, 8192]);
    assert.match(result.text, /<!DOCTYPE html>/);
  });
});
