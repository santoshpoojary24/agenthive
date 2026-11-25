import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, FlaskConical, KeyRound, Play, Plus, Search, Trash2, XCircle, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, ErrorState, Field, Input, Loading, Notice, Radio, Select, Textarea } from '../../ui/kit';
import { AiModelPicker, useAiModelCatalog } from '../../ui/AiModelPicker';
import { useConfirm } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';

const TIERS: { value: 'smart' | 'balanced' | 'economy'; title: string; hint: string }[] = [
  { value: 'smart', title: 'Smartest', hint: 'Uses the Smart model configured for the selected provider. Google may require a paid plan.' },
  { value: 'balanced', title: 'Balanced', hint: 'Uses the Balanced model, or the provider default when no tier-specific model is configured.' },
  { value: 'economy', title: 'Fastest and cheapest', hint: 'Uses the Economy model configured for the selected provider when available.' },
];

interface AiProviderStatus {
  id: string;
  name: string;
  model: string;
  configured: boolean;
  isExternal?: boolean;
  preferred: boolean;
  dashboardUrl: string;
  quota: {
    kind: string;
    message: string;
    unit?: 'tokens' | 'USD';
    limit?: number | null;
    remaining?: number | null;
  };
  usage: { tokensIn: number; tokensOut: number; costUsd: number; unpricedCalls: number };
}

interface ExternalAiKeyRow {
  id: string;
  providerId: string;
  name: string;
  baseUrl: string;
  defaultModel: string | null;
  enabled: boolean;
  maskedKey: string;
  isCustom: boolean;
  createdAt: string;
}

interface PlaygroundProbeResult {
  ok: boolean;
  provider: string;
  name: string;
  totalTested: number;
  allDiscoveredCount: number;
  workingModels: { model: string; latencyMs: number }[];
  failedModels: { model: string; reason: string; kind: string }[];
}

interface PlaygroundRunResult {
  ok: boolean;
  provider: string;
  name: string;
  model: string;
  text?: string;
  toolCalls?: { name: string; args: Record<string, unknown> }[];
  usage?: { tokensIn: number; tokensOut: number };
  finishReason?: string;
  latencyMs: number;
  kind?: string;
  status?: number;
  error?: string;
}

