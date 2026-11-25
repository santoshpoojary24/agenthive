import { newId } from '../../lib/crypto.ts';
import { redactString } from '../../lib/logger.ts';
import { parseJsonLoose } from '../../lib/rows.ts';
import type { AiProviderConfig } from '../../config.ts';
import type { Fetcher } from '../../lib/http.ts';
import type { LlmMessage, LlmProvider, LlmRequest, LlmResponse, RateLimitSnapshot, ToolCall } from './types.ts';
import { LlmError } from './types.ts';

function openAiMessages(system: string, messages: LlmMessage[], extraSystemNote?: string): Record<string, unknown>[] {
  const sysText = extraSystemNote && !system.toLowerCase().includes('json')
    ? `${system}\n\n${extraSystemNote}`.trim()
    : system;
  const out: Record<string, unknown>[] = [{ role: 'system', content: sysText }];
  for (const message of messages) {
    if (message.role === 'user') {
      out.push({ role: 'user', content: message.text ?? '' });
    } else if (message.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: message.text ?? '',
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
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

function stripThinkBlocks(text: string): string {
  if (!text.includes('<think>')) return text;
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return stripped || text;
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
    if (args === undefined || args === null || (typeof args === 'string' && !args.trim())) {
      args = {};
    } else if (typeof args === 'string') {
      const rawArgs = args;
      try {
        args = JSON.parse(rawArgs);
      } catch {
        try {
          args = parseJsonLoose(rawArgs);
        } catch {
          throw new LlmError('The AI provider returned invalid JSON for a tool call.', 'bad_request');
        }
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

function errorKind(status: number, detail = ''): LlmError['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'rate_limit';
  if (status >= 500 || status === 0 || status === 408) return 'unavailable';
  if (/rate.?limit|quota|credit|insufficient.*balance|billing/i.test(detail)) return 'rate_limit';
  return 'bad_request';
}

function extractErrorDetail(raw: string, secret?: string): string {
  let msg = '';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const err = asRecord(parsed?.error);
    const candidate = err?.message ?? parsed?.message ?? parsed?.detail;
    if (typeof candidate === 'string') msg = candidate;
  } catch {
    msg = raw;
  }
  const clean = redactString(msg.replace(/\s+/g, ' ').trim()).slice(0, 220);
  return secret ? clean.split(secret).join('[REDACTED]') : clean;
}

function parseNumHeader(headers: Headers | undefined, name: string): number | undefined {
  const raw = headers?.get?.(name);
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function extractRateLimits(headers?: Headers): RateLimitSnapshot | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const tokLim = parseNumHeader(headers, 'x-ratelimit-limit-tokens');
  const tokRem = parseNumHeader(headers, 'x-ratelimit-remaining-tokens');
  if (tokLim !== undefined || tokRem !== undefined) {
    return {
      unit: 'tokens',
      ...(tokLim !== undefined ? { limit: tokLim } : {}),
      ...(tokRem !== undefined ? { remaining: tokRem } : {}),
      ...(tokLim !== undefined && tokRem !== undefined ? { used: Math.max(0, tokLim - tokRem) } : {}),
      ...(headers.get('x-ratelimit-reset-tokens') ? { reset: headers.get('x-ratelimit-reset-tokens')! } : {}),
      capturedAt: new Date().toISOString(),
    };
  }
  const reqLim = parseNumHeader(headers, 'x-ratelimit-limit-requests') ?? parseNumHeader(headers, 'ratelimit-limit');
  const reqRem = parseNumHeader(headers, 'x-ratelimit-remaining-requests') ?? parseNumHeader(headers, 'ratelimit-remaining');
  if (reqLim !== undefined || reqRem !== undefined) {
    return {
      unit: 'requests',
      ...(reqLim !== undefined ? { limit: reqLim } : {}),
      ...(reqRem !== undefined ? { remaining: reqRem } : {}),
      ...(reqLim !== undefined && reqRem !== undefined ? { used: Math.max(0, reqLim - reqRem) } : {}),
      ...(headers.get('x-ratelimit-reset-requests') || headers.get('ratelimit-reset')
        ? { reset: (headers.get('x-ratelimit-reset-requests') || headers.get('ratelimit-reset'))! }
        : {}),
      capturedAt: new Date().toISOString(),
    };
  }
  return undefined;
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

  private buildBody(
    req: LlmRequest,
    model: string,
    opts: { includeResponseFormat: boolean; includeParallelToolCalls: boolean; maxTokensOverride?: number },
  ): Record<string, unknown> {
    const extraSystemNote = !opts.includeResponseFormat && req.json ? 'Respond with valid JSON only.' : undefined;
    const body: Record<string, unknown> = {
      model,
      messages: openAiMessages(req.system, req.messages, extraSystemNote),
      temperature: req.temperature ?? 0.4,
    };
    const effectiveMaxTokens = opts.maxTokensOverride ?? req.maxOutputTokens;
    if (effectiveMaxTokens !== undefined) body.max_tokens = effectiveMaxTokens;
    if (req.tools?.length) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = 'auto';
      if (opts.includeParallelToolCalls && this.provider.id === 'nvidia') {
        body.parallel_tool_calls = false;
      }
    } else if (req.json && opts.includeResponseFormat) {
      body.response_format = { type: 'json_object' };
    }
    return body;
  }

  private async postChat(body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
    try {
      return await this.fetcher(`${this.provider.baseUrl}/chat/completions`, {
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
  }

  async generate(req: LlmRequest, timeoutMs = 120_000): Promise<LlmResponse> {
    const targetModel = req.model || this.provider.model;
    let body = this.buildBody(req, targetModel, { includeResponseFormat: true, includeParallelToolCalls: true });
    let response = await this.postChat(body, timeoutMs);

    // Some models (notably on NVIDIA NIM, Cohere, Blaze, xKiro, Groq) reject response_format, parallel_tool_calls,
    // or high max_tokens (e.g. > 8192 or > 4096) with 400/422. Step down cleanly when recoverable.
    for (let retry = 0; retry < 2 && !response.ok && (response.status === 400 || response.status === 422); retry++) {
      const currentMax = typeof body.max_tokens === 'number' ? body.max_tokens : undefined;
      const canShrinkTokens = currentMax !== undefined && currentMax > 4096;
      const hasFormatFlags = Boolean(body.response_format || body.parallel_tool_calls !== undefined);
      if (!canShrinkTokens && !hasFormatFlags) break;
      const nextMax = canShrinkTokens ? (currentMax! > 8192 ? 8192 : 4096) : currentMax;
      body = this.buildBody(req, targetModel, {
        includeResponseFormat: false,
        includeParallelToolCalls: false,
        maxTokensOverride: nextMax,
      });
      response = await this.postChat(body, timeoutMs);
    }

    if (!response.ok) {
      const rawErr = await response.text().catch(() => '');
      const detail = extractErrorDetail(rawErr, this.provider.apiKey);
      const kind = errorKind(response.status, detail);
      const message =
        kind === 'auth'
          ? `${this.provider.name} rejected its API key or model access.`
          : kind === 'rate_limit'
            ? `${this.provider.name} rate limit or quota was reached.`
            : kind === 'unavailable'
              ? `${this.provider.name} is temporarily unavailable.`
              : `${this.provider.name} rejected the AI request (HTTP ${response.status}${detail ? `: ${detail}` : ''}).`;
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
    const rawText = contentText(message?.content);
    const text = stripThinkBlocks(rawText);
    const toolCalls = parseToolCalls(message?.tool_calls);
    if (!text.trim() && toolCalls.length === 0) {
      throw new LlmError(`${this.provider.name} returned an empty response.`, 'empty');
    }
    const usage = asRecord(data.usage);
    const costValue = this.provider.id === 'openrouter' ? usage?.cost ?? data.cost : undefined;
    const cost = typeof costValue === 'number' || typeof costValue === 'string' ? Number(costValue) : Number.NaN;
    const rateLimit = extractRateLimits(response.headers);
    return {
      text,
      toolCalls,
      usage: { tokensIn: nonnegativeNumber(usage?.prompt_tokens), tokensOut: nonnegativeNumber(usage?.completion_tokens) },
      model: typeof data.model === 'string' ? data.model : targetModel,
      provider: this.provider.id,
      ...(Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined,
    };
  }
}
