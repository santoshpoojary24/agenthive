import { GoogleGenAI } from '@google/genai';
import type { Config } from '../../config.ts';
import { newId } from '../../lib/crypto.ts';
import { redactString } from '../../lib/logger.ts';
import { LlmError, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse, type RateDetail, type ToolCall } from './types.ts';

function toContents(messages: LlmMessage[]): any[] {
  const contents: any[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.text ?? '' }] });
    } else if (m.role === 'assistant') {
      if (Array.isArray(m.raw) && m.raw.length) {
        contents.push({ role: 'model', parts: m.raw });
      } else {
        const parts: any[] = [];
        if (m.text) parts.push({ text: m.text });
        for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.args } });
        if (parts.length) contents.push({ role: 'model', parts });
      }
    } else {
      const parts = (m.toolResults ?? []).map((r) => ({
        functionResponse: {
          name: r.name,
          response: r.result && typeof r.result === 'object' && !Array.isArray(r.result) ? (r.result as object) : { output: r.result ?? null },
        },
      }));
      if (parts.length) contents.push({ role: 'user', parts });
    }
  }
  return contents;
}

/** Both key formats (AIza… and the newer AQ.…) work; when Google says no, these are the usual reasons. */
export const KEY_REJECTED =
  'Google rejected the Gemini API key. Copy it again from Google AI Studio (aistudio.google.com/apikey): both AQ.… and AIza… keys work. If you created it in Google Cloud, check that the Generative Language API is enabled for that project and that the key is not restricted to other APIs.';

/** Pulls the reason out of Google's "too many requests" answer: which allowance, and how long to wait. */
export function rateDetail(raw: string, model?: string): RateDetail {
  let retryAfterSec: number | undefined;
  const delay = /"retryDelay"\s*:\s*"?([\d.]+)s/i.exec(raw) ?? /retry in ([\d.]+)\s*s/i.exec(raw);
  if (delay) retryAfterSec = Math.max(1, Math.ceil(Number(delay[1])));
  let scope: RateDetail['scope'] = 'unknown';
  if (/"quotaValue"\s*:\s*"?0"?(?![\d.])/i.test(raw) || /limit:\s*0\b/i.test(raw)) scope = 'zero';
  else if (/PerDay|per day|daily/i.test(raw)) scope = 'day';
  else if (/PerMinute|per minute/i.test(raw) || retryAfterSec !== undefined) scope = 'minute';
  return { scope, retryAfterSec, model };
}

function classify(e: any, model?: string): LlmError {
  const status: number | undefined = e?.status ?? e?.code ?? (typeof e?.error?.code === 'number' ? e.error.code : undefined);
  const raw = String(e?.message || e);
  const msg = redactString(raw);
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return new LlmError('The AI service is rate-limited right now. Please retry shortly.', 'rate_limit', 429, rateDetail(raw, model));
  }
  // A key Google does not recognise is rejected for every model. A key that is fine but not allowed to use THIS model
  // (for example a paid-only model on a free key) is a 403 that names the model: another model may still work.
  if (status === 401 || /API key not valid|API_KEY_INVALID|API key expired|UNAUTHENTICATED/i.test(raw)) {
    return new LlmError(KEY_REJECTED, 'auth', status ?? 401);
  }
  if (status === 403 || /PERMISSION_DENIED/i.test(raw)) {
    return new LlmError(`This key is not allowed to use ${model ?? 'that model'}: ${msg}`, 'bad_request', 403);
  }
  if (status && status >= 500) return new LlmError('The AI service is temporarily unavailable.', 'unavailable', status);
  if (status === 404) return new LlmError(`The configured Gemini model was not found: ${msg}`, 'bad_request', 404);
  if (status === 400) return new LlmError(`The AI request was rejected: ${msg}`, 'bad_request', 400);
  return new LlmError(`AI request failed: ${msg}`, 'unavailable', status);
}

