import type { AiProviderId } from '../../config.ts';

export type Tier = 'smart' | 'balanced' | 'economy';

export interface ToolDecl {
  name: string;
  description: string;
  /** JSON Schema (object) describing the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'user' | 'assistant' | 'tool';
  text?: string;
  toolCalls?: ToolCall[];
  toolResults?: { id: string; name: string; result: unknown }[];
  /** Provider-specific payload to replay verbatim (e.g. Gemini parts incl. thought signatures). */
  raw?: unknown;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools?: ToolDecl[];
  tier: Tier;
  /** Optional explicit model ID override for the target provider. */
  model?: string;
  /** Ask for a JSON response (not combined with tools). */
  json?: { schema?: Record<string, unknown> };
  temperature?: number;
  maxOutputTokens?: number;
}

export interface RateLimitSnapshot {
  limit?: number;
  remaining?: number;
  used?: number;
  unit: 'requests' | 'tokens';
  reset?: string;
  capturedAt: string;
}

export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: { tokensIn: number; tokensOut: number };
  model: string;
  provider?: string;
  /** Provider-reported USD charge, when the upstream response includes one. */
  costUsd?: number;
  /** Live quota/rate-limit headers captured from the upstream API response. */
  rateLimit?: RateLimitSnapshot;
  raw?: unknown;
  finishReason?: string;
}

export interface ProviderKeyDiagnosis {
  provider: string;
  name: string;
  keySource: 'workspace' | 'server';
  inFallbackOrder: boolean;
  ok: boolean;
  models: { model: string; ok: boolean; reason?: string; kind?: string }[];
  suggestedTier: Tier | null;
  summary: string;
}

export interface KeyDiagnosis {
  ok: boolean;
  providers: ProviderKeyDiagnosis[];
  summary: string;
}

export interface LlmProvider {
  readonly name: string;
  generate(req: LlmRequest): Promise<LlmResponse>;
  /** Tries one tiny request on one specific model for the Gemini key diagnostic. Optional. */
  probe?(model: string): Promise<{ ok: true } | { ok: false; reason: string; kind: LlmError['kind'] }>;
  /** The models the Gemini key diagnostic checks, most preferred first. Optional. */
  modelsToProbe?(): string[];
  /** Returns one vector per input text. Optional: retrieval falls back to keyword search without it. */
  embed?(texts: string[], kind: 'document' | 'query'): Promise<{ vectors: number[][]; model: string; tokens: number }>;
}

/** Create a provider for an API key (undefined key = platform default). Return null if none is configured. */
export type LlmProviderFactory = (apiKey: string | undefined) => LlmProvider | null;

/** What Google said about a "too many requests" answer, so the person is told the real reason and not just "busy". */
export interface RateDetail {
  /** zero = this key has no allowance at all for the model, day = today's allowance is used up, minute = too many in a short time. */
  scope: 'zero' | 'day' | 'minute' | 'unknown';
  retryAfterSec?: number;
  model?: string;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public readonly kind: 'auth' | 'rate_limit' | 'unavailable' | 'blocked' | 'bad_request' | 'empty' | 'not_configured',
    public readonly status?: number,
    public readonly detail?: RateDetail,
  ) {
    super(message);
    this.name = 'LlmError';
  }
  get retryable() {
    return this.kind === 'rate_limit' || this.kind === 'unavailable';
  }
}
