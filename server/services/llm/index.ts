import type { AiProviderConfig, AiProviderId, Config } from '../../config.ts';
import { DEFAULT_ENDPOINTS } from '../../config.ts';
import { nowIso, parseJson, type Db } from '../../db/index.ts';
import { newId, type SecretBox } from '../../lib/crypto.ts';
import type { Fetcher } from '../../lib/http.ts';
import { AppError, badRequest, notFound } from '../../lib/errors.ts';
import { redactString } from '../../lib/logger.ts';
import { validateUrlShape } from '../../lib/ssrf.ts';
import type { AuditService } from '../audit.ts';
import { BudgetError, type UsageService } from '../usage.ts';
import { GeminiProvider } from './gemini.ts';
import { discoverRemoteModels, staticModelsFor } from './models.ts';
import { OpenAiCompatibleProvider } from './openai-compatible.ts';
import { LlmError, type KeyDiagnosis, type LlmProvider, type LlmProviderFactory, type LlmRequest, type LlmResponse, type ProviderKeyDiagnosis, type RateLimitSnapshot, type Tier } from './types.ts';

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

export interface ExternalKeyInput {
  providerId?: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  defaultModel?: string | null;
}

interface WorkspaceAiKeyRow {
  id: string;
  workspace_id: string;
  provider_id: string;
  name: string;
  base_url: string;
  api_key_enc: string;
  default_model: string | null;
  enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface ResolvedProvider {
  id: string;
  name: string;
  apiKey?: string;
  baseUrl: string;
  model: string;
  models: { smart: string; balanced: string; economy: string };
  dashboardUrl: string;
  quotaEndpoint?: 'openrouter' | 'xkiro';
  isExternal: boolean;
  keySource: 'workspace' | 'server';
}

interface RoutedProvider {
  id: string;
  config: ResolvedProvider;
  provider: LlmProvider;
  modelOverride?: string;
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;
const VERIFIED_CATALOG_TTL_MS = 10 * 60_000;
const MODEL_COOLDOWN_MS = 15 * 60_000;
const BUILTIN_IDS = new Set<AiProviderId>(['google', 'agnes', 'blaze', 'cohere', 'nvidia', 'openrouter', 'requesty', 'xkiro']);

const maskKey = (k: string) => (k.length <= 6 ? '••••••' : `${k.slice(0, 3)}••••${k.slice(-4)}`);

export class LlmGateway {
  private providers = new Map<string, LlmProvider>();
  private modelCache = new Map<string, { at: number; models: string[] }>();
  private verifiedCatalog = new Map<string, { at: number; models: string[]; failedCount: number }>();
  private verifiedModels = new Map<string, string[]>();
  private coolingModels = new Map<string, number>();
  private liveRateLimits = new Map<string, RateLimitSnapshot>();
  private factory: LlmProviderFactory;
  private readonly injectedFactory: boolean;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: Config,
    private readonly usage: UsageService,
    factory?: LlmProviderFactory,
    private readonly fetcher: Fetcher = fetch,
    private readonly audit?: AuditService,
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

  private externalKeyRows(workspaceId: string): WorkspaceAiKeyRow[] {
    try {
      return this.db.all<WorkspaceAiKeyRow>(
        'SELECT * FROM workspace_ai_keys WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at DESC',
        workspaceId,
      );
    } catch {
      return [];
    }
  }

  private decryptExternalKey(row: WorkspaceAiKeyRow): string | undefined {
    try {
      return this.box.decrypt(row.api_key_enc, `ws-ai-key:${row.workspace_id}:${row.id}`);
    } catch {
      return undefined;
    }
  }