/** The sentence a person reads when every model we tried said "too many requests". Says what is actually wrong, and what to do. */
export function explainRateLimits(failures: { model: string; detail?: RateDetail }[]): string {
  const models = [...new Set(failures.map((f) => f.model))].join(', ');
  const scopes = failures.map((f) => f.detail?.scope ?? 'unknown');
  const wait = Math.max(0, ...failures.map((f) => f.detail?.retryAfterSec ?? 0));
  if (scopes.every((x) => x === 'zero')) {
    return `Your Gemini key has no allowance for the models AgentHive tried (${models}). That usually means the key's Google project has no free quota for them. Open aistudio.google.com/rate-limit to see which models your key can use, or add billing in Google AI Studio, or paste a key from another project. Use "Test my key" in Settings → AI to check.`;
  }
  if (scopes.includes('day') || scopes.every((x) => x === 'zero' || x === 'day')) {
    return `Today's free Gemini allowance on your key is used up (${models}). It resets daily at midnight Pacific time. Until then you can wait, use a key from another Google project, or turn on billing in Google AI Studio.`;
  }
  const after = wait > 0 ? ` Try again in about ${wait} second${wait === 1 ? '' : 's'}.` : ' Try again in a minute.';
  return `Google says this Gemini key is sending requests too fast (${models}); free keys allow only a few per minute.${after}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';
  private readonly ai: GoogleGenAI;
  /** model → time (ms) until which we skip it because it just said "no". Per provider, which is per key. */
  private readonly cooling = new Map<string, number>();

  constructor(
    apiKey: string,
    private readonly models: Config['gemini']['models'],
    private readonly embeddingModel: string,
    baseUrl?: string,
    private readonly fallbackModels: string[] = [],
  ) {
    this.ai = new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  }

  modelsToProbe(): string[] {
    return [...new Set([this.models.smart, this.models.balanced, this.models.economy, ...this.fallbackModels])];
  }

  modelsForTier(): Record<'smart' | 'balanced' | 'economy', string> {
    return { ...this.models };
  }

  async probe(model: string) {
    try {
      await this.callOnce(model, { system: 'Reply with the single word: ok', messages: [{ role: 'user', text: 'ping' }], tier: 'economy' });
      return { ok: true as const };
    } catch (e) {
      const err = e instanceof LlmError ? e : classify(e, model);
      if (err.kind === 'empty') return { ok: true as const }; // it answered, just with nothing visible
      const reason = err.kind === 'rate_limit' ? explainRateLimits([{ model, detail: err.detail }]) : err.message;
      return { ok: false as const, reason, kind: err.kind };
    }
  }

  private coolDown(model: string, err: LlmError): void {
    const d = err.detail;
    let secs = 20;
    if (err.kind === 'rate_limit') secs = d?.scope === 'zero' ? 600 : d?.scope === 'day' ? 300 : Math.max(5, Math.min(d?.retryAfterSec ?? 30, 120));
    else if (err.kind === 'bad_request' && (err.status === 404 || err.status === 403)) secs = 900;
    this.cooling.set(model, Date.now() + secs * 1000);
  }

  /**
   * Tries the model the tier asks for, then the cheaper ones, then the fallbacks. A model that says "too many requests"
   * is skipped for a while, because each model has its own allowance and the next one may well have room.
   */
  async generate(req: LlmRequest): Promise<LlmResponse> {
    const chain = [...new Set([this.models[req.tier], this.models.balanced, this.models.economy, ...this.fallbackModels])];
    const now = Date.now();
    const ready = chain.filter((m) => (this.cooling.get(m) ?? 0) <= now);
    // Everything is cooling down: try them all anyway, in case the key got quota since.
    const order = ready.length ? ready : chain;
    const rateFailures: { model: string; detail?: RateDetail }[] = [];
    const denied: LlmError[] = [];
    let lastErr: LlmError | undefined;
    for (const model of order) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await this.callOnce(model, req);
          this.cooling.delete(model);
          return res;
        } catch (e) {
          const err = e instanceof LlmError ? e : classify(e, model);
          lastErr = err;
          if (err.kind === 'rate_limit') {
            rateFailures.push({ model, detail: err.detail });
            this.coolDown(model, err);
            break; // do not hammer a model that said no: the next one has its own allowance
          }
          if (err.kind === 'bad_request' && (err.status === 404 || err.status === 403)) {
            this.coolDown(model, err); // not available to this key (yet): the next model may be
            denied.push(err);
            break;
          }
          if (err.kind === 'unavailable') {
            if (attempt === 3) {
              this.coolDown(model, err);
              break;
            }
            await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250);
            continue;
          }
          throw err; // auth, blocked, a bad request, an empty answer: another model will not change that
        }
      }
    }
    if (rateFailures.length) {
      const worst = rateFailures.find((f) => f.detail?.scope === 'minute') ?? rateFailures[0];
      throw new LlmError(explainRateLimits(rateFailures), 'rate_limit', 429, { scope: worst.detail?.scope ?? 'unknown', retryAfterSec: worst.detail?.retryAfterSec, model: worst.model });
    }
    if (denied.length && denied.every((d) => d.status === 403)) {
      // Every model refused the key. That is a key problem (restricted to other APIs, or the Generative Language API is off).
      throw new LlmError(`${KEY_REJECTED} (Google said it is not allowed to use these models: ${denied[0]!.message.slice(0, 160)})`, 'auth', 403);
    }
    throw lastErr ?? new LlmError('No Gemini model is available.', 'unavailable');
  }

  private async callOnce(model: string, req: LlmRequest): Promise<LlmResponse> {
    const config: Record<string, unknown> = {
      systemInstruction: req.system,
      temperature: req.temperature ?? 0.4,
    };
    if (req.maxOutputTokens) config.maxOutputTokens = req.maxOutputTokens;
    if (req.tools?.length) {
      config.tools = [
        { functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) },
      ];
    } else if (req.json) {
      config.responseMimeType = 'application/json';
      if (req.json.schema) config.responseJsonSchema = req.json.schema;
    }

    let res: any;
    try {
      res = await this.ai.models.generateContent({ model, contents: toContents(req.messages), config });
    } catch (e) {
      throw classify(e, model);
    }

    if (res?.promptFeedback?.blockReason) {
      throw new LlmError(`The AI declined this request (${res.promptFeedback.blockReason}).`, 'blocked');
    }
    const cand = res?.candidates?.[0];
    const parts: any[] = cand?.content?.parts ?? [];
    const text = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text as string)
      .join('');
    const toolCalls: ToolCall[] = parts
      .filter((p) => p.functionCall)
      .map((p) => ({ id: p.functionCall.id || newId('call', 10), name: String(p.functionCall.name), args: (p.functionCall.args ?? {}) as Record<string, unknown> }));
    if (!text.trim() && toolCalls.length === 0) {
      const reason = cand?.finishReason ? ` (${cand.finishReason})` : '';
      throw new LlmError(`The AI returned an empty response${reason}.`, 'empty');
    }
    const u = res?.usageMetadata ?? {};
    return {
      text,
      toolCalls,
      usage: { tokensIn: Number(u.promptTokenCount ?? 0), tokensOut: Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0) },
      model,
      raw: parts,
      finishReason: cand?.finishReason,
    };
  }

  async embed(texts: string[], kind: 'document' | 'query') {
    const vectors: number[][] = [];
    let tokens = 0;
    for (let i = 0; i < texts.length; i += 50) {
      const batch = texts.slice(i, i + 50);
      let res: any;
      try {
        res = await this.ai.models.embedContent({
          model: this.embeddingModel,
          contents: batch,
          config: { taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT', outputDimensionality: 768 },
        });
      } catch (e) {
        throw classify(e);
      }
      const list: any[] = res?.embeddings ?? [];
      if (list.length !== batch.length) throw new LlmError('Embedding service returned an unexpected result.', 'unavailable');
      for (const emb of list) vectors.push(emb.values as number[]);
      tokens += batch.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
    }
    return { vectors, model: this.embeddingModel, tokens };
  }
}
