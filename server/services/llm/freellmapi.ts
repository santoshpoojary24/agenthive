import { newId } from '../../lib/crypto.ts';
import { redactString } from '../../lib/logger.ts';
import type { Fetcher } from '../../lib/http.ts';
import type { LlmMessage, LlmProvider, LlmRequest, LlmResponse, Tier, ToolCall } from './types.ts';
import { LlmError } from './types.ts';

export interface FreeLlmApiModel {
  id: string;
  name: string;
  provider: string;
  platforms: string[];
  contextWindow: number | null;
  available: boolean;
  executionStatus: 'ready' | 'needsKey' | 'exhausted' | null;
  supportsTools: boolean;
  supportsVision: boolean;
  supportedParameters: string[];
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
  return '';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function toolArguments(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      throw new Error('not an object');
    } catch {
      throw new LlmError('FreeLLMAPI returned invalid tool-call arguments.', 'bad_request');
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function toOpenAiMessages(system: string, messages: LlmMessage[]) {
  const out: Record<string, unknown>[] = [{ role: 'system', content: system }];
  for (const message of messages) {
    if (message.role === 'tool') {
      for (const result of message.toolResults ?? []) {
        const content = typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? null);
        out.push({ role: 'tool', tool_call_id: result.id, content });
      }
      continue;
    }

    if (message.role === 'user') {
      out.push({ role: 'user', content: message.text ?? '' });
      continue;
    }

    const item: Record<string, unknown> = { role: 'assistant', content: message.text || null };
    if (message.toolCalls?.length) {
      item.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }));
    }
    out.push(item);
  }
  return out;
}

export class FreeLlmApiProvider implements LlmProvider {
  readonly name = 'freellmapi';

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly models: Record<Tier, string>,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  modelsForTier(): Record<Tier, string> {
    return { ...this.models };
  }

  modelsToProbe(): string[] {
    return [...new Set([this.models.smart, this.models.balanced, this.models.economy])];
  }

