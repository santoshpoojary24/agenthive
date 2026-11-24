import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Trash2, XCircle, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, ErrorState, Field, Input, Loading, Notice, Radio } from '../../ui/kit';
import { AiModelPicker } from '../../ui/AiModelPicker';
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
  useEffect(() => {
    setSelectedProvider(ws.aiProvider);
    setSelectedModel(ws.aiModel);
  }, [ws.aiProvider, ws.aiModel]);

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
