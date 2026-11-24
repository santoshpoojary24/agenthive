import type { Config } from '../../config.ts';
import { DEFAULT_ENDPOINTS } from '../../config.ts';
import type { Db } from '../../db/index.ts';
import type { SecretBox } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import type { UsageService } from '../usage.ts';
import { GeminiProvider } from './gemini.ts';
import { FreeLlmApiProvider, type FreeLlmApiModel } from './freellmapi.ts';
import { LlmError, type LlmProvider, type LlmProviderFactory, type LlmRequest, type LlmResponse, type Tier } from './types.ts';

export * from './types.ts';

export interface KeyDiagnosis {
  keySource: 'workspace' | 'platform' | 'freellm' | null;
  ok: boolean;
  models: { model: string; ok: boolean; reason?: string; kind?: string }[];
  /** A level the key can actually use, when the current one is not available. */
  suggestedTier: Tier | null;
  summary: string;
}

export interface LlmMeta {
  workspaceId: string;
  agentId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  purpose: string;
}

export interface ServerFreeLlmApiInfo {
  routes: Record<Tier, string>;
  models: FreeLlmApiModel[];
}

export class LlmGateway {
  private providers = new Map<string, LlmProvider>();
  private factory: LlmProviderFactory;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: Config,
    private readonly usage: UsageService,
    factory?: LlmProviderFactory,
  ) {
    this.factory =
      factory ??
      ((key) =>
        key
          ? new GeminiProvider(
              key,
              config.gemini.models,
              config.gemini.embeddingModel,
              config.endpoints.gemini !== DEFAULT_ENDPOINTS.gemini ? config.endpoints.gemini : undefined,
              config.gemini.fallbackModels,
            )
          : null);
  }

  private workspaceKey(workspaceId: string): string | undefined {
    const row = this.db.get<{ gemini_key_enc: string | null }>('SELECT gemini_key_enc FROM workspaces WHERE id = ?', workspaceId);
    if (!row?.gemini_key_enc) return undefined;
    try {
      return this.box.decrypt(row.gemini_key_enc, `ws-gemini:${workspaceId}`);
    } catch {
      return undefined;
    }
  }

  /** The key this workspace's AI calls use: its own, else the server's. Used by the voice engine, which talks to Gemini directly. */
  keyFor(workspaceId: string): string | undefined {
    return this.workspaceKey(workspaceId) ?? this.config.gemini.apiKey;
  }

  /** 'workspace' = its own Gemini key; platform and FreeLLMAPI keys are server-managed. */
  keySource(workspaceId: string): 'workspace' | 'platform' | 'freellm' | null {
    if (this.workspaceKey(workspaceId)) return 'workspace';
    if (this.config.freellmapi.apiKey && this.config.freellmapi.baseUrl) return 'freellm';
    return this.factory(this.config.gemini.apiKey) ? 'platform' : null;
  }

  isConfigured(workspaceId: string): boolean {
    return this.keySource(workspaceId) !== null;
  }

  private providerFor(workspaceId: string): LlmProvider {
    const workspaceKey = this.workspaceKey(workspaceId);
    if (!workspaceKey && this.config.freellmapi.apiKey && this.config.freellmapi.baseUrl) {
      const { apiKey, baseUrl, models } = this.config.freellmapi;
      const cacheKey = `freellmapi:${baseUrl}:${apiKey}:${models.smart}:${models.balanced}:${models.economy}`;
      let provider = this.providers.get(cacheKey);
      if (!provider) {
        provider = new FreeLlmApiProvider(apiKey, baseUrl, models);
        this.providers.set(cacheKey, provider);
      }
      return provider;
    }

    const key = workspaceKey ?? this.config.gemini.apiKey;
    const cacheKey = `gemini:${key ?? '__none__'}`;
    let p = this.providers.get(cacheKey);
    if (!p) {
      const created = this.factory(key);
      if (!created) {
        throw new AppError(
          503,
          'ai_not_configured',
          'No AI provider is configured. Add a Gemini key in Settings → AI or configure the server AI provider.',
        );
      }
      p = created;
      this.providers.set(cacheKey, p);
    }
    return p;
  }

  forgetKey(): void {
    this.providers.clear();
  }

  /** Checks a Gemini API key with one tiny, unmetered request. Throws a friendly AppError when it does not work. */
  async validateKey(key: string): Promise<void> {
    const provider = this.factory(key);
    if (!provider) throw new AppError(503, 'ai_not_configured', 'AI is not available on this server.');
    try {
      await provider.generate({ system: 'Reply with the single word: ok', messages: [{ role: 'user', text: 'ping' }], tier: 'economy', maxOutputTokens: 16 });
    } catch (e) {
      if (e instanceof LlmError && e.kind === 'auth') throw new AppError(400, 'invalid_api_key', 'Google rejected that Gemini API key. Copy it again from Google AI Studio (aistudio.google.com/apikey).');
      if (e instanceof LlmError && (e.kind === 'rate_limit' || e.kind === 'empty')) return; // the key is valid, just busy (or it answered with nothing visible)
      throw new AppError(502, 'ai_unreachable', `Could not verify the key: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }

  /**
   * "Test my key": asks each model one tiny question and says which ones answered, so a person with a free key can see
   * why something fails and what to do, instead of "busy".
   */
  async diagnose(workspaceId: string): Promise<KeyDiagnosis> {
    const provider = this.providerFor(workspaceId);
    return this.diagnoseProvider(provider, this.keySource(workspaceId), this.defaultTier(workspaceId));
  }

  async serverFreeLlmApiInfo(): Promise<ServerFreeLlmApiInfo | null> {
    const { apiKey, baseUrl, models } = this.config.freellmapi;
    if (!apiKey || !baseUrl) return null;
    const provider = new FreeLlmApiProvider(apiKey, baseUrl, models);
    try {
      return { routes: { ...models }, models: await provider.listAvailableModels() };
    } catch (error) {
      if (error instanceof LlmError) throw new AppError(502, 'freellmapi_unavailable', error.message);
      throw error;
    }
  }

  async diagnoseServerFreeLlmApi(workspaceId: string): Promise<KeyDiagnosis> {
    const { apiKey, baseUrl, models } = this.config.freellmapi;
    if (!apiKey || !baseUrl) throw new AppError(503, 'ai_not_configured', 'The server FreeLLMAPI router is not configured.');
    return this.diagnoseProvider(new FreeLlmApiProvider(apiKey, baseUrl, models), 'freellm', this.defaultTier(workspaceId));
  }

  private async diagnoseProvider(provider: LlmProvider, source: KeyDiagnosis['keySource'], current: Tier): Promise<KeyDiagnosis> {
    if (!provider.probe || !provider.modelsToProbe) {
      // A provider without per-model probing: one ordinary call is the whole test.
      try {
        const r = await provider.generate({ system: 'Reply with the single word: ok', messages: [{ role: 'user', text: 'ping' }], tier: 'balanced', maxOutputTokens: 16 });
        return { keySource: source, ok: true, models: [{ model: r.model, ok: true }], suggestedTier: null, summary: 'Your AI key works.' };
      } catch (e) {
        return { keySource: source, ok: false, models: [], suggestedTier: null, summary: e instanceof Error ? e.message : 'The AI did not answer.' };
      }
    }
    const models: KeyDiagnosis['models'] = [];
    for (const model of provider.modelsToProbe()) {
      const r = await provider.probe(model);
      models.push(r.ok ? { model, ok: true } : { model, ok: false, reason: r.reason, kind: r.kind });
      if (!r.ok && r.kind === 'auth') break; // every model will say the same
    }
    const working = models.filter((m) => m.ok);
    const tiers = provider.modelsForTier?.() ?? this.tierModels();
    const answered = (t: Tier) => models.some((m) => m.ok && m.model === tiers[t]);
    let suggestedTier: Tier | null = null;
    if (working.length && !answered(current)) suggestedTier = (['balanced', 'economy', 'smart'] as Tier[]).find(answered) ?? null;
    const auth = models.find((m) => !m.ok && m.kind === 'auth');
    let summary: string;
    if (auth) summary = auth.reason ?? 'Google rejected the key.';
    else if (!working.length) summary = models[0]?.reason ?? 'None of the models answered.';
    else if (working.length === models.length) summary = `Your key works with all ${models.length} models.`;
    else summary = `Your key works with ${working.length} of ${models.length} models. AgentHive uses the ones that answer, so your team keeps working.`;
    if (suggestedTier) summary += ` Your chosen level (${current}) is not available on this key; switch to ${suggestedTier} in Settings → AI.`;
    return { keySource: source, ok: working.length > 0, models, suggestedTier, summary };
  }

  private tierModels(): Record<Tier, string> {
    return { ...this.config.gemini.models };
  }

  defaultTier(workspaceId: string): Tier {
    return (this.db.get<{ ai_tier: Tier }>('SELECT ai_tier FROM workspaces WHERE id = ?', workspaceId)?.ai_tier ?? 'balanced') as Tier;
  }

  /** Metered call: enforces kill switch + budgets before, records usage after. */
  async generate(meta: LlmMeta, req: LlmRequest): Promise<LlmResponse & { costUsd: number }> {
    this.usage.assertCanSpend(meta.workspaceId, meta.agentId);
    const provider = this.providerFor(meta.workspaceId);
    let res: LlmResponse;
    try {
      res = await provider.generate(req);
    } catch (e) {
      if (e instanceof LlmError && e.kind === 'auth') this.providers.clear();
      throw e;
    }
    const costUsd = this.usage.record({
      workspaceId: meta.workspaceId,
      agentId: meta.agentId,
      taskId: meta.taskId,
      runId: meta.runId,
      purpose: meta.purpose,
      model: res.model,
      tokensIn: res.usage.tokensIn,
      tokensOut: res.usage.tokensOut,
    });
    return { ...res, costUsd };
  }

  supportsEmbeddings(workspaceId: string): boolean {
    return typeof this.geminiProviderFor(workspaceId)?.embed === 'function';
  }

  async embed(meta: LlmMeta, texts: string[], kind: 'document' | 'query') {
    const provider = this.geminiProviderFor(meta.workspaceId);
    if (!provider?.embed) return null;
    this.usage.assertCanSpend(meta.workspaceId, meta.agentId);
    const out = await provider.embed(texts, kind);
    this.usage.record({
      workspaceId: meta.workspaceId,
      agentId: meta.agentId,
      purpose: meta.purpose,
      model: out.model,
      tokensIn: out.tokens,
      tokensOut: 0,
    });
    return out;
  }

  private geminiProviderFor(workspaceId: string): LlmProvider | null {
    const key = this.keyFor(workspaceId);
    if (!key) return null;
    const cacheKey = `gemini:${key}`;
    let provider = this.providers.get(cacheKey);
    if (!provider) {
      provider = this.factory(key) ?? undefined;
      if (provider) this.providers.set(cacheKey, provider);
    }
    return provider ?? null;
  }
}