const PROVIDER_PRESETS: { id: string; label: string; providerId?: string; baseUrl: string; defaultModel: string; providerType: 'openai' | 'google' }[] = [
  { id: 'custom', label: 'Custom OpenAI-Compatible Endpoint', baseUrl: 'https://', defaultModel: '', providerType: 'openai' },
  { id: 'nvidia', label: 'NVIDIA NIM', providerId: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1', defaultModel: 'meta/llama-3.3-70b-instruct', providerType: 'openai' },
  { id: 'google', label: 'Google Gemini', providerId: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-2.5-flash', providerType: 'google' },
  { id: 'openrouter', label: 'OpenRouter', providerId: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'openrouter/auto', providerType: 'openai' },
  { id: 'openai', label: 'OpenAI', providerId: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', providerType: 'openai' },
  { id: 'groq', label: 'Groq', providerId: 'groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile', providerType: 'openai' },
  { id: 'together', label: 'Together AI', providerId: 'together', baseUrl: 'https://api.together.xyz/v1', defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', providerType: 'openai' },
  { id: 'mistral', label: 'Mistral AI', providerId: 'mistral', baseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest', providerType: 'openai' },
  { id: 'deepseek', label: 'DeepSeek', providerId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', providerType: 'openai' },
  { id: 'cohere', label: 'Cohere', providerId: 'cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', defaultModel: 'command-a-03-2025', providerType: 'openai' },
  { id: 'requesty', label: 'Requesty', providerId: 'requesty', baseUrl: 'https://router.requesty.ai/v1', defaultModel: '', providerType: 'openai' },
  { id: 'agnes', label: 'Agnes AI', providerId: 'agnes', baseUrl: 'https://api.agnes-ai.com/v1', defaultModel: '', providerType: 'openai' },
  { id: 'blaze', label: 'BlazeAPI', providerId: 'blaze', baseUrl: 'https://api.blazeapi.dev/v1', defaultModel: '', providerType: 'openai' },
  { id: 'xkiro', label: 'xKiro', providerId: 'xkiro', baseUrl: 'https://api.xkiro.ai/v1', defaultModel: '', providerType: 'openai' },
];

interface AiProviderStatusResponse {
  month: string;
  preferredProvider: string | null;
  order: string[];
  providers: AiProviderStatus[];
}

interface AiProviderTest {
  provider: string;
  name: string;
  keySource: 'workspace' | 'server';
  inFallbackOrder: boolean;
  ok: boolean;
  models: { model: string; ok: boolean; reason?: string; kind?: string }[];
  suggestedTier: 'smart' | 'balanced' | 'economy' | null;
  summary: string;
}

interface AiKeyTestResult {
  ok: boolean;
  providers: AiProviderTest[];
  summary: string;
}

const formatTokens = (value: number) => new Intl.NumberFormat().format(value);
const formatUsd = (value: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(value);

function quotaSummary(provider: AiProviderStatus): string {
  const { limit, remaining, unit } = provider.quota;
  const formatted = (value: number) => unit === 'USD' ? formatUsd(value) : `${formatTokens(value)} tokens`;
  if (remaining !== null && remaining !== undefined) {
    return `${formatted(remaining)} remaining${limit !== null && limit !== undefined ? ` of ${formatted(limit)}` : ''}`;
  }
  if (limit !== null && limit !== undefined) {
    return `${provider.id === 'xkiro' ? 'Daily quota' : 'Limit'}: ${formatted(limit)}`;
  }
  return provider.quota.message;
}

export function AiTab() {
  const { ws, api, can, refresh } = useWs();
  const confirm = useConfirm();
  const admin = can('admin');
  const [key, setKey] = useState('');
  const [tier, setTier] = useState(ws.aiTier);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(ws.aiProvider);
  const [selectedModel, setSelectedModel] = useState<string | null>(ws.aiModel);
  const providerStatus = useWQuery<AiProviderStatusResponse>('/ai/providers', { enabled: admin });
  const externalKeysQuery = useWQuery<{ keys: ExternalAiKeyRow[] }>('/ai/keys', { enabled: admin });
  const modelCatalog = useAiModelCatalog(admin);
  useEffect(() => {
    setSelectedProvider(ws.aiProvider);
    setSelectedModel(ws.aiModel);
  }, [ws.aiProvider, ws.aiModel]);

  // External key form state
  const [extPreset, setExtPreset] = useState('nvidia');
  const [extName, setExtName] = useState('NVIDIA NIM');
  const [extProviderId, setExtProviderId] = useState('nvidia');
  const [extBaseUrl, setExtBaseUrl] = useState('https://integrate.api.nvidia.com/v1');
  const [extApiKey, setExtApiKey] = useState('');
  const [extDefaultModel, setExtDefaultModel] = useState('meta/llama-3.3-70b-instruct');

  const applyExtPreset = (presetId: string) => {
    setExtPreset(presetId);
    const p = PROVIDER_PRESETS.find((x) => x.id === presetId);
    if (!p) return;
    setExtProviderId(p.providerId ?? '');
    setExtName(p.id === 'custom' ? '' : p.label);
    setExtBaseUrl(p.baseUrl);
    setExtDefaultModel(p.defaultModel);
  };

  // Playground state
  const [pgMode, setPgMode] = useState<'saved' | 'external'>('saved');
  const [pgSavedProvider, setPgSavedProvider] = useState('');
  const [pgProviderType, setPgProviderType] = useState<'openai' | 'google'>('openai');
  const [pgBaseUrl, setPgBaseUrl] = useState('https://api.openai.com/v1');
  const [pgApiKey, setPgApiKey] = useState('');
  const [pgModel, setPgModel] = useState('');
  const [pgSystem, setPgSystem] = useState('');
  const [pgPrompt, setPgPrompt] = useState('Say hello in one short sentence and confirm which model you are.');
  const [pgTemperature, setPgTemperature] = useState('0.3');
  const [pgJson, setPgJson] = useState(false);
  const [pgTestTools, setPgTestTools] = useState(false);
  const [pgProbeResult, setPgProbeResult] = useState<PlaygroundProbeResult | null>(null);
  const [pgRunResult, setPgRunResult] = useState<PlaygroundRunResult | null>(null);

  const saveExternalKey = useAction(
    (payload: { providerId?: string; name: string; baseUrl: string; apiKey: string; defaultModel?: string | null }) =>
      api.post<{ key: ExternalAiKeyRow }>('/ai/keys', payload),
    {
      success: 'External API key encrypted and saved.',
      invalidate: ['/ai/keys', '/ai/providers', '/ai/models'],
      onSuccess: () => {
        setExtApiKey('');
        refresh();
      },
    },
  );
  const removeExternalKey = useAction((keyId: string) => api.del(`/ai/keys/${keyId}`), {
    success: 'External key removed.',
    invalidate: ['/ai/keys', '/ai/providers', '/ai/models'],
    onSuccess: () => refresh(),
  });
  const pgProbe = useAction(
    (payload: Record<string, unknown>) => api.post<{ result: PlaygroundProbeResult }>('/ai/playground/probe', payload),
    {
      invalidate: ['/ai/models'],
      onSuccess: (r) => {
        setPgProbeResult(r.result);
        if (!pgModel && r.result.workingModels[0]?.model) {
          setPgModel(r.result.workingModels[0].model);
        }
      },
    },
  );
  const pgRun = useAction(
    (payload: Record<string, unknown>) => api.post<{ result: PlaygroundRunResult }>('/ai/playground/run', payload),
    {
      onSuccess: (r) => setPgRunResult(r.result),
    },
  );

  const loadIntoPlayground = (opts: { providerId?: string; baseUrl?: string; apiKey?: string; model?: string; providerType?: 'openai' | 'google'; autoProbe?: boolean }) => {
    if (opts.apiKey) {
      setPgMode('external');
      setPgProviderType(opts.providerType ?? (opts.providerId === 'google' ? 'google' : 'openai'));
      setPgBaseUrl(opts.baseUrl ?? 'https://');
      setPgApiKey(opts.apiKey);
      setPgModel(opts.model ?? '');
      setPgProbeResult(null);
      setPgRunResult(null);
      if (opts.autoProbe) {
        pgProbe.mutate({
          providerId: opts.providerId || undefined,
          providerType: opts.providerType ?? 'openai',
          baseUrl: opts.baseUrl,
          apiKey: opts.apiKey,
          model: opts.model || undefined,
        });
      }
    } else if (opts.providerId) {
      setPgMode('saved');
      setPgSavedProvider(opts.providerId);
      setPgModel(opts.model ?? '');
      setPgProbeResult(null);
      setPgRunResult(null);
      if (opts.autoProbe) {
        pgProbe.mutate({ providerId: opts.providerId, model: opts.model || undefined });
      }
    }
  };

  const saveKey = useAction((k: string | null) => api.put('/ai-key', { key: k }), {
    success: (_r, k) => (k ? 'Key checked and saved. Your team can now reply.' : 'Your key was removed.'),
    onSuccess: () => {
      setKey('');
      refresh();
    },
  });
  const saveTier = useAction(
    (nextTier: 'smart' | 'balanced' | 'economy') => api.patch('/', { aiTier: nextTier }),
    {
      success: 'Saved.',
      invalidate: ['/ai/providers', '/ai/models'],
      onSuccess: (_result, nextTier) => {
        setTier(nextTier);
        refresh();
      },
    },
  );
  const saveProvider = useAction(
    ({ provider, model }: { provider: string | null; model: string | null }) =>
      api.put('/ai/provider', { provider, model: provider ? model?.trim() || null : null }),
    {
      success: 'Provider & model preference saved.',
      invalidate: ['/ai/providers', '/ai/models'],
      onSuccess: (_r, vars) => {
        setSelectedProvider(vars.provider);
        setSelectedModel(vars.provider ? vars.model?.trim() || null : null);
        refresh();
      },
    },
  );
  const [test, setTest] = useState<AiKeyTestResult | null>(null);
  const runTest = useAction(() => api.post<{ result: AiKeyTestResult }>('/ai/test'), {
    invalidate: ['/ai/models', '/ai/providers'],
    onSuccess: (r) => setTest(r.result),
  });
  const discoverModels = useAction(() => api.post<{ result: AiKeyTestResult }>('/ai/discover'), {
    invalidate: ['/ai/models', '/ai/providers'],
    onSuccess: (r) => setTest(r.result),
  });

  const source = ws.aiKeySource;
  const providerRows = providerStatus.data?.providers ?? [];
  const orderedIds = providerStatus.data?.preferredProvider
    ? [providerStatus.data.preferredProvider, ...providerStatus.data.order.filter((id) => id !== providerStatus.data!.preferredProvider)]
    : providerStatus.data?.order ?? [];
  const configuredOrder = orderedIds.filter((id) => providerRows.some((provider) => provider.id === id && provider.configured));
  const primaryId = configuredOrder[0];
  const fallbackRanks = new Map(configuredOrder.slice(1).map((id, index) => [id, index + 1]));
  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      {source === 'none' ? (
        <Notice tone="signal" title="Your AI team cannot reply yet">
          Add a Gemini key below, or configure one or more AI provider keys in Render.
        </Notice>
      ) : (
        <Notice tone="ok" title="Your AI team is ready to work">
          {source === 'workspace' ? 'Your workspace Gemini key is active and takes priority over the server Gemini key.' : 'Using one or more AI provider keys configured by the server administrator.'}
        </Notice>
      )}
      <Card
        title="AI providers, quota and usage"
        hint="Provider keys stay on the server. AgentHive tries the preferred provider first, then falls back in the configured order when it is unavailable or rate-limited."
      >
        {!admin ? (
          <p className="text-sm text-muted">Provider configuration and quota details are visible to workspace admins.</p>
        ) : providerStatus.isLoading ? (
          <Loading />
        ) : providerStatus.isError ? (
          <ErrorState error={providerStatus.error} retry={() => providerStatus.refetch()} />
        ) : (
          <div className="space-y-4">
            <Notice tone="signal" title="Paid models can incur provider charges">
              AgentHive tracks tokens used by this workspace. Remaining quota is shown only when the provider exposes a readable quota API; check each provider dashboard for account-wide billing and usage.
            </Notice>
            {admin && (
              <div className="space-y-3">
                <AiModelPicker
                  provider={selectedProvider ?? ''}
                  model={selectedModel ?? ''}
                  autoLabel="Automatic (server order)"
                  providerLabel="Preferred provider"
                  modelLabel="Preferred model"
                  providerHint="If unavailable or rate-limited, AgentHive falls back through the server order."
                  modelHint="Pick any model from the provider API, or leave on Provider default."
                  onChange={({ provider, model }) => {
                    setSelectedProvider(provider || null);
                    setSelectedModel(provider ? model || null : null);
                  }}
                />
                <Button
                  variant="primary"
                  loading={saveProvider.isPending}
                  disabled={selectedProvider === ws.aiProvider && (selectedModel ?? null) === (ws.aiModel ?? null)}
                  onClick={() => saveProvider.mutate({ provider: selectedProvider, model: selectedModel })}
                >
                  Save preference
                </Button>
              </div>
            )}
            <ul className="divide-y divide-line">
              {providerRows.map((provider) => (
                <li key={provider.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        <span>{provider.name}</span>
                        <span className={provider.configured ? 'rounded-full bg-ok/10 px-2 py-0.5 text-xs text-ok' : 'rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted'}>
                          {provider.configured ? provider.id === primaryId ? 'Primary' : `Fallback ${fallbackRanks.get(provider.id)}` : 'Key not configured'}
                        </span>
                        {provider.isExternal && <span className="rounded-full bg-brand-tint px-2 py-0.5 text-xs text-brand">External key</span>}
                        {provider.preferred && <span className="text-xs text-brand">Preferred</span>}
                      </div>
                      <p className="mt-1 text-xs text-muted">Model: <code>{provider.model}</code></p>
                    </div>
                    <a className="text-xs font-medium text-brand hover:underline" href={provider.dashboardUrl} target="_blank" rel="noreferrer">
                      Provider dashboard <ExternalLink size={12} className="inline -mt-0.5" />
                    </a>
                  </div>
                  <div className="mt-2 grid gap-1 text-xs text-muted sm:grid-cols-2">
                    <span>
                      This workspace this month: {formatTokens(provider.usage.tokensIn)} input · {formatTokens(provider.usage.tokensOut)} output tokens
                    </span>
                    <span>{quotaSummary(provider)}</span>
                    <span>{provider.usage.unpricedCalls ? `Known cost only: ${formatUsd(provider.usage.costUsd)}` : `Tracked cost: ${formatUsd(provider.usage.costUsd)}`}</span>
                  </div>
                  {provider.usage.unpricedCalls > 0 && (
                    <p className="mt-1 text-xs text-signal">
                      {provider.usage.unpricedCalls} call{provider.usage.unpricedCalls === 1 ? '' : 's'} did not include provider cost data; check the dashboard for the actual charge.
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (key.trim()) saveKey.mutate(key.trim());
        }}
      >
        <Card
          title="Gemini API key"
          hint="Optional workspace-specific Gemini key. Google checks the key before it is saved, then it is stored encrypted. Gemini text, voice, and embedding usage is billed to your Google account."
          footer={
            admin && (
              <>
                {ws.ownGeminiKey && (
                  <Button
                    variant="ghost"
                    className="mr-auto text-danger hover:text-danger"
                    icon={<Trash2 size={15} />}
                    onClick={async () => {
                      if (await confirm({ title: 'Remove your key?', body: 'Your workspace Gemini key will be removed. AgentHive will then use the selected server provider order, if one is configured.', confirm: 'Remove key', danger: true })) saveKey.mutate(null);
                    }}
                  >
                    Remove key
                  </Button>
                )}
                <Button type="submit" variant="primary" icon={<KeyRound size={15} />} loading={saveKey.isPending} disabled={!key.trim()}>
                  {ws.ownGeminiKey ? 'Replace key' : 'Check and save'}
                </Button>
              </>
            )
          }
        >
          <Field
            label="API key"
            hint={
              <>
                Get one at{' '}
                <a className="font-medium text-brand hover:underline" href="https://aistudio.google.com/app/apikey" target="_blank" rel="noreferrer">
                  Google AI Studio <ExternalLink size={12} className="inline -mt-0.5" />
                </a>
                . New AQ.… keys and older AIza… keys both work.{ws.ownGeminiKey ? ' A key is saved. Paste a new one to replace it.' : ''}
              </>
            }
          >
            <Input type="password" autoComplete="off" spellCheck={false} disabled={!admin} value={key} onChange={(e) => setKey(e.target.value)} placeholder={ws.ownGeminiKey ? '••••••••••••••••••••' : 'AQ.… or AIza…'} />
          </Field>
        </Card>
      </form>
      <Card
        title="Test all provider keys & find working models"
        hint="Tests each configured provider and scans candidate models on your API keys to find which models currently work. Working models are prioritized automatically in Assistant, Team AI Agents, and AI Engineer."
        footer={
          admin && (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" icon={<Zap size={15} />} loading={runTest.isPending} disabled={discoverModels.isPending} onClick={() => runTest.mutate(undefined as never)}>
                Test all keys
              </Button>
              <Button variant="primary" icon={<Zap size={15} />} loading={discoverModels.isPending} disabled={runTest.isPending} onClick={() => discoverModels.mutate(undefined as never)}>
                Find working models
              </Button>
            </div>
          )
        }
      >
        {test ? (
          <div className="space-y-3" data-testid="key-test-result">
            <Notice
              tone={test.ok ? 'ok' : 'signal'}
              title={test.providers.length === 0 ? 'No provider keys found' : test.ok ? 'All configured provider keys passed' : 'Some provider keys need attention'}
            >
              {test.summary}
            </Notice>
            <ul className="space-y-3">
              {test.providers.map((provider) => (
                <li key={`${provider.provider}:${provider.keySource}`} className="rounded-md border border-line bg-panel2 p-3">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span>{provider.name}</span>
                    <span className={provider.ok ? 'rounded-full bg-ok/10 px-2 py-0.5 text-xs text-ok' : 'rounded-full bg-danger/10 px-2 py-0.5 text-xs text-danger'}>
                      {provider.ok ? 'Passed' : 'Failed'}
                    </span>
                    <span className="text-xs text-muted">{provider.keySource === 'workspace' ? 'Workspace Gemini key' : 'Server key'}</span>
                    {!provider.inFallbackOrder && <span className="text-xs text-signal">Not in provider order</span>}
                  </div>
                  <p className="mt-1 text-sm text-muted">{provider.summary}</p>
                  <ul className="mt-2 space-y-1">
                    {provider.models.map((model) => (
                      <li key={model.model} className="flex items-start gap-2 text-xs">
                        {model.ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-ok" /> : <XCircle size={14} className="mt-0.5 shrink-0 text-danger" />}
                        <span className="flex-1">
                          <span className="font-mono">{model.model}</span>
                          {!model.ok && model.reason && <span className="block text-muted">{model.reason}</span>}
                        </span>
                        {model.ok && admin && (
                          <button
                            type="button"
                            onClick={() => saveProvider.mutate({ provider: provider.provider, model: model.model })}
                            className="shrink-0 rounded border border-line px-1.5 py-0.5 text-[11px] font-medium text-brand hover:bg-brand-tint/40"
                          >
                            Use model
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {provider.suggestedTier && admin && (
                    <Button
                      className="mt-2"
                      variant="primary"
                      onClick={() => saveTier.mutate(provider.suggestedTier!)}
                    >
                      Switch to {provider.suggestedTier}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted">Not tested yet.</p>
        )}
      </Card>
      {admin && (
        <Card
          title="External & Custom API Keys"
          hint="Add any OpenAI-compatible API key or override a built-in provider key for this workspace (NVIDIA NIM, OpenAI, Groq, Together, Mistral, DeepSeek, OpenRouter, or custom HTTPS endpoint). Stored encrypted with AES-256-GCM."
        >
          <div className="space-y-4">
            <form
              className="grid gap-3 rounded-md border border-line bg-panel2 p-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!extName.trim() || !extBaseUrl.trim() || !extApiKey.trim()) return;
                saveExternalKey.mutate({
                  providerId: extProviderId.trim() || undefined,
                  name: extName.trim(),
                  baseUrl: extBaseUrl.trim(),
                  apiKey: extApiKey.trim(),
                  defaultModel: extDefaultModel.trim() || null,
                });
              }}
            >
              <Field label="Provider preset">
                <Select value={extPreset} onChange={(e) => applyExtPreset(e.target.value)}>
                  {PROVIDER_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Display name">
                <Input value={extName} onChange={(e) => setExtName(e.target.value)} placeholder="e.g. Groq Production" required />
              </Field>
              <Field label="Base URL (HTTPS)">
                <Input value={extBaseUrl} onChange={(e) => setExtBaseUrl(e.target.value)} placeholder="https://api.groq.com/openai/v1" required />
              </Field>
              <Field label="Default model" optional>
                <Input value={extDefaultModel} onChange={(e) => setExtDefaultModel(e.target.value)} placeholder="e.g. llama-3.3-70b-versatile" />
              </Field>
              <Field label="API key" className="sm:col-span-2">
                <Input type="password" autoComplete="off" spellCheck={false} value={extApiKey} onChange={(e) => setExtApiKey(e.target.value)} placeholder="Paste your API key…" required />
              </Field>
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button
                  type="button"
                  variant="secondary"
                  icon={<FlaskConical size={15} />}
                  disabled={!extApiKey.trim()}
                  onClick={() => {
                    const preset = PROVIDER_PRESETS.find((x) => x.id === extPreset);
                    loadIntoPlayground({
                      providerId: extProviderId.trim() || undefined,
                      providerType: preset?.providerType ?? 'openai',
                      baseUrl: extBaseUrl.trim(),
                      apiKey: extApiKey.trim(),
                      model: extDefaultModel.trim() || undefined,
                      autoProbe: true,
                    });
                  }}
                >
                  Test in Playground
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  icon={<Plus size={15} />}
                  loading={saveExternalKey.isPending}
                  disabled={!extName.trim() || !extBaseUrl.trim() || !extApiKey.trim()}
                >
                  Save Encrypted Key
                </Button>
              </div>
            </form>

            {externalKeysQuery.data?.keys?.length ? (
              <ul className="divide-y divide-line rounded-md border border-line">
                {externalKeysQuery.data.keys.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 font-medium">
                        <span>{item.name}</span>
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted">{item.maskedKey}</span>
                        <span className="rounded bg-brand-tint px-1.5 py-0.5 text-[11px] text-brand">
                          {item.isCustom ? `custom:${item.providerId}` : `override:${item.providerId}`}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-muted">
                        {item.baseUrl}
                        {item.defaultModel ? ` · Default: ${item.defaultModel}` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<FlaskConical size={13} />}
                        onClick={() => loadIntoPlayground({ providerId: item.providerId, model: item.defaultModel ?? undefined, autoProbe: true })}
                      >
                        Test
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => saveProvider.mutate({ provider: item.providerId, model: item.defaultModel || null })}
                      >
                        Use
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger hover:text-danger"
                        icon={<Trash2 size={13} />}
                        onClick={async () => {
                          if (await confirm({ title: 'Remove external key?', body: `Remove ${item.name} (${item.maskedKey}) from this workspace?`, confirm: 'Remove', danger: true })) {
                            removeExternalKey.mutate(item.id);
                          }
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted">No workspace external keys saved yet. Server-configured keys from Render still apply unless overridden.</p>
            )}
          </div>
        </Card>
      )}

      {admin && (
        <Card
          title="API Key & Model Playground"
          hint="Test any saved provider OR paste an external API key to scan which models actually work, inspect latency and errors, and run a live prompt (including JSON mode and tool calling) before saving."
        >
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={pgMode === 'saved' ? 'primary' : 'secondary'}
                onClick={() => setPgMode('saved')}
              >
                Saved provider
              </Button>
              <Button
                size="sm"
                variant={pgMode === 'external' ? 'primary' : 'secondary'}
                onClick={() => setPgMode('external')}
              >
                External key (test before saving)
              </Button>
            </div>

            {pgMode === 'saved' ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Provider">
                  <Select
                    value={pgSavedProvider}
                    onChange={(e) => {
                      setPgSavedProvider(e.target.value);
                      setPgModel('');
                      setPgProbeResult(null);
                    }}
                  >
                    <option value="">Select configured provider…</option>
                    {providerRows
                      .filter((p) => p.configured)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.isExternal ? ' (External)' : ''}
                        </option>
                      ))}
                  </Select>
                </Field>
                <Field label="Model ID" optional hint="Pick from scanned working models or type any model ID.">
                  <Input
                    value={pgModel}
                    onChange={(e) => setPgModel(e.target.value)}
                    placeholder={
                      pgProbeResult?.workingModels[0]?.model ||
                      modelCatalog.data?.providers.find((p) => p.id === pgSavedProvider)?.defaultModel ||
                      'Auto / first working model'
                    }
                  />
                </Field>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="API format">
                  <Select value={pgProviderType} onChange={(e) => setPgProviderType(e.target.value as 'openai' | 'google')}>
                    <option value="openai">OpenAI-compatible (/v1/chat/completions)</option>
                    <option value="google">Google Gemini (generativelanguage)</option>
                  </Select>
                </Field>
                <Field label={pgProviderType === 'google' ? 'Custom endpoint (optional)' : 'Base URL (HTTPS)'}>
                  <Input
                    value={pgBaseUrl}
                    onChange={(e) => setPgBaseUrl(e.target.value)}
                    placeholder={pgProviderType === 'google' ? 'https://generativelanguage.googleapis.com' : 'https://api.openai.com/v1'}
                  />
                </Field>
                <Field label="API key">
                  <Input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={pgApiKey}
                    onChange={(e) => setPgApiKey(e.target.value)}
                    placeholder="Paste key to test without saving yet…"
                  />
                </Field>
                <Field label="Model ID" optional hint="Leave blank to auto-scan available models.">
                  <Input value={pgModel} onChange={(e) => setPgModel(e.target.value)} placeholder="e.g. gpt-4o-mini or gemini-2.5-flash" />
                </Field>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                icon={<Search size={15} />}
                loading={pgProbe.isPending}
                disabled={pgMode === 'saved' ? !pgSavedProvider : !pgApiKey.trim()}
                onClick={() => {
                  const payload =
                    pgMode === 'saved'
                      ? { providerId: pgSavedProvider, model: pgModel.trim() || undefined }
                      : {
                          providerType: pgProviderType,
                          baseUrl: pgBaseUrl.trim() || undefined,
                          apiKey: pgApiKey.trim(),
                          model: pgModel.trim() || undefined,
                        };
                  pgProbe.mutate(payload);
                }}
              >
                Scan Working Models
              </Button>
              {pgMode === 'external' && pgApiKey.trim() && (
                <Button
                  variant="secondary"
                  icon={<Plus size={15} />}
                  loading={saveExternalKey.isPending}
                  onClick={() =>
                    saveExternalKey.mutate({
                      providerId: pgProviderType === 'google' ? 'google' : undefined,
                      name: pgProviderType === 'google' ? 'Google Gemini (Custom)' : (pgBaseUrl.replace(/^https?:\/\//, '').split('/')[0] || 'Custom API'),
                      baseUrl: pgProviderType === 'google' ? pgBaseUrl.trim() || 'https://generativelanguage.googleapis.com/v1beta' : pgBaseUrl.trim(),
                      apiKey: pgApiKey.trim(),
                      defaultModel: pgModel.trim() || pgProbeResult?.workingModels[0]?.model || null,
                    })
                  }
                >
                  Save key to workspace
                </Button>
              )}
            </div>

            {pgProbeResult && (
              <div className="space-y-2 rounded-md border border-line bg-panel2 p-3" data-testid="playground-probe-result">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium">
                    {pgProbeResult.workingModels.length} working / {pgProbeResult.totalTested} tested
                    {pgProbeResult.allDiscoveredCount > pgProbeResult.totalTested ? ` (out of ${pgProbeResult.allDiscoveredCount} listed)` : ''}
                  </span>
                  <span className={pgProbeResult.ok ? 'text-ok' : 'text-danger'}>
                    {pgProbeResult.ok ? 'Working models ready' : 'No working models responded'}
                  </span>
                </div>
                {pgProbeResult.workingModels.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {pgProbeResult.workingModels.map((m) => (
                      <button
                        key={m.model}
                        type="button"
                        onClick={() => setPgModel(m.model)}
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs transition ${
                          pgModel === m.model
                            ? 'border-brand bg-brand-tint text-brand'
                            : 'border-line bg-panel text-text hover:border-brand'
                        }`}
                      >
                        <CheckCircle2 size={12} className="text-ok" />
                        <span>{m.model}</span>
                        <span className="text-[10px] text-muted">{m.latencyMs}ms</span>
                      </button>
                    ))}
                  </div>
                )}
                {pgProbeResult.failedModels.length > 0 && (
                  <details className="text-xs text-muted">
                    <summary className="cursor-pointer select-none hover:text-text">
                      {pgProbeResult.failedModels.length} unavailable / filtered model{pgProbeResult.failedModels.length === 1 ? '' : 's'}
                    </summary>
                    <ul className="mt-1.5 space-y-1">
                      {pgProbeResult.failedModels.map((m) => (
                        <li key={m.model} className="flex items-start gap-1.5">
                          <XCircle size={12} className="mt-0.5 shrink-0 text-danger" />
                          <span>
                            <span className="font-mono">{m.model}</span>: {m.reason}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}

            <div className="space-y-3 border-t border-line pt-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="System instruction" optional>
                  <Input value={pgSystem} onChange={(e) => setPgSystem(e.target.value)} placeholder="Optional system prompt…" />
                </Field>
                <Field label="Temperature">
                  <Select value={pgTemperature} onChange={(e) => setPgTemperature(e.target.value)}>
                    <option value="0">0.0 (Deterministic)</option>
                    <option value="0.3">0.3 (Balanced)</option>
                    <option value="0.7">0.7 (Creative)</option>
                    <option value="1">1.0 (Exploratory)</option>
                  </Select>
                </Field>
              </div>
              <Field label="Test prompt">
                <Textarea rows={3} value={pgPrompt} onChange={(e) => setPgPrompt(e.target.value)} placeholder="Enter a prompt to test this key and model…" />
              </Field>
              <div className="flex flex-wrap items-center gap-4 text-xs text-muted">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={pgJson} onChange={(e) => setPgJson(e.target.checked)} />
                  <span>JSON response mode</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={pgTestTools} onChange={(e) => setPgTestTools(e.target.checked)} />
                  <span>Test tool calling (ping_tool)</span>
                </label>
                <Button
                  className="ml-auto"
                  variant="primary"
                  icon={<Play size={15} />}
                  loading={pgRun.isPending}
                  disabled={!pgPrompt.trim() || (pgMode === 'saved' ? !pgSavedProvider : !pgApiKey.trim())}
                  onClick={() => {
                    const base =
                      pgMode === 'saved'
                        ? { providerId: pgSavedProvider, model: pgModel.trim() || undefined }
                        : {
                            providerType: pgProviderType,
                            baseUrl: pgBaseUrl.trim() || undefined,
                            apiKey: pgApiKey.trim(),
                            model: pgModel.trim() || undefined,
                          };
                    pgRun.mutate({
                      ...base,
                      system: pgSystem.trim() || undefined,
                      prompt: pgPrompt.trim(),
                      temperature: Number(pgTemperature),
                      json: pgJson,
                      testTools: pgTestTools,
                    });
                  }}
                >
                  Run Test Prompt
                </Button>
              </div>
            </div>

            {pgRunResult && (
              <div
                data-testid="playground-run-result"
                className={`rounded-md border p-3 text-xs ${
                  pgRunResult.ok ? 'border-ok/40 bg-ok/5' : 'border-danger/40 bg-danger/5'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
                  <span>
                    {pgRunResult.ok ? '✅ Success' : '❌ Failed'} · {pgRunResult.name} (<code>{pgRunResult.model}</code>)
                  </span>
                  <span className="text-muted">
                    {pgRunResult.latencyMs} ms
                    {pgRunResult.usage ? ` · ${pgRunResult.usage.tokensIn} in / ${pgRunResult.usage.tokensOut} out` : ''}
                  </span>
                </div>
                {pgRunResult.ok ? (
                  <div className="mt-2 space-y-2">
                    {pgRunResult.text && (
                      <pre className="whitespace-pre-wrap rounded border border-line bg-panel p-2.5 font-sans text-sm text-text">
                        {pgRunResult.text}
                      </pre>
                    )}
                    {pgRunResult.toolCalls && pgRunResult.toolCalls.length > 0 && (
                      <div>
                        <p className="mb-1 font-medium text-muted">Tool calls emitted:</p>
                        <pre className="overflow-x-auto rounded border border-line bg-panel p-2 font-mono text-[11px]">
                          {JSON.stringify(pgRunResult.toolCalls, null, 2)}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-1.5 text-danger">
                    {pgRunResult.status ? `HTTP ${pgRunResult.status} · ` : ''}
                    {pgRunResult.error || 'Provider call failed.'}
                  </p>
                )}
              </div>
            )}
          </div>
        </Card>
      )}
      <Card
        title="Default thinking level"
        hint="Each employee can override this. Gemini uses its configured tier models; other providers use *_MODEL_SMART, *_MODEL_BALANCED or *_MODEL_ECONOMY from Render, falling back to that provider's *_MODEL when a tier override is unset."
        footer={
          admin && (
            <Button variant="primary" loading={saveTier.isPending} disabled={tier === ws.aiTier} onClick={() => saveTier.mutate(tier)}>
              Save
            </Button>
          )
        }
      >
        <div className="space-y-2" role="radiogroup" aria-label="Default thinking level">
          {TIERS.map((t) => (
            <Radio key={t.value} checked={tier === t.value} onChange={() => setTier(t.value)} title={t.title} hint={t.hint} disabled={!admin} />
          ))}
        </div>
      </Card>
    </div>
  );
}
