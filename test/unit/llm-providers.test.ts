import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AiProviderConfig } from '../../server/config.ts';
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
});