  /** Lists workspace-added external/custom AI keys without exposing raw secrets. */
  listExternalKeys(workspaceId: string) {
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    return this.externalKeyRows(workspaceId).map((row) => {
      const dec = this.decryptExternalKey(row);
      const locked = creditsExhausted && row.provider_id !== 'google';
      return {
        id: row.id,
        providerId: row.provider_id,
        name: row.name,
        baseUrl: row.base_url,
        defaultModel: row.default_model,
        enabled: Boolean(row.enabled),
        locked,
        maskedKey: dec ? maskKey(dec) : '••••••',
        isCustom: !BUILTIN_IDS.has(row.provider_id as AiProviderId),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  addExternalKey(workspaceId: string, input: ExternalKeyInput, userId?: string) {
    const name = input.name.trim();
    const apiKey = input.apiKey.trim();
    if (!name) throw badRequest('Provider name is required.');
    if (!apiKey) throw badRequest('API key is required.');
    const rawUrl = input.baseUrl.trim().replace(/\/+$/, '');
    const parsedUrl = validateUrlShape(rawUrl, {
      allowHttp: this.config.allowPrivateNetwork,
      allowPrivate: this.config.allowPrivateNetwork,
    });
    const baseUrl = parsedUrl.toString().replace(/\/+$/, '');
    const rawPid = input.providerId?.trim().toLowerCase() || '';
    const isBuiltin = BUILTIN_IDS.has(rawPid as AiProviderId);
    const providerId = isBuiltin ? rawPid : rawPid && /^[a-z0-9_-]{2,40}$/.test(rawPid) ? rawPid : newId('ext', 10);
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    if (creditsExhausted) {
      const isGeminiHost = /generativelanguage\.googleapis\.com/i.test(baseUrl);
      if (providerId !== 'google' || /^sk-/.test(apiKey) || (!isGeminiHost && !this.config.allowPrivateNetwork)) {
        throw new BudgetError(
          'Free tier allows only your Google Gemini API key. Add Razorpay credits to add and use other AI provider keys.',
          'credits',
        );
      }
    }
    const defaultModel = input.defaultModel?.trim() || null;
    const id = newId('aik', 12);
    const now = nowIso();
    const enc = this.box.encrypt(apiKey, `ws-ai-key:${workspaceId}:${id}`);

    this.db.tx(() => {
      // Replace any prior workspace key for the same built-in providerId
      if (isBuiltin) {
        this.db.run('DELETE FROM workspace_ai_keys WHERE workspace_id = ? AND provider_id = ?', workspaceId, providerId);
      }
      this.db.run(
        `INSERT INTO workspace_ai_keys (id, workspace_id, provider_id, name, base_url, api_key_enc, default_model, enabled, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,1,?,?,?)`,
        id,
        workspaceId,
        providerId,
        name.slice(0, 80),
        baseUrl.slice(0, 300),
        enc,
        defaultModel,
        userId ?? null,
        now,
        now,
      );
    });
    this.invalidateWorkspaceCaches(workspaceId);
    return this.listExternalKeys(workspaceId).find((k) => k.id === id)!;
  }

  removeExternalKey(workspaceId: string, keyId: string): void {
    const row = this.db.get<WorkspaceAiKeyRow>('SELECT * FROM workspace_ai_keys WHERE id = ? AND workspace_id = ?', keyId, workspaceId);
    if (!row) throw notFound('AI key');
    this.db.run('DELETE FROM workspace_ai_keys WHERE id = ? AND workspace_id = ?', keyId, workspaceId);
    this.invalidateWorkspaceCaches(workspaceId);
  }

  private invalidateWorkspaceCaches(workspaceId?: string): void {
    this.providers.clear();
    if (!workspaceId) {
      this.verifiedCatalog.clear();
      this.modelCache.clear();
      return;
    }
    for (const k of [...this.verifiedCatalog.keys()]) {
      if (k.startsWith(`${workspaceId}:`)) this.verifiedCatalog.delete(k);
    }
    for (const k of [...this.modelCache.keys()]) {
      if (k.startsWith(`${workspaceId}:`)) this.modelCache.delete(k);
    }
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

  /** The Gemini key this workspace's AI calls use: its own, external override, else the server's (unless credits exhausted, where only workspace key works). */
  keyFor(workspaceId: string): string | undefined {
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    const google = this.resolvedProviders(workspaceId).find((p) => p.id === 'google');
    if (creditsExhausted) {
      return google?.keySource === 'workspace' ? google.apiKey : (this.externalGoogleKey(workspaceId) ?? this.workspaceKey(workspaceId));
    }
    return google?.apiKey ?? this.workspaceKey(workspaceId) ?? this.config.gemini.apiKey;
  }

  /** Returns an enabled workspace-added external Google key, if present. */
  externalGoogleKey(workspaceId: string): string | undefined {
    const row = this.externalKeyRows(workspaceId).find((r) => r.provider_id === 'google');
    return row ? this.decryptExternalKey(row) : undefined;
  }

  /** 'workspace' = workspace-added key(s), 'platform' = server key, null = not configured */
  keySource(workspaceId: string): 'workspace' | 'platform' | null {
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const preferred = row ? parseJson<{ aiProvider?: string | null }>(row.settings_json, {}).aiProvider : null;
    const resolved = this.resolvedProviders(workspaceId);
    const wsOwned = resolved.filter((p) => p.keySource === 'workspace' && Boolean(p.apiKey));
    if (wsOwned.length && (!preferred || wsOwned.some((p) => p.id === preferred))) return 'workspace';
    return this.providerChain(workspaceId).length ? 'platform' : null;
  }

  isConfigured(workspaceId: string): boolean {
    return this.providerChain(workspaceId).length > 0;
  }

  assertAvailable(workspaceId: string, provider?: string | null): void {
    this.usage.assertCanSpend(workspaceId, null, { provider });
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

  /** Merges built-in server providers with workspace Google key and workspace external/custom keys. */
  private resolvedProviders(workspaceId: string): ResolvedProvider[] {
    const wsGoogleKey = this.workspaceKey(workspaceId);
    const extRows = this.externalKeyRows(workspaceId);
    const extByPid = new Map<string, WorkspaceAiKeyRow>();
    const customRows: WorkspaceAiKeyRow[] = [];
    for (const r of extRows) {
      if (BUILTIN_IDS.has(r.provider_id as AiProviderId)) extByPid.set(r.provider_id, r);
      else customRows.push(r);
    }

    const list: ResolvedProvider[] = this.config.aiProviders.providers.map((p) => {
      const override = extByPid.get(p.id);
      const overrideKey = override ? this.decryptExternalKey(override) : undefined;
      if (p.id === 'google') {
        const key = overrideKey ?? wsGoogleKey ?? p.apiKey ?? this.config.gemini.apiKey;
        return {
          ...p,
          apiKey: key,
          baseUrl: override?.base_url || p.baseUrl,
          model: override?.default_model || p.model,
          isExternal: Boolean(overrideKey || wsGoogleKey),
          keySource: overrideKey || wsGoogleKey ? 'workspace' : 'server',
        };
      }
      if (override && overrideKey) {
        const dm = override.default_model?.trim();
        return {
          ...p,
          apiKey: overrideKey,
          baseUrl: override.base_url || p.baseUrl,
          model: dm || p.model,
          models: dm ? { smart: dm, balanced: dm, economy: dm } : p.models,
          isExternal: true,
          keySource: 'workspace',
        };
      }
      return { ...p, isExternal: false, keySource: 'server' };
    });

    for (const r of customRows) {
      const key = this.decryptExternalKey(r);
      if (!key) continue;
      const dm = r.default_model?.trim() || 'auto';
      list.push({
        id: r.provider_id,
        name: r.name,
        apiKey: key,
        baseUrl: r.base_url,
        model: dm,
        models: { smart: dm, balanced: dm, economy: dm },
        dashboardUrl: r.base_url,
        isExternal: true,
        keySource: 'workspace',
      });
    }
    return list;
  }

  private providerChain(
    workspaceId: string,
    tier: Tier = 'balanced',
    overrideProvider?: string | null,
    overrideModel?: string | null,
  ): RoutedProvider[] {
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    const resolved = this.resolvedProviders(workspaceId);
    const byId = new Map(resolved.map((p) => [p.id, p]));
    const googleResolved = byId.get('google');
    const googleKey = googleResolved?.apiKey;
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const settings = row ? parseJson<{ aiProvider?: string | null; aiModel?: string | null }>(row.settings_json, {}) : {};
    const wsPreferred = settings.aiProvider ?? null;
    const wsPreferredModel = settings.aiModel ?? null;

    const cleanOverrideModel = overrideModel?.trim() || null;
    const cleanOverrideProvider = overrideProvider?.trim() || null;
    const activeExplicitProvider = cleanOverrideProvider ?? wsPreferred;

    if (creditsExhausted) {
      if (activeExplicitProvider && activeExplicitProvider !== 'google') {
        throw new BudgetError(
          `Credits reached 0, so "${activeExplicitProvider}" and all non-Gemini keys are locked. Add Razorpay credits to unlock them, or use your workspace Gemini key.`,
          'credits',
        );
      }
      if (!googleResolved || googleResolved.keySource !== 'workspace' || !googleKey) {
        return [];
      }
    }

    if (this.injectedFactory) {
      const key = creditsExhausted ? (googleResolved?.keySource === 'workspace' ? googleKey : undefined) : (googleKey ?? this.config.gemini.apiKey);
      const provider = this.factory(key);
      if (!provider || !googleResolved) return [];
      return [{ id: 'google', config: googleResolved, provider, ...(cleanOverrideModel ? { modelOverride: cleanOverrideModel } : {}) }];
    }

    let preferred: string | null = activeExplicitProvider;
    const preferredModel = cleanOverrideModel ?? (!cleanOverrideProvider || cleanOverrideProvider === wsPreferred ? wsPreferredModel : null);

    // If only a model was given without a provider, try matching it to a configured provider.
    if (!preferred && preferredModel) {
      const match = resolved.find((p) =>
        p.apiKey &&
        (!creditsExhausted || (p.id === 'google' && p.keySource === 'workspace')) &&
        (staticModelsFor(p, this.config.gemini).includes(preferredModel) || (this.verifiedModels.get(p.id) ?? []).includes(preferredModel)),
      );
      if (match) preferred = match.id;
    }

    const customIds = resolved.filter((p) => !BUILTIN_IDS.has(p.id as AiProviderId)).map((p) => p.id);
    const baseOrder = [...this.config.aiProviders.order, ...customIds];
    const order = preferred && byId.has(preferred)
      ? [preferred, ...baseOrder.filter((id) => id !== preferred)]
      : googleResolved?.keySource === 'workspace' && googleKey
        ? ['google', ...baseOrder.filter((id) => id !== 'google')]
        : baseOrder;

    const chain: RoutedProvider[] = [];
    for (const id of order) {
      const providerConfig = byId.get(id);
      const apiKey = providerConfig?.apiKey;
      if (!providerConfig || !apiKey) continue;
      if (creditsExhausted && !(id === 'google' && providerConfig.keySource === 'workspace')) continue;
      const isPreferred = Boolean(preferred && id === preferred);
      const customModel = isPreferred && preferredModel ? preferredModel : undefined;
      const routedConfig = id === 'google'
        ? providerConfig
        : { ...providerConfig, model: customModel ?? providerConfig.models[tier] };
      const provider =
        id === 'google'
          ? this.geminiProvider(apiKey)
          : new OpenAiCompatibleProvider(routedConfig as AiProviderConfig, this.fetcher);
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
        'No AI API key is configured. Add an API key in Settings → AI or configure keys in Render.',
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

  isProviderAvailable(workspaceId: string, id: string): boolean {
    const found = this.resolvedProviders(workspaceId).find((p) => p.id === id);
    if (!found?.apiKey) return false;
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    if (creditsExhausted && !(found.id === 'google' && found.keySource === 'workspace')) return false;
    return true;
  }

  async providerStatus(workspaceId: string) {
    const usage = new Map(this.usage.byProvider(workspaceId).map((row) => [row.provider, row]));
    const budgetSummary = this.usage.summary(workspaceId);
    const credits = this.usage.creditState(workspaceId);
    const resolved = this.resolvedProviders(workspaceId);
    const configs = new Map(resolved.map((p) => [p.id, p]));
    const preferred = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const parsed = preferred ? parseJson<{ aiProvider?: string | null; aiModel?: string | null }>(preferred.settings_json, {}) : {};
    const preferredProvider = parsed.aiProvider ?? null;
    const preferredModel = parsed.aiModel ?? null;
    const tier = this.defaultTier(workspaceId);
    const allIds = [...new Set([...this.config.aiProviders.order, ...resolved.map((p) => p.id)])];
    const order = preferredProvider && configs.has(preferredProvider)
      ? [preferredProvider, ...allIds.filter((id) => id !== preferredProvider)]
      : this.workspaceKey(workspaceId)
        ? ['google', ...allIds.filter((id) => id !== 'google')]
        : allIds;
    const providers = await Promise.all(
      order.map(async (id) => {
        const provider = configs.get(id)!;
        const configured = Boolean(provider.apiKey);
        const locked = Boolean(credits.creditsExhausted && !(id === 'google' && provider.keySource === 'workspace'));
        const lockReason = locked
          ? id === 'google'
            ? 'Server Gemini key is locked at 0 credits — add your own Gemini key or top up via Razorpay.'
            : 'Locked at 0 credits — top up via Razorpay to unlock non-Gemini keys.'
          : null;
        const stats = usage.get(id);
        const defaultModel = id === 'google' ? this.config.gemini.models[tier] : provider.models[tier];
        return {
          id,
          name: provider.name,
          model: preferredProvider === id && preferredModel ? preferredModel : defaultModel,
          defaultModel,
          models: staticModelsFor(provider, this.config.gemini),
          configured,
          isExternal: provider.isExternal,
          keySource: provider.keySource,
          locked,
          lockReason,
          preferred: preferredProvider === id,
          quota: locked
            ? { kind: 'not_configured' as const, unit: 'tokens' as const, used: null, limit: null, remaining: null, percentUsed: null, message: lockReason! }
            : configured
              ? await this.liveQuota(provider as AiProviderConfig, stats)
              : { kind: 'not_configured' as const, unit: 'tokens' as const, used: null, limit: null, remaining: null, percentUsed: null, message: 'Add a key in Render or below.' },
          usage: {
            calls: stats?.calls ?? 0,
            tokensIn: stats?.tokensIn ?? 0,
            tokensOut: stats?.tokensOut ?? 0,
            tokensTotal: (stats?.tokensIn ?? 0) + (stats?.tokensOut ?? 0),
            todayCalls: stats?.todayCalls ?? 0,
            todayTokens: stats?.todayTokens ?? 0,
            todayCostUsd: stats?.todayCostUsd ?? 0,
            costUsd: stats?.costUsd ?? 0,
            unpricedCalls: stats?.unpricedCalls ?? 0,
          },
          dashboardUrl: provider.dashboardUrl,
        };
      }),
    );
    return {
      month: new Date().toISOString().slice(0, 7),
      fetchedAt: nowIso(),
      budget: {
        budgetUsd: budgetSummary.budgetUsd,
        spentUsd: budgetSummary.spentUsd,
        remainingUsd: budgetSummary.budgetUsd > 0 ? Math.max(0, budgetSummary.budgetUsd - budgetSummary.spentUsd) : null,
      },
      credits,
      preferredProvider,
      preferredModel,
      order,
      providers,
    };
  }

  /** Probes candidate chat models on a provider and keeps ONLY models that actually respond successfully. */
  private async verifyProviderModels(
    workspaceId: string,
    provider: ResolvedProvider,
    opts: { maxCandidates?: number; extraModels?: string[] } = {},
  ): Promise<{ working: { model: string; latencyMs: number }[]; failed: { model: string; reason: string; kind: string }[]; allDiscoveredCount: number }> {
    const cacheKey = `${workspaceId}:${provider.id}`;
    const discovered = await discoverRemoteModels(provider, this.fetcher, this.config.gemini, {
      googleKey: provider.id === 'google' ? provider.apiKey : undefined,
      geminiBaseUrl: provider.id === 'google' && this.config.endpoints.gemini !== DEFAULT_ENDPOINTS.gemini ? this.config.endpoints.gemini : undefined,
    });
    this.modelCache.set(cacheKey, { at: Date.now(), models: discovered });

    const maxCandidates = opts.maxCandidates ?? 10;
    const candidates = [...new Set([...(opts.extraModels ?? []), ...discovered].map((m) => m.trim()).filter(Boolean))].slice(0, maxCandidates);

    if (provider.id === 'google') {
      if (this.injectedFactory) {
        const working = [this.config.gemini.models.smart, this.config.gemini.models.balanced, this.config.gemini.models.economy]
          .filter(Boolean)
          .map((model) => ({ model, latencyMs: 1 }));
        return { working, failed: [], allDiscoveredCount: discovered.length };
      }
      const gem = this.geminiProvider(provider.apiKey!);
      const working: { model: string; latencyMs: number }[] = [];
      const failed: { model: string; reason: string; kind: string }[] = [];
      if (!gem.probe) return { working, failed, allDiscoveredCount: discovered.length };

      // Probe first model to fail fast on rejected API keys before fanning out
      const first = candidates[0];
      if (first) {
        const t0 = Date.now();
        const r0 = await gem.probe(first);
        if (r0.ok) working.push({ model: first, latencyMs: Date.now() - t0 });
        else {
          failed.push({ model: first, reason: r0.reason, kind: r0.kind });
          if (r0.kind === 'auth') return { working, failed, allDiscoveredCount: discovered.length };
        }
      }
      const restResults = await Promise.all(
        candidates.slice(1).map(async (model) => {
          const t0 = Date.now();
          const r = await gem.probe!(model);
          return { model, r, latencyMs: Date.now() - t0 };
        }),
      );
      for (const item of restResults) {
        if (item.r.ok) working.push({ model: item.model, latencyMs: item.latencyMs });
        else failed.push({ model: item.model, reason: item.r.reason, kind: item.r.kind });
      }
      return { working, failed, allDiscoveredCount: discovered.length };
    }

    const client = new OpenAiCompatibleProvider(provider as AiProviderConfig, this.fetcher);
    const working: { model: string; latencyMs: number }[] = [];
    const failed: { model: string; reason: string; kind: string }[] = [];

    const probeOne = async (model: string) => {
      const t0 = Date.now();
      try {
        await client.generate(
          { system: 'Reply with: ok', messages: [{ role: 'user', text: 'ping' }], tier: 'balanced', model, maxOutputTokens: 256 },
          8_000,
        );
        return { ok: true as const, model, latencyMs: Date.now() - t0 };
      } catch (err) {
        const kind = err instanceof LlmError ? err.kind : 'unavailable';
        const reason = err instanceof Error ? err.message : 'Test failed.';
        return { ok: false as const, model, reason, kind };
      }
    };

    const first = candidates[0];
    if (first) {
      const r0 = await probeOne(first);
      if (r0.ok) working.push({ model: r0.model, latencyMs: r0.latencyMs });
      else {
        failed.push({ model: r0.model, reason: r0.reason, kind: r0.kind });
        if (r0.kind === 'auth') return { working, failed, allDiscoveredCount: discovered.length };
      }
    }

    const restResults = await Promise.all(candidates.slice(1).map((m) => probeOne(m)));
    for (const r of restResults) {
      if (r.ok) working.push({ model: r.model, latencyMs: r.latencyMs });
      else {
        if (r.kind === 'bad_request' || r.kind === 'empty') this.coolModel(provider.id, r.model);
        failed.push({ model: r.model, reason: r.reason, kind: r.kind });
      }
    }
    return { working, failed, allDiscoveredCount: discovered.length };
  }

  /** Lists providers with ONLY verified working models so unavailable/broken models never appear in selectors. */
  async modelCatalog(workspaceId: string) {
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    const parsed = row ? parseJson<{ aiProvider?: string | null; aiModel?: string | null }>(row.settings_json, {}) : {};
    const preferredProvider = parsed.aiProvider ?? null;
    const preferredModel = parsed.aiModel ?? null;
    const credits = this.usage.creditState(workspaceId);
    const resolved = this.resolvedProviders(workspaceId);
    const byId = new Map(resolved.map((p) => [p.id, p]));
    const ids = [...new Set([...this.config.aiProviders.order, ...resolved.map((p) => p.id)])];
    const now = Date.now();

    const providers = await Promise.all(
      ids.map(async (id) => {
        const provider = byId.get(id)!;
        const configured = Boolean(provider.apiKey);
        const locked = Boolean(credits.creditsExhausted && !(id === 'google' && provider.keySource === 'workspace'));
        if (!configured) {
          return {
            id,
            name: provider.name,
            configured: false,
            isExternal: provider.isExternal,
            keySource: provider.keySource,
            locked,
            defaultModel: '',
            workingModels: [] as string[],
            models: [] as string[],
            unavailableCount: 0,
          };
        }

        const cacheKey = `${workspaceId}:${id}:${provider.apiKey!.slice(-6)}`;
        let cached = this.verifiedCatalog.get(cacheKey);
        if (!cached || now - cached.at >= VERIFIED_CATALOG_TTL_MS) {
          const result = await this.verifyProviderModels(workspaceId, provider, { maxCandidates: 10 });
          const workingIds = result.working.map((w) => w.model);
          if (workingIds.length) {
            this.verifiedModels.set(id, workingIds);
          }
          cached = { at: now, models: workingIds, failedCount: result.failed.length };
          this.verifiedCatalog.set(cacheKey, cached);
        }

        const runtimeVerified = (this.verifiedModels.get(id) ?? []).filter((m) => !this.isModelCooling(id, m));
        const workingModels = [...new Set([...cached.models, ...runtimeVerified])].filter((m) => !this.isModelCooling(id, m));

        return {
          id,
          name: provider.name,
          configured: !locked,
          isExternal: provider.isExternal,
          keySource: provider.keySource,
          locked,
          defaultModel: workingModels[0] ?? '',
          workingModels,
          models: workingModels,
          unavailableCount: cached.failedCount,
        };
      }),
    );
    return { preferredProvider, preferredModel, creditsExhausted: credits.creditsExhausted, nonGeminiLocked: credits.nonGeminiLocked, providers };
  }

  private markModelWorking(id: string, model: string): void {
    const clean = model.trim();
    if (!clean) return;
    this.coolingModels.delete(`${id}:${clean}`);
    const existing = this.verifiedModels.get(id) ?? [];
    this.verifiedModels.set(id, [clean, ...existing.filter((m) => m !== clean)].slice(0, 20));
  }

  private coolModel(id: string, model: string): void {
    this.coolingModels.set(`${id}:${model}`, Date.now() + MODEL_COOLDOWN_MS);
    // Remove newly cooled model from verifiedCatalog entries for this provider
    for (const [key, entry] of this.verifiedCatalog.entries()) {
      if (key.includes(`:${id}:`)) {
        entry.models = entry.models.filter((m) => m !== model);
      }
    }
  }

  private isModelCooling(id: string, model: string): boolean {
    const until = this.coolingModels.get(`${id}:${model}`);
    if (!until) return false;
    if (until <= Date.now()) {
      this.coolingModels.delete(`${id}:${model}`);
      return false;
    }
    return true;
  }

  private candidateModelsFor(id: string, providerConfig: ResolvedProvider, primaryModel: string, maxCount = 3): string[] {
    const verified = this.verifiedModels.get(id) ?? [];
    const cached = this.modelCache.get(id)?.models ?? [];
    const staticList = staticModelsFor(providerConfig, this.config.gemini);
    const all = [...new Set([primaryModel, ...verified, ...staticList, ...cached].filter(Boolean))];
    const ready = all.filter((m) => !this.isModelCooling(id, m));
    return (ready.length ? ready : [primaryModel]).slice(0, maxCount);
  }

  private pctOf(used: number | undefined | null, limit: number | undefined | null): number | null {
    if (used === undefined || used === null || !limit || limit <= 0) return null;
    return Math.min(100, Math.round((used / limit) * 1000) / 10);
  }

  private async liveQuota(
    provider: AiProviderConfig,
    stats?: { tokensIn: number; tokensOut: number; costUsd: number; calls: number; todayTokens: number; todayCalls: number },
  ) {
    const trackedTokens = (stats?.tokensIn ?? 0) + (stats?.tokensOut ?? 0);
    const snap = this.liveRateLimits.get(provider.id);
    const freshSnap = snap && Date.now() - Date.parse(snap.capturedAt) < 30 * 60_000 ? snap : undefined;

    if (!provider.quotaEndpoint || !provider.apiKey) {
      if (freshSnap && (freshSnap.limit !== undefined || freshSnap.remaining !== undefined)) {
        const used = freshSnap.used ?? (freshSnap.limit !== undefined && freshSnap.remaining !== undefined ? Math.max(0, freshSnap.limit - freshSnap.remaining) : undefined);
        return {
          kind: 'rate_limit' as const,
          unit: freshSnap.unit,
          limit: freshSnap.limit ?? null,
          remaining: freshSnap.remaining ?? null,
          used: used ?? null,
          percentUsed: this.pctOf(used, freshSnap.limit),
          reset: freshSnap.reset ?? null,
          capturedAt: freshSnap.capturedAt,
          message: 'Live quota from upstream API headers.',
        };
      }
      return {
        kind: 'tracked' as const,
        unit: 'tokens' as const,
        limit: null,
        remaining: null,
        used: trackedTokens,
        percentUsed: null,
        message: 'Tracked from workspace calls (provider API does not expose balance).',
      };
    }

    const url = provider.quotaEndpoint === 'openrouter'
      ? `${provider.baseUrl}/key`
      : `${provider.baseUrl}/usage`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: { authorization: `Bearer ${provider.apiKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return {
        kind: 'error' as const,
        unit: provider.quotaEndpoint === 'openrouter' ? ('USD' as const) : ('tokens' as const),
        limit: null,
        remaining: null,
        used: provider.quotaEndpoint === 'openrouter' ? (stats?.costUsd ?? 0) : trackedTokens,
        percentUsed: null,
        message: 'Could not reach provider quota endpoint.',
      };
    }
    if (!response.ok) {
      return {
        kind: 'error' as const,
        unit: provider.quotaEndpoint === 'openrouter' ? ('USD' as const) : ('tokens' as const),
        limit: null,
        remaining: null,
        used: provider.quotaEndpoint === 'openrouter' ? (stats?.costUsd ?? 0) : trackedTokens,
        percentUsed: null,
        message: `Quota endpoint returned HTTP ${response.status}.`,
      };
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      return {
        kind: 'error' as const,
        unit: provider.quotaEndpoint === 'openrouter' ? ('USD' as const) : ('tokens' as const),
        limit: null,
        remaining: null,
        used: provider.quotaEndpoint === 'openrouter' ? (stats?.costUsd ?? 0) : trackedTokens,
        percentUsed: null,
        message: 'Provider returned an unreadable quota response.',
      };
    }
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : payload;
    if (provider.quotaEndpoint === 'openrouter') {
      const limit = this.finiteNumber(data.limit);
      const remaining = this.finiteNumber(data.limit_remaining);
      const used = this.finiteNumber(data.usage) ?? (limit !== undefined && remaining !== undefined ? Math.max(0, limit - remaining) : stats?.costUsd);
      return limit !== undefined || remaining !== undefined || used !== undefined
        ? {
            kind: 'credits' as const,
            unit: 'USD' as const,
            limit: limit ?? null,
            remaining: remaining ?? null,
            used: used ?? null,
            percentUsed: this.pctOf(used, limit),
            capturedAt: nowIso(),
            message: 'OpenRouter live key credits in USD.',
          }
        : { kind: 'not_reported' as const, unit: 'USD' as const, limit: null, remaining: null, used: stats?.costUsd ?? 0, percentUsed: null, message: 'OpenRouter did not report a credit limit.' };
    }
    const free = data.free_tokens && typeof data.free_tokens === 'object' ? (data.free_tokens as Record<string, unknown>) : data;
    const limit = this.firstNumber(free, ['limit_per_day', 'daily_limit']);
    const remaining = this.firstNumber(free, ['remaining_today', 'remaining_tokens']);
    const used = this.firstNumber(free, ['used_today']);
    const reportedRemaining = remaining ?? (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
    const reportedUsed = used ?? (limit !== undefined && reportedRemaining !== undefined ? Math.max(0, limit - reportedRemaining) : undefined);
    return limit !== undefined || reportedRemaining !== undefined
      ? {
          kind: 'quota' as const,
          unit: 'tokens' as const,
          limit: limit ?? null,
          remaining: reportedRemaining ?? null,
          used: reportedUsed ?? null,
          percentUsed: this.pctOf(reportedUsed, limit),
          capturedAt: nowIso(),
          message: 'xKiro live daily token quota.',
        }
      : { kind: 'not_reported' as const, unit: 'tokens' as const, limit: null, remaining: null, used: trackedTokens, percentUsed: null, message: 'xKiro did not include token totals.' };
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

  forgetKey(workspaceId?: string): void {
    this.invalidateWorkspaceCaches(workspaceId);
  }

  private safeError(err: unknown, secret?: string | null): string {
    let msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
    if (secret && secret.trim()) {
      msg = msg.split(secret.trim()).join('[REDACTED]');
    }
    return redactString(msg);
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

  /** Tests every configured provider key independently (including workspace external/custom keys), without using the normal fallback chain. */
  async diagnose(workspaceId: string): Promise<KeyDiagnosis> {
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    const resolved = this.resolvedProviders(workspaceId);
    const byId = new Map(resolved.map((p) => [p.id, p]));
    const workspaceGoogleKey = this.workspaceKey(workspaceId);
    const extGoogleOverride = byId.get('google')?.keySource === 'workspace' ? byId.get('google')?.apiKey : undefined;
    const serverGoogleKey = this.config.gemini.apiKey || this.config.aiProviders.providers.find((p) => p.id === 'google')?.apiKey;

    const googleKeys: { key: string; keySource: ProviderKeyDiagnosis['keySource'] }[] = [];
    const primaryWsGoogle = extGoogleOverride ?? workspaceGoogleKey;
    if (primaryWsGoogle) googleKeys.push({ key: primaryWsGoogle, keySource: 'workspace' });
    if (workspaceGoogleKey && !googleKeys.some(({ key }) => key === workspaceGoogleKey)) {
      googleKeys.push({ key: workspaceGoogleKey, keySource: 'workspace' });
    }
    if (serverGoogleKey && !googleKeys.some(({ key }) => key === serverGoogleKey)) {
      googleKeys.push({ key: serverGoogleKey, keySource: 'server' });
    }

    const customIds = resolved.filter((p) => !BUILTIN_IDS.has(p.id as AiProviderId)).map((p) => p.id);
    const ids = [...new Set([...this.config.aiProviders.order, ...resolved.map((p) => p.id), ...customIds])];
    if (googleKeys.length && !ids.includes('google')) ids.unshift('google');

    const results = await Promise.all(
      ids.flatMap((id): Promise<ProviderKeyDiagnosis>[] => {
        const inFallbackOrder = this.config.aiProviders.order.includes(id as AiProviderId) || customIds.includes(id);
        if (id === 'google') {
          return googleKeys.map(({ key, keySource }) =>
            creditsExhausted && keySource !== 'workspace'
              ? Promise.resolve({
                  provider: 'google',
                  name: 'Google Gemini (Server)',
                  keySource,
                  inFallbackOrder,
                  ok: false,
                  models: [],
                  suggestedTier: null,
                  summary: 'Locked at 0 credits — add your own Gemini key or top up via Razorpay.',
                })
              : this.diagnoseGemini(workspaceId, key, keySource, inFallbackOrder),
          );
        }
        const provider = byId.get(id);
        if (!provider?.apiKey) return [];
        if (creditsExhausted) {
          return [
            Promise.resolve({
              provider: id,
              name: provider.name,
              keySource: provider.keySource,
              inFallbackOrder,
              ok: false,
              models: [],
              suggestedTier: null,
              summary: 'Locked at 0 credits — top up via Razorpay to unlock.',
            }),
          ];
        }
        return [
          (async () => {
            const client = new OpenAiCompatibleProvider(provider as AiProviderConfig, this.fetcher);
            const request: LlmRequest = {
              system: 'Reply with the single word: ok',
              messages: [{ role: 'user', text: 'ping' }],
              tier: 'balanced',
              maxOutputTokens: 256,
            };
            const probed: ProviderKeyDiagnosis['models'] = [];
            try {
              const response = await client.generate(request, 25_000);
              const workingModel = provider.models.balanced || response.model;
              this.markModelWorking(id, workingModel);
              if (response.model && response.model !== workingModel) this.markModelWorking(id, response.model);
              return {
                provider: id,
                name: provider.name,
                keySource: provider.keySource,
                inFallbackOrder,
                ok: true,
                models: [{ model: workingModel, ok: true }],
                suggestedTier: null,
                summary: `${provider.name} accepted its key and answered with ${workingModel}.`,
              };
            } catch (error) {
              const reason = this.safeError(error, provider.apiKey);
              const kind = error instanceof LlmError ? error.kind : 'unavailable';
              probed.push({ model: provider.models.balanced, ok: false, reason, kind });
              // If the key itself was not rejected (401/403) or rate-limited, probe candidate models on this key!
              if (kind === 'bad_request' || kind === 'empty') {
                this.coolModel(id, provider.models.balanced);
                const discovered = await discoverRemoteModels(provider, this.fetcher, this.config.gemini);
                this.modelCache.set(`${workspaceId}:${id}`, { at: Date.now(), models: discovered });
                const candidates = [...new Set([...staticModelsFor(provider, this.config.gemini), ...discovered])]
                  .filter((m) => m !== provider.models.balanced)
                  .slice(0, 5);
                for (const candidate of candidates) {
                  try {
                    const res = await client.generate({ ...request, model: candidate }, 20_000);
                    this.markModelWorking(id, candidate);
                    if (res.model && res.model !== candidate) this.markModelWorking(id, res.model);
                    probed.push({ model: candidate, ok: true });
                    return {
                      provider: id,
                      name: provider.name,
                      keySource: provider.keySource,
                      inFallbackOrder,
                      ok: true,
                      models: probed,
                      suggestedTier: null,
                      summary: `${provider.name} default model (${provider.models.balanced}) failed, but working model found: ${candidate}.`,
                    };
                  } catch (subErr) {
                    const subKind = subErr instanceof LlmError ? subErr.kind : 'unavailable';
                    probed.push({
                      model: candidate,
                      ok: false,
                      reason: this.safeError(subErr, provider.apiKey),
                      kind: subKind,
                    });
                    if (subKind === 'auth' || subKind === 'rate_limit') break;
                  }
                }
              }
              return {
                provider: id,
                name: provider.name,
                keySource: provider.keySource,
                inFallbackOrder,
                ok: false,
                models: probed,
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
      if (r.ok) {
        this.markModelWorking('google', model);
        models.push({ model, ok: true });
      } else {
        models.push({ model, ok: false, reason: r.reason, kind: r.kind });
      }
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

  /** Discovers models on every configured API key (including workspace external/custom keys) and probes candidates to find which models actually work. */
  async discoverWorkingModels(workspaceId: string): Promise<KeyDiagnosis> {
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    const resolved = this.resolvedProviders(workspaceId);
    const byId = new Map(resolved.map((p) => [p.id, p]));
    const workspaceGoogleKey = this.workspaceKey(workspaceId);
    const extGoogleOverride = byId.get('google')?.keySource === 'workspace' ? byId.get('google')?.apiKey : undefined;
    const serverGoogleKey = this.config.gemini.apiKey || this.config.aiProviders.providers.find((p) => p.id === 'google')?.apiKey;
    const googleKeys: { key: string; keySource: ProviderKeyDiagnosis['keySource'] }[] = [];
    const primaryWsGoogle = extGoogleOverride ?? workspaceGoogleKey;
    if (primaryWsGoogle) googleKeys.push({ key: primaryWsGoogle, keySource: 'workspace' });
    if (workspaceGoogleKey && !googleKeys.some(({ key }) => key === workspaceGoogleKey)) {
      googleKeys.push({ key: workspaceGoogleKey, keySource: 'workspace' });
    }
    if (serverGoogleKey && !googleKeys.some(({ key }) => key === serverGoogleKey)) {
      googleKeys.push({ key: serverGoogleKey, keySource: 'server' });
    }

    const customIds = resolved.filter((p) => !BUILTIN_IDS.has(p.id as AiProviderId)).map((p) => p.id);
    const ids = [...new Set([...this.config.aiProviders.order, ...resolved.map((p) => p.id), ...customIds])];
    if (googleKeys.length && !ids.includes('google')) ids.unshift('google');

    const providers = await Promise.all(
      ids.flatMap((id): Promise<ProviderKeyDiagnosis>[] => {
        const inFallbackOrder = this.config.aiProviders.order.includes(id as AiProviderId) || customIds.includes(id);
        if (id === 'google') {
          return googleKeys.map(({ key, keySource }) =>
            creditsExhausted && keySource !== 'workspace'
              ? Promise.resolve({
                  provider: 'google',
                  name: 'Google Gemini (Server)',
                  keySource,
                  inFallbackOrder,
                  ok: false,
                  models: [],
                  suggestedTier: null,
                  summary: 'Locked at 0 credits — add your own Gemini key or top up via Razorpay.',
                })
              : this.diagnoseGemini(workspaceId, key, keySource, inFallbackOrder),
          );
        }
        const provider = byId.get(id);
        if (!provider?.apiKey) return [];
        if (creditsExhausted) {
          return [
            Promise.resolve({
              provider: id,
              name: provider.name,
              keySource: provider.keySource,
              inFallbackOrder,
              ok: false,
              models: [],
              suggestedTier: null,
              summary: 'Locked at 0 credits — top up via Razorpay to unlock.',
            }),
          ];
        }
        return [
          (async () => {
            const { working, failed } = await this.verifyProviderModels(workspaceId, provider, { maxCandidates: 10 });
            const workingIds = working.map((w) => w.model);
            if (workingIds.length) {
              for (const m of workingIds) this.markModelWorking(id, m);
              const cacheKey = `${workspaceId}:${id}:${provider.apiKey!.slice(-6)}`;
              this.verifiedCatalog.set(cacheKey, { at: Date.now(), models: workingIds, failedCount: failed.length });
            }
            const probed: ProviderKeyDiagnosis['models'] = [
              ...working.map((w) => ({ model: w.model, ok: true })),
              ...failed.map((f) => ({ model: f.model, ok: false, reason: this.safeError(f.reason, provider.apiKey), kind: f.kind })),
            ];
            return {
              provider: id,
              name: provider.name,
              keySource: provider.keySource,
              inFallbackOrder,
              ok: workingIds.length > 0,
              models: probed,
              suggestedTier: null,
              summary: workingIds.length
                ? `Found ${workingIds.length} working model${workingIds.length === 1 ? '' : 's'} on ${provider.name}: ${workingIds.join(', ')}.`
                : probed[0]?.reason ?? `No working models found on ${provider.name}.`,
            };
          })(),
        ];
      }),
    );

    const passed = providers.filter((p) => p.ok).length;
    const ok = providers.length > 0 && passed === providers.length;
    const summary = providers.length === 0
      ? 'No AI provider keys are configured.'
      : `Scanned ${providers.length} provider${providers.length === 1 ? '' : 's'}; ${passed} returned working model(s).`;
    return { ok, providers, summary };
  }

  private resolvePlaygroundTarget(
    workspaceId: string,
    input: { providerId?: string | null; providerType?: 'openai' | 'google'; baseUrl?: string | null; apiKey?: string | null; model?: string | null },
  ): { provider: ResolvedProvider; isAdhoc: boolean } {
    const adhocKey = input.apiKey?.trim() || '';
    const pid = input.providerId?.trim() || '';
    const requestedModel = input.model?.trim() || '';

    const { creditsExhausted } = this.usage.creditState(workspaceId);
    if (adhocKey) {
      const builtin = pid ? this.config.aiProviders.providers.find((p) => p.id === pid) : undefined;
      const rawUrl = input.baseUrl?.trim() || builtin?.baseUrl || '';
      const isGoogle = input.providerType === 'google' || (pid === 'google' && !input.baseUrl?.trim()) || rawUrl.includes('generativelanguage.googleapis.com');
      if (creditsExhausted && !isGoogle) {
        throw new BudgetError('Credits reached 0. External non-Gemini API keys are locked — top up via Razorpay to unlock or test a Gemini key.', 'credits');
      }
      const finalUrl = isGoogle
        ? (rawUrl ? validateUrlShape(rawUrl, { allowHttp: this.config.allowPrivateNetwork, allowPrivate: this.config.allowPrivateNetwork }).toString().replace(/\/+$/, '') : DEFAULT_ENDPOINTS.gemini)
        : (() => {
            if (!rawUrl) throw badRequest('Base URL is required when testing an external OpenAI-compatible key.');
            return validateUrlShape(rawUrl, { allowHttp: this.config.allowPrivateNetwork, allowPrivate: this.config.allowPrivateNetwork }).toString().replace(/\/+$/, '');
          })();
      const dm = requestedModel || builtin?.model || (isGoogle ? this.config.gemini.models.balanced : 'gpt-4o-mini');
      const provider: ResolvedProvider = {
        id: isGoogle ? 'google' : (builtin?.id || pid || 'playground'),
        name: builtin?.name || (isGoogle ? 'Google Gemini (External)' : 'External API Key'),
        apiKey: adhocKey,
        baseUrl: finalUrl,
        model: dm,
        models: builtin?.models ?? { smart: dm, balanced: dm, economy: dm },
        dashboardUrl: finalUrl,
        isExternal: true,
        keySource: 'workspace',
      };
      return { provider, isAdhoc: true };
    }

    if (pid) {
      const saved = this.resolvedProviders(workspaceId).find((p) => p.id === pid);
      if (!saved?.apiKey) throw badRequest('Selected provider has no API key configured.');
      if (creditsExhausted && !(saved.id === 'google' && saved.keySource === 'workspace')) {
        throw new BudgetError(
          saved.id === 'google'
            ? 'Credits reached 0, so the shared server Gemini key is locked. Add your own Gemini key or top up via Razorpay.'
            : `Credits reached 0, so "${saved.name}" is locked. Top up via Razorpay to unlock it, or use your workspace Gemini key.`,
          'credits',
        );
      }
      const dm = requestedModel || saved.model;
      return {
        provider: {
          ...saved,
          model: dm,
        },
        isAdhoc: false,
      };
    }

    throw badRequest('Select a saved provider or provide an external API key to test.');
  }

  /** Probes candidate models against either a saved workspace provider or an ad-hoc external API key + URL. */
  async playgroundProbe(
    workspaceId: string,
    input: { providerId?: string | null; providerType?: 'openai' | 'google'; baseUrl?: string | null; apiKey?: string | null; model?: string | null },
  ) {
    const { provider, isAdhoc } = this.resolvePlaygroundTarget(workspaceId, input);
    const extraModels = input.model?.trim() ? [input.model.trim()] : [];
    const { working, failed, allDiscoveredCount } = await this.verifyProviderModels(workspaceId, provider, {
      maxCandidates: 12,
      extraModels,
    });
    const safeWorking = working.map((w) => ({ model: w.model, latencyMs: w.latencyMs }));
    const safeFailed = failed.map((f) => ({
      model: f.model,
      reason: this.safeError(f.reason, provider.apiKey),
      kind: f.kind,
    }));

    if (!isAdhoc && safeWorking.length) {
      const workingIds = safeWorking.map((w) => w.model);
      for (const m of workingIds) this.markModelWorking(provider.id, m);
      const cacheKey = `${workspaceId}:${provider.id}:${provider.apiKey!.slice(-6)}`;
      this.verifiedCatalog.set(cacheKey, { at: Date.now(), models: workingIds, failedCount: safeFailed.length });
    }

    return {
      ok: safeWorking.length > 0,
      provider: provider.id,
      name: provider.name,
      totalTested: safeWorking.length + safeFailed.length,
      allDiscoveredCount,
      workingModels: safeWorking,
      failedModels: safeFailed,
    };
  }

  /** Executes a live test prompt against a saved provider or an ad-hoc external API key + URL. */
  async playgroundRun(
    workspaceId: string,
    input: {
      providerId?: string | null;
      providerType?: 'openai' | 'google';
      baseUrl?: string | null;
      apiKey?: string | null;
      model?: string | null;
      system?: string | null;
      prompt: string;
      temperature?: number;
      maxOutputTokens?: number;
      json?: boolean;
      testTools?: boolean;
    },
  ) {
    const prompt = input.prompt?.trim();
    if (!prompt) throw badRequest('Prompt cannot be empty.');
    const { provider, isAdhoc } = this.resolvePlaygroundTarget(workspaceId, input);
    const chosenModel = input.model?.trim() || (provider.id === 'google' ? this.config.gemini.models.balanced : provider.models.balanced || provider.model);

    const req: LlmRequest = {
      system: input.system?.trim() || 'You are testing an API key in AgentHive Playground. Answer clearly and concisely.',
      messages: [{ role: 'user', text: prompt }],
      tier: 'balanced',
      model: chosenModel,
      temperature: input.temperature ?? 0.3,
      maxOutputTokens: input.maxOutputTokens ?? 512,
      ...(input.json ? { json: {} } : {}),
      ...(input.testTools
        ? {
            tools: [
              {
                name: 'ping_tool',
                description: 'Echoes a short test status back to verify tool calling support.',
                parameters: {
                  type: 'object',
                  properties: { message: { type: 'string', description: 'Short status message' } },
                  required: ['message'],
                },
              },
            ],
          }
        : {}),
    };

    const t0 = Date.now();
    try {
      const client: LlmProvider =
        provider.id === 'google'
          ? isAdhoc && !this.injectedFactory
            ? new GeminiProvider(
                provider.apiKey!,
                this.config.gemini.models,
                this.config.gemini.embeddingModel,
                provider.baseUrl !== DEFAULT_ENDPOINTS.gemini ? provider.baseUrl : undefined,
                this.config.gemini.fallbackModels,
              )
            : this.geminiProvider(provider.apiKey!)
          : new OpenAiCompatibleProvider(provider as AiProviderConfig, this.fetcher);

      const res = await client.generate(req);
      const latencyMs = Date.now() - t0;

      if (!isAdhoc) {
        this.markModelWorking(provider.id, chosenModel);
        if (res.rateLimit) this.liveRateLimits.set(provider.id, res.rateLimit);
        this.usage.record({
          workspaceId,
          purpose: 'playground',
          model: res.model || chosenModel,
          provider: res.provider ?? provider.id,
          costUsd: res.costUsd,
          tokensIn: res.usage.tokensIn,
          tokensOut: res.usage.tokensOut,
        });
      }

      return {
        ok: true,
        provider: provider.id,
        name: provider.name,
        model: res.model || chosenModel,
        text: res.text,
        toolCalls: res.toolCalls,
        usage: res.usage,
        finishReason: res.finishReason,
        latencyMs,
      };
    } catch (err) {
      const latencyMs = Date.now() - t0;
      const kind = err instanceof LlmError ? err.kind : 'unavailable';
      const status = err instanceof LlmError ? err.status : undefined;
      return {
        ok: false,
        provider: provider.id,
        name: provider.name,
        model: chosenModel,
        latencyMs,
        kind,
        status,
        error: this.safeError(err, provider.apiKey),
      };
    }
  }

  /** Metered call: enforces kill switch + budgets before, records usage after. */
  async generate(meta: LlmMeta, req: LlmRequest): Promise<LlmResponse & { costUsd: number }> {
    this.usage.assertCanSpend(meta.workspaceId, meta.agentId, { provider: meta.preferredProvider });
    const chain = this.providerChain(meta.workspaceId, req.tier, meta.preferredProvider, meta.preferredModel);
    if (!chain.length) this.providerFor(meta.workspaceId);
    let res: LlmResponse | undefined;
    let routedVia: string | undefined;
    let lastError: unknown;
    for (const item of chain) {
      if (item.id === 'google') {
        try {
          const providerReq = item.modelOverride ? { ...req, model: item.modelOverride } : req;
          res = await item.provider.generate(providerReq);
          routedVia = item.id;
          this.markModelWorking('google', item.modelOverride || res.model);
          break;
        } catch (error) {
          if (error instanceof AppError) throw error;
          const llmErr =
            error instanceof LlmError
              ? error
              : new LlmError(`AI provider ${item.config.name} error: ${this.safeError(error, item.config.apiKey)}`, 'unavailable');
          lastError = llmErr;
          if (llmErr.kind === 'blocked' || llmErr.kind === 'not_configured') throw llmErr;
          if (llmErr.kind === 'auth') this.providers.clear();
        }
        continue;
      }

      const candidates = this.candidateModelsFor(item.id, item.config, item.config.model, 3);
      for (const model of candidates) {
        try {
          res = await item.provider.generate({ ...req, model });
          routedVia = item.id;
          this.markModelWorking(item.id, model);
          if (res.model && res.model !== model) this.markModelWorking(item.id, res.model);
          break;
        } catch (error) {
          if (error instanceof AppError) throw error;
          const llmErr =
            error instanceof LlmError
              ? error
              : new LlmError(`AI provider ${item.config.name} error: ${this.safeError(error, item.config.apiKey)}`, 'unavailable');
          lastError = llmErr;
          if (llmErr.kind === 'blocked' || llmErr.kind === 'not_configured') throw llmErr;
          if (llmErr.kind === 'bad_request' || llmErr.kind === 'empty') {
            this.coolModel(item.id, model);
            continue; // try another working model on this same API key
          }
          break; // auth / rate_limit / unavailable: move straight to the next provider
        }
      }
      if (res && routedVia) break;
    }
    if (!res || !routedVia) throw lastError ?? new LlmError('No configured AI provider could answer.', 'unavailable');
    if (res.rateLimit) this.liveRateLimits.set(routedVia, res.rateLimit);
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
    const { creditsExhausted } = this.usage.creditState(workspaceId);
    const google = this.resolvedProviders(workspaceId).find((p) => p.id === 'google');
    if (!google?.apiKey) return null;
    if (creditsExhausted && google.keySource !== 'workspace') return null;
    if (this.injectedFactory) return this.factory(google.apiKey);
    return this.geminiProvider(google.apiKey);
  }
}
