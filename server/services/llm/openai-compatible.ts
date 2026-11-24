import { newId } from '../../lib/crypto.ts';
import type { AiProviderConfig } from '../../config.ts';
import type { Fetcher } from '../../lib/http.ts';
import type { LlmMessage, LlmProvider, LlmRequest, LlmResponse, ToolCall } from './types.ts';
import { LlmError } from './types.ts';

function openAiMessages(system: string, messages: LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [{ role: 'system', content: system }];
  for (const message of messages) {
    if (message.role === 'user') {
      out.push({ role: 'user', content: message.text ?? '' });
    } else if (message.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: message.text ?? null,
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            }
          : {}),
      });
    } else {
      for (const result of message.toolResults ?? []) {
        out.push({ role: 'tool', tool_call_id: result.id, content: JSON.stringify(result.result ?? null) });
      }
    }
  }
  return out;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return '';
    const text = (part as Record<string, unknown>).text;
    return typeof text === 'string' ? text : '';
  }).join('');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const call = asRecord(item);
    const fn = asRecord(call?.function);
    if (typeof fn?.name !== 'string') throw new LlmError('The AI provider returned a malformed tool call.', 'bad_request');
    let args: unknown = fn.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        throw new LlmError('The AI provider returned invalid JSON for a tool call.', 'bad_request');
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new LlmError('The AI provider returned invalid tool arguments.', 'bad_request');
    }
    return { id: typeof call?.id === 'string' && call.id ? call.id : newId('call', 10), name: fn.name, args: args as Record<string, unknown> };
  });
}

function nonnegativeNumber(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function errorKind(status: number): LlmError['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 500 || status === 0) return 'unavailable';
  return 'bad_request';
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;

  constructor(
    private readonly provider: AiProviderConfig,
    private readonly fetcher: Fetcher = fetch,
  ) {
    if (!provider.apiKey) throw new Error('An API key is required for an AI provider.');
    this.name = provider.id;
  }

  async generate(req: LlmRequest, timeoutMs = 120_000): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model: this.provider.model,
      messages: openAiMessages(req.system, req.messages),
      temperature: req.temperature ?? 0.4,
    };
    if (req.maxOutputTokens !== undefined) body.max_tokens = req.maxOutputTokens;
    if (req.tools?.length) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = 'auto';
      if (this.provider.id === 'nvidia') body.parallel_tool_calls = false;
    } else if (req.json) {
      body.response_format = { type: 'json_object' };
    }

    let response: Response;
    try {
      response = await this.fetcher(`${this.provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.provider.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new LlmError(`${this.provider.name} could not be reached.`, 'unavailable');
    }

    if (!response.ok) {
      const kind = errorKind(response.status);
      const message =
        kind === 'auth'
          ? `${this.provider.name} rejected its API key or model access.`
          : kind === 'rate_limit'
            ? `${this.provider.name} rate limit or quota was reached.`
            : kind === 'unavailable'
              ? `${this.provider.name} is temporarily unavailable.`
              : `${this.provider.name} rejected the AI request (HTTP ${response.status}).`;
      throw new LlmError(message, kind, response.status);
    }

    let data: Record<string, unknown> | null;
    try {
      data = asRecord(await response.json());
    } catch {
      data = null;
    }
    if (!data) throw new LlmError(`${this.provider.name} returned an invalid response.`, 'unavailable');
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const choice = asRecord(choices[0]);
    const message = asRecord(choice?.message);
    const text = contentText(message?.content);
    const toolCalls = parseToolCalls(message?.tool_calls);
    if (!text.trim() && toolCalls.length === 0) {
      throw new LlmError(`${this.provider.name} returned an empty response.`, 'empty');
    }
    const usage = asRecord(data.usage);
    const costValue = this.provider.id === 'openrouter' ? usage?.cost ?? data.cost : undefined;
    const cost = typeof costValue === 'number' || typeof costValue === 'string' ? Number(costValue) : Number.NaN;
    return {
      text,
      toolCalls,
      usage: { tokensIn: nonnegativeNumber(usage?.prompt_tokens), tokensOut: nonnegativeNumber(usage?.completion_tokens) },
      model: typeof data.model === 'string' ? data.model : this.provider.model,
      provider: this.provider.id,
      ...(Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}),
      finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined,
    };
  }
}
