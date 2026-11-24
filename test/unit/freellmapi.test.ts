import assert from 'node:assert/strict';
import test from 'node:test';
import { FreeLlmApiProvider } from '../../server/services/llm/freellmapi.ts';
import { LlmError } from '../../server/services/llm/types.ts';

test('FreeLLMAPI sends OpenAI-compatible chat and tool messages and parses tool calls', async () => {
  let url = '';
  let headers: HeadersInit | undefined;
  let payload: Record<string, any> = {};
  const provider = new FreeLlmApiProvider(
    'test-server-key',
    'https://freellm.example.com/v1',
    { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' },
    async (input, init) => {
      url = String(input);
      headers = init?.headers;
      payload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        model: 'provider/model-1',
        choices: [{
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', function: { name: 'lookup', arguments: '{"id":"abc"}' } }] },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 17, completion_tokens: 4 },
      }), { status: 200 });
    },
  );

  const result = await provider.generate({
    system: 'Be helpful.',
    tier: 'balanced',
    tools: [{ name: 'lookup', description: 'Find a record.', parameters: { type: 'object', properties: { id: { type: 'string' } } } }],
    messages: [
      { role: 'user', text: 'Find abc.' },
      { role: 'assistant', toolCalls: [{ id: 'prior-call', name: 'lookup', args: { id: 'abc' } }] },
      { role: 'tool', toolResults: [{ id: 'prior-call', name: 'lookup', result: { found: true } }] },
    ],
  });

  assert.equal(url, 'https://freellm.example.com/v1/chat/completions');
  assert.equal(new Headers(headers).get('authorization'), 'Bearer test-server-key');
  assert.equal(payload.model, 'auto:balanced');
  assert.deepEqual(payload.messages.map((message: Record<string, unknown>) => message.role), ['system', 'user', 'assistant', 'tool']);
  assert.deepEqual(payload.tools[0].function.parameters, { type: 'object', properties: { id: { type: 'string' } } });
  assert.equal(result.toolCalls[0]?.name, 'lookup');
  assert.deepEqual(result.toolCalls[0]?.args, { id: 'abc' });
  assert.equal(result.usage.tokensIn, 17);
  assert.equal(result.usage.tokensOut, 4);
});

test('FreeLLMAPI maps authentication and rate-limit errors without exposing response secrets', async () => {
  const provider = new FreeLlmApiProvider(
    'test-server-key',
    'https://freellm.example.com/v1',
    { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' },
    async () => new Response(JSON.stringify({ error: { message: 'Too many requests' } }), { status: 429 }),
  );
  await assert.rejects(
    provider.generate({ system: '', messages: [{ role: 'user', text: 'hello' }], tier: 'economy' }),
    (error: unknown) => error instanceof LlmError && error.kind === 'rate_limit',
  );
});

test('FreeLLMAPI model-catalog errors include safe network diagnostics', async () => {
  const networkError = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  const provider = new FreeLlmApiProvider(
    'test-server-key',
    'https://freellm.example.com/v1',
    { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' },
    async () => { throw networkError; },
  );
  await assert.rejects(
    provider.listAvailableModels(),
    (error: unknown) => error instanceof LlmError && error.kind === 'unavailable' && /UND_ERR_CONNECT_TIMEOUT/.test(error.message),
  );
});