  async listAvailableModels(): Promise<FreeLlmApiModel[]> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/models?available=true`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.apiKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      const causeCode = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined;
      const code = causeCode && typeof causeCode === 'object' && 'code' in causeCode ? causeCode.code : undefined;
      const detail = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : error instanceof Error ? ` (${error.name})` : '';
      throw new LlmError(`Could not reach the FreeLLMAPI model catalog${detail}. Check its URL and availability.`, 'unavailable');
    }

    const body = await response.json().catch(() => null) as Record<string, any> | null;
    if (!response.ok) {
      const rawMessage = body?.error?.message ?? body?.message;
      const safeMessage = typeof rawMessage === 'string' ? redactString(rawMessage).slice(0, 240) : '';
      if (response.status === 401 || response.status === 403) {
        throw new LlmError('FreeLLMAPI rejected the configured API key. Check FREELLMAPI_API_KEY on the server.', 'auth', response.status);
      }
      if (response.status === 429) {
        throw new LlmError('FreeLLMAPI is rate-limited. Try loading the model catalog again later.', 'rate_limit', response.status);
      }
      if (response.status >= 500 || response.status === 408) {
        throw new LlmError('FreeLLMAPI is temporarily unavailable. Try loading the model catalog again later.', 'unavailable', response.status);
      }
      throw new LlmError(`FreeLLMAPI rejected the model-catalog request${safeMessage ? `: ${safeMessage}` : ` (HTTP ${response.status})`}.`, 'bad_request', response.status);
    }
    if (!body || !Array.isArray(body.data)) {
      throw new LlmError('FreeLLMAPI returned an unexpected model-catalog response.', 'unavailable');
    }
    if (body.data.length > 500) {
      throw new LlmError('FreeLLMAPI returned more than 500 connected models; the catalog cannot be displayed safely.', 'bad_request');
    }

    return body.data.map((item: Record<string, any>) => {
      if (!item || typeof item.id !== 'string' || !item.id) {
        throw new LlmError('FreeLLMAPI returned a model without a valid id.', 'unavailable');
      }
      const parameters = stringList(item.supported_parameters);
      const executionStatus = ['ready', 'needsKey', 'exhausted'].includes(item.execution_status) ? item.execution_status : null;
      return {
        id: item.id,
        name: typeof item.name === 'string' && item.name ? item.name : item.id,
        provider: typeof item.owned_by === 'string' ? item.owned_by : 'Unknown provider',
        platforms: stringList(item.platforms),
        contextWindow: typeof item.context_window === 'number' && Number.isFinite(item.context_window) && item.context_window > 0 ? item.context_window : null,
        available: item.available === true,
        executionStatus,
        supportsTools: item.supports_tools === true || parameters.includes('tools'),
        supportsVision: item.supports_vision === true,
        supportedParameters: parameters,
      };
    });
  }

  async probe(model: string) {
    try {
      await this.call(model, { system: 'Reply with the single word: ok', messages: [{ role: 'user', text: 'ping' }], tier: 'economy', maxOutputTokens: 8 });
      return { ok: true as const };
    } catch (error) {
      const e = error instanceof LlmError ? error : new LlmError('Could not reach FreeLLMAPI.', 'unavailable');
      return { ok: false as const, reason: e.message, kind: e.kind };
    }
  }

  async generate(request: LlmRequest): Promise<LlmResponse> {
    return this.call(this.models[request.tier], request);
  }

  private async call(model: string, request: LlmRequest): Promise<LlmResponse> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: toOpenAiMessages(request.system, request.messages),
          ...(request.tools?.length
            ? {
                tools: request.tools.map((tool) => ({
                  type: 'function',
                  function: { name: tool.name, description: tool.description, parameters: tool.parameters },
                })),
                tool_choice: 'auto',
              }
            : {}),
          ...(request.json ? { response_format: { type: 'json_object' } } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new LlmError('Could not reach the FreeLLMAPI server. Check its URL and availability.', 'unavailable');
    }

    const body = await response.json().catch(() => null) as Record<string, any> | null;
    if (!response.ok) {
      const rawMessage = body?.error?.message ?? body?.message;
      const safeMessage = typeof rawMessage === 'string' ? redactString(rawMessage).slice(0, 240) : '';
      if (response.status === 401 || response.status === 403) {
        throw new LlmError('FreeLLMAPI rejected the configured API key. Check FREELLMAPI_API_KEY on the server.', 'auth', response.status);
      }
      if (response.status === 429) {
        throw new LlmError('FreeLLMAPI or its upstream providers are rate-limited. Try again later.', 'rate_limit', response.status);
      }
      if (response.status >= 500 || response.status === 408) {
        throw new LlmError('FreeLLMAPI or its upstream providers are temporarily unavailable.', 'unavailable', response.status);
      }
      throw new LlmError(`FreeLLMAPI rejected the request${safeMessage ? `: ${safeMessage}` : ` (HTTP ${response.status})`}.`, 'bad_request', response.status);
    }
    if (!body || !Array.isArray(body.choices) || !body.choices[0]?.message) {
      throw new LlmError('FreeLLMAPI returned an unexpected chat-completion response.', 'unavailable');
    }

    const message = body.choices[0].message as Record<string, any>;
    const toolCalls: ToolCall[] = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((call: Record<string, any>) => ({
      id: typeof call.id === 'string' && call.id ? call.id : newId('call', 10),
      name: String(call.function?.name ?? ''),
      args: toolArguments(call.function?.arguments),
    }));
    const text = contentText(message.content);
    if (!text.trim() && toolCalls.length === 0) throw new LlmError('FreeLLMAPI returned an empty response.', 'empty');
    const usage = body.usage ?? {};
    return {
      text,
      toolCalls,
      usage: { tokensIn: Number(usage.prompt_tokens ?? 0), tokensOut: Number(usage.completion_tokens ?? 0) },
      model: typeof body.model === 'string' ? body.model : model,
      finishReason: typeof body.choices[0].finish_reason === 'string' ? body.choices[0].finish_reason : undefined,
    };
  }
}
