import type { AiProviderConfig, AiProviderId, Config } from '../../config.ts';
import { DEFAULT_ENDPOINTS } from '../../config.ts';
import { parseJson, type Db } from '../../db/index.ts';
import type { SecretBox } from '../../lib/crypto.ts';
import type { Fetcher } from '../../lib/http.ts';
import { AppError } from '../../lib/errors.ts';
import type { UsageService } from '../usage.ts';
import { GeminiProvider } from './gemini.ts';
import { discoverRemoteModels, staticModelsFor } from './models.ts';
import { OpenAiCompatibleProvider } from './openai-compatible.ts';
import { LlmError, type KeyDiagnosis, type LlmProvider, type LlmProviderFactory, type LlmRequest, type LlmResponse, type ProviderKeyDiagnosis, type Tier } from './types.ts';

export * from './types.ts';

export interface LlmMeta {
  workspaceId: string;
  agentId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  purpose: string;
  preferredProvider?: string | null;
  preferredModel?: string | null;
}

interface RoutedProvider {
  id: AiProviderId;
  config: AiProviderConfig;
  provider: LlmProvider;
  modelOverride?: string;
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;

export class LlmGateway {
  private providers = new Map<string, LlmProvider>();
  private modelCache = new Map<string, { at: number; models: string[] }>();
  private factory: LlmProviderFactory;
  private readonly injectedFactory: boolean;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: Config,
    private readonly usage: UsageService,
    factory?: LlmProviderFactory,
    private readonly fetcher: Fetcher = fetch,
  ) {
    this.injectedFactory = Boolean(factory);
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

  /** 'workspace' = the workspace's own key, 'platform' = server key, null = not configured */
  keySource(workspaceId: string): 'workspace' | 'platform' | null {
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const preferred = row ? parseJson<{ aiProvider?: AiProviderId | null }>(row.settings_json, {}).aiProvider : null;
    if (this.workspaceKey(workspaceId) && (!preferred || preferred === 'google')) return 'workspace';
    return this.providerChain(workspaceId).length ? 'platform' : null;
  }

  isConfigured(workspaceId: string): boolean {
    return this.providerChain(workspaceId).length > 0;
  }

  private geminiProvider(key: string): LlmProvider {
    const cacheKey = `google:${key}`;
    let p = this.providers.get(cacheKey);
    if (!p) {
      const created = this.factory(key);
      if (!created) throw new AppError(503, 'ai_not_configured', 'Google Gemini is not configured.');
      p = created;
      this.providers.set(cacheKey, p);
    }
    return p;
  }

  private providerChain(
    workspaceId: string,
    tier: Tier = 'balanced',
    overrideProvider?: string | null,
    overrideModel?: string | null,
  ): RoutedProvider[] {
    const googleKey = this.workspaceKey(workspaceId);
    if (this.injectedFactory) {
      const key = googleKey ?? this.config.gemini.apiKey;
      const provider = this.factory(key);
      if (!provider) return [];
      const google = this.config.aiProviders.providers.find((p) => p.id === 'google')!;
      return [{ id: 'google', config: google, provider, ...(overrideModel ? { modelOverride: overrideModel } : {}) }];
    }

    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const settings = row ? parseJson<{ aiProvider?: AiProviderId | null; aiModel?: string | null }>(row.settings_json, {}) : {};
    const wsPreferred = settings.aiProvider ?? null;
    const wsPreferredModel = settings.aiModel ?? null;

    const cleanOverrideModel = overrideModel?.trim() || null;
    const cleanOverrideProvider = (overrideProvider?.trim() as AiProviderId | undefined) || null;

    let preferred: AiProviderId | null = cleanOverrideProvider ?? wsPreferred;
    const preferredModel = cleanOverrideModel ?? (!cleanOverrideProvider || cleanOverrideProvider === wsPreferred ? wsPreferredModel : null);

    // If only a model was given without a provider, try matching it to a configured provider.
    if (!preferred && preferredModel) {
      const match = this.config.aiProviders.providers.find((p) =>
        staticModelsFor(p, this.config.gemini).includes(preferredModel),
      );
      if (match) preferred = match.id;
    }

    const knownProviderIds = new Set(this.config.aiProviders.providers.map((p) => p.id));
    const order = preferred && knownProviderIds.has(preferred)
      ? [preferred, ...this.config.aiProviders.order.filter((id) => id !== preferred)]
      : googleKey
        ? ['google' as AiProviderId, ...this.config.aiProviders.order.filter((id) => id !== 'google')]
        : this.config.aiProviders.order;
    const configured = new Map(this.config.aiProviders.providers.map((p) => [p.id, p]));
    const chain: RoutedProvider[] = [];
    for (const id of order) {
      const providerConfig = configured.get(id);
      const apiKey = id === 'google' ? googleKey ?? providerConfig?.apiKey : providerConfig?.apiKey;
      if (!providerConfig || !apiKey) continue;
      const isPreferred = Boolean(preferred && id === preferred);
      const customModel = isPreferred && preferredModel ? preferredModel : undefined;
      const routedConfig = id === 'google'
        ? providerConfig
        : { ...providerConfig, model: customModel ?? providerConfig.models[tier] };
      const provider =
        id === 'google'
          ? this.geminiProvider(apiKey)
          : new OpenAiCompatibleProvider(routedConfig, this.fetcher);
      chain.push({ id, config: routedConfig, provider, ...(id === 'google' && customModel ? { modelOverride: customModel } : {}) });
    }
    return chain;
  }

  private providerFor(workspaceId: string): LlmProvider {
    const provider = this.providerChain(workspaceId)[0]?.provider;
    if (!provider) {
      throw new AppError(
        503,
        'ai_not_configured',
        'No AI API key is configured. Add provider keys in Render or add a Gemini key in Settings → AI.',
      );
    }
    return provider;
  }

  providerIds(): AiProviderId[] {
    const configured = new Map(this.config.aiProviders.providers.map((provider) => [provider.id, provider]));
    return this.config.aiProviders.order.filter((id) =>
      id === 'google'
        ? Boolean(this.config.gemini.apiKey || configured.get(id)?.apiKey)
        : Boolean(configured.get(id)?.apiKey),
    );
  }

  isProviderAvailable(workspaceId: string, id: AiProviderId): boolean {
    return (id === 'google' && Boolean(this.workspaceKey(workspaceId))) || this.providerIds().includes(id);
  }

  async providerStatus(workspaceId: string) {
    const usage = new Map(this.usage.byProvider(workspaceId).map((row) => [row.provider, row]));
    const configs = new Map(this.config.aiProviders.providers.map((provider) => [provider.id, provider]));
    const preferred = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const parsed = preferred ? parseJson<{ aiProvider?: AiProviderId | null; aiModel?: string | null }>(preferred.settings_json, {}) : {};
    const preferredProvider = parsed.aiProvider ?? null;
    const preferredModel = parsed.aiModel ?? null;
    const tier = this.defaultTier(workspaceId);
    const known = new Set(this.config.aiProviders.providers.map((p) => p.id));
    const order = preferredProvider && known.has(preferredProvider)
      ? [preferredProvider, ...this.config.aiProviders.order.filter((id) => id !== preferredProvider)]
      : this.workspaceKey(workspaceId)
        ? ['google' as AiProviderId, ...this.config.aiProviders.order.filter((id) => id !== 'google')]
        : this.config.aiProviders.order;
    const providers = await Promise.all(
      order.map(async (id) => {
        const provider = configs.get(id)!;
        const configured = id === 'google' ? Boolean(this.config.gemini.apiKey || this.workspaceKey(workspaceId)) : Boolean(provider.apiKey);
        const stats = usage.get(id);
        const defaultModel = id === 'google' ? this.config.gemini.models[tier] : provider.models[tier];
        return {
          id,
          name: provider.name,
          model: preferredProvider === id && preferredModel ? preferredModel : defaultModel,
          defaultModel,
          models: staticModelsFor(provider, this.config.gemini),
          configured,
          preferred: preferredProvider === id,
          quota: configured ? await this.liveQuota(provider) : { kind: 'not_configured' as const, message: 'Add this key in Render to enable the provider.' },
          usage: {
            tokensIn: stats?.tokensIn ?? 0,
            tokensOut: stats?.tokensOut ?? 0,
            costUsd: stats?.costUsd ?? 0,
            unpricedCalls: stats?.unpricedCalls ?? 0,
          },
          dashboardUrl: provider.dashboardUrl,
        };
      }),
    );
    return { month: new Date().toISOString().slice(0, 7), preferredProvider, preferredModel, order, providers };
  }

  /** Lists all configured and unconfigured providers along with live-discovered + curated models (cached per provider). */
  async modelCatalog(workspaceId: string) {
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const parsed = row ? parseJson<{ aiProvider?: AiProviderId | null; aiModel?: string | null }>(row.settings_json, {}) : {};
    const preferredProvider = parsed.aiProvider ?? null;
    const preferredModel = parsed.aiModel ?? null;
    const tier = this.defaultTier(workspaceId);
    const configs = new Map(this.config.aiProviders.providers.map((p) => [p.id, p]));
    const ids = [...new Set([...this.config.aiProviders.order, ...this.config.aiProviders.providers.map((p) => p.id)])];
    const now = Date.now();
    const providers = await Promise.all(
      ids.map(async (id) => {
        const provider = configs.get(id)!;
        const configured = id === 'google' ? Boolean(this.config.gemini.apiKey || this.workspaceKey(workspaceId)) : Boolean(provider.apiKey);
        const defaultModel = id === 'google' ? this.config.gemini.models[tier] : provider.models[tier];
        let models: string[];
        if (!configured || id === 'google') {
          models = staticModelsFor(provider, this.config.gemini);
        } else {
          const cached = this.modelCache.get(id);
          if (cached && now - cached.at < MODELS_CACHE_TTL_MS) {
            models = cached.models;
          } else {
            models = await discoverRemoteModels(provider, this.fetcher, this.config.gemini);
            this.modelCache.set(id, { at: now, models });
          }
        }
        return {
          id,
          name: provider.name,
          configured,
          defaultModel,
          models,
        };
      }),
    );
    return { preferredProvider, preferredModel, providers };
  }

  private async liveQuota(provider: AiProviderConfig) {
    if (!provider.quotaEndpoint || !provider.apiKey) {
      return { kind: 'not_supported' as const, message: 'Live quota is not available from this provider API. See the provider dashboard.' };
    }
    const url = provider.quotaEndpoint === 'openrouter'
      ? `${provider.baseUrl}/key`
      : `${provider.baseUrl}/usage`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: {         authorization: `Bearer ${provider.apiKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return { kind: 'error' as const, message: 'Could not reach the provider quota endpoint.' };
    }
    if (!response.ok) return { kind: 'error' as const, message: `Quota endpoint returned HTTP ${response.status}.` };
    let payload: Record<string, unknown>;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      return { kind: 'error' as const, message: 'Provider returned an unreadable quota response.' };
    }
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : payload;
    if (provider.quotaEndpoint === 'openrouter') {
      const limit = this.finiteNumber(data.limit);
      const remaining = this.finiteNumber(data.limit_remaining);
      return limit !== undefined || remaining !== undefined
        ? { kind: 'credits' as const, unit: 'USD', limit: limit ?? null, remaining: remaining ?? null, message: 'OpenRouter reports key credit limits in USD.' }
        : { kind: 'not_reported' as const, message: 'OpenRouter did not report a credit limit for this key.' };
    }
    const free = data.free_tokens && typeof data.free_tokens === 'object' ? (data.free_tokens as Record<string, unknown>) : data;
    const limit = this.firstNumber(free, ['limit_per_day', 'daily_limit']);
    const remaining = this.firstNumber(free, ['remaining_today', 'remaining_tokens']);
    const used = this.firstNumber(free, ['used_today']);
    const reportedRemaining = remaining ?? (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
    return limit !== undefined || reportedRemaining !== undefined
      ? { kind: 'quota' as const, unit: 'tokens', limit: limit ?? null, remaining: reportedRemaining ?? null, message: 'xKiro reports its daily token quota.' }
      : { kind: 'not_reported' as const, message: 'xKiro did not include token totals in its quota response.' };
  }

  private finiteNumber(value: unknown): number | undefined {
    if (typeof value !== 'number' && typeof value !== 'string') return undefined;
    if (typeof value === 'string' && !value.trim()) return undefined;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : undefined;
  }

  private firstNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
    for (const key of keys) {
      const value = this.finiteNumber(record[key]);
      if (value !== undefined) return value;
    }
    return undefined;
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

  /** Tests every configured provider key independently, without using the normal fallback chain. */
  async diagnose(workspaceId: string): Promise<KeyDiagnosis> {
    const workspaceKey = this.workspaceKey(workspaceId);
    const configured = new Map(this.config.aiProviders.providers.map((provider) => [provider.id, provider]));
    const serverGoogleKey = this.config.gemini.apiKey || configured.get('google')?.apiKey;
    const googleKeys: { key: string; keySource: ProviderKeyDiagnosis['keySource'] }[] = [];
    if (workspaceKey) googleKeys.push({ key: workspaceKey, keySource: 'workspace' });
    if (serverGoogleKey && !googleKeys.some(({ key }) => key === serverGoogleKey)) googleKeys.push({ key: serverGoogleKey, keySource: 'server' });
    const ids = [...new Set([...this.config.aiProviders.order, ...this.config.aiProviders.providers.map((provider) => provider.id)])];
    if (googleKeys.length && !ids.includes('google')) ids.unshift('google');
    const results = await Promise.all(
      ids.flatMap((id): Promise<ProviderKeyDiagnosis>[] => {
        const inFallbackOrder = this.config.aiProviders.order.includes(id);
        if (id === 'google') return googleKeys.map(({ key, keySource }) => this.diagnoseGemini(workspaceId, key, keySource, inFallbackOrder));
        const provider = configured.get(id);
        if (!provider?.apiKey) return [];
        return [
          (async () => {
            const request: LlmRequest = {
              system: 'Reply with the single word: ok',
              messages: [{ role: 'user', text: 'ping' }],
              tier: 'balanced',
              maxOutputTokens: 256,
            };
            try {
              const response = await new OpenAiCompatibleProvider(provider, this.fetcher).generate(request, 25_000);
              const model = response.model || provider.models.balanced;
              return {
                provider: id,
                name: provider.name,
                keySource: 'server',
                inFallbackOrder,
                ok: true,
                models: [{ model, ok: true }],
                suggestedTier: null,
                summary: `${provider.name} accepted its key and answered with the balanced model.`,
              };
            } catch (error) {
              const reason = error instanceof Error ? error.message : `${provider.name} test failed.`;
              return {
                provider: id,
                name: provider.name,
                keySource: 'server',
                inFallbackOrder,
                ok: false,
                models: [{ model: provider.models.balanced, ok: false, reason, kind: error instanceof LlmError ? error.kind : 'unavailable' }],
                suggestedTier: null,
                summary: reason,
              };
            }
          })(),
        ];
      }),
    );
    const providers = results;
    const passed = providers.filter((provider) => provider.ok).length;
    const ok = providers.length > 0 && passed === providers.length;
    const summary = providers.length === 0
      ? 'No AI provider keys are configured to test.'
      : ok
        ? `All ${providers.length} configured provider keys passed.`
        : passed === 0
          ? `None of the ${providers.length} configured provider keys passed. Check the provider details below.`
          : `${passed} of ${providers.length} configured provider keys passed. Check the provider details below.`;
    return { ok, providers, summary };
  }

  private async diagnoseGemini(
    workspaceId: string,
    key: string,
    keySource: ProviderKeyDiagnosis['keySource'],
    inFallbackOrder: boolean,
  ): Promise<ProviderKeyDiagnosis> {
    const provider = this.geminiProvider(key);
    if (!provider.probe || !provider.modelsToProbe) {
      try {
        const response = await provider.generate({
          system: 'Reply with the single word: ok',
          messages: [{ role: 'user', text: 'ping' }],
          tier: 'balanced',
          maxOutputTokens: 16,
        });
        return {
          provider: 'google',
          name: 'Google Gemini',
          keySource,
          inFallbackOrder,
          ok: true,
          models: [{ model: response.model, ok: true }],
          suggestedTier: null,
          summary: 'Google Gemini accepted the key and returned a response.',
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Google Gemini did not answer.';
        return {
          provider: 'google',
          name: 'Google Gemini',
          keySource,
          inFallbackOrder,
          ok: false,
          models: [{ model: this.config.gemini.models.balanced, ok: false, reason, kind: error instanceof LlmError ? error.kind : 'unavailable' }],
          suggestedTier: null,
          summary: reason,
        };
      }
    }
    const models: ProviderKeyDiagnosis['models'] = [];
    for (const model of provider.modelsToProbe()) {
      const r = await provider.probe(model);
      models.push(r.ok ? { model, ok: true } : { model, ok: false, reason: r.reason, kind: r.kind });
      if (!r.ok && r.kind === 'auth') break; // every model will say the same
    }
    const working = models.filter((m) => m.ok);
    const tiers = this.tierModels();
    const answered = (t: Tier) => models.some((m) => m.ok && m.model === tiers[t]);
    const current = this.defaultTier(workspaceId);
    let suggestedTier: Tier | null = null;
    if (working.length && !answered(current)) suggestedTier = (['balanced', 'economy', 'smart'] as Tier[]).find(answered) ?? null;
    const auth = models.find((m) => !m.ok && m.kind === 'auth');
    let summary: string;
    if (auth) summary = auth.reason ?? 'Google rejected the key.';
    else if (!working.length) summary = models[0]?.reason ?? 'None of the Gemini models answered.';
    else if (working.length === models.length) summary = `The Gemini key works with all ${models.length} configured models.`;
    else summary = `The Gemini key works with ${working.length} of ${models.length} configured models. AgentHive uses the ones that answer.`;
    if (suggestedTier) summary += ` Your chosen level (${current}) is not available on this key; switch to ${suggestedTier} in Settings → AI.`;
    return {
      provider: 'google',
      name: 'Google Gemini',
      keySource,
      inFallbackOrder,
      ok: working.length > 0,
      models,
      suggestedTier,
      summary,
    };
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
    const chain = this.providerChain(meta.workspaceId, req.tier, meta.preferredProvider, meta.preferredModel);
    if (!chain.length) this.providerFor(meta.workspaceId);
    let res: LlmResponse | undefined;
    let routedVia: AiProviderId | undefined;
    let lastError: unknown;
    for (const item of chain) {
      try {
        const providerReq = item.modelOverride ? { ...req, model: item.modelOverride } : req;
        res = await item.provider.generate(providerReq);
        routedVia = item.id;
        break;
      } catch (error) {
        lastError = error;
        if (!(error instanceof LlmError) || error.kind === 'blocked' || error.kind === 'not_configured') throw error;
        if (error.kind === 'auth') this.providers.clear();
      }
    }
    if (!res || !routedVia) throw lastError ?? new LlmError('No configured AI provider could answer.', 'unavailable');
    const costUsd = this.usage.record({
      workspaceId: meta.workspaceId,
      agentId: meta.agentId,
      taskId: meta.taskId,
      runId: meta.runId,
      purpose: meta.purpose,
      model: res.model,
      provider: res.provider ?? routedVia,
      costUsd: res.costUsd,
      tokensIn: res.usage.tokensIn,
      tokensOut: res.usage.tokensOut,
    });
    return { ...res, costUsd };
  }

  supportsEmbeddings(workspaceId: string): boolean {
    const provider = this.googleProviderFor(workspaceId);
    return Boolean(provider && typeof provider.embed === 'function');
  }

  async embed(meta: LlmMeta, texts: string[], kind: 'document' | 'query') {
    const provider = this.googleProviderFor(meta.workspaceId);
    if (!provider?.embed) return null;
    this.usage.assertCanSpend(meta.workspaceId, meta.agentId);
    const out = await provider.embed(texts, kind);
    this.usage.record({
      workspaceId: meta.workspaceId,
      agentId: meta.agentId,
      purpose: meta.purpose,
      model: out.model,
      provider: 'google',
      tokensIn: out.tokens,
      tokensOut: 0,
    });
    return out;
  }

  private googleProviderFor(workspaceId: string): LlmProvider | null {
    const key = this.workspaceKey(workspaceId) ?? this.config.gemini.apiKey;
    if (!key) return null;
    if (this.injectedFactory) return this.factory(key);
    return this.geminiProvider(key);
  }
}
