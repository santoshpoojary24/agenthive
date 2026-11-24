import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Trash2, XCircle, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, ErrorState, Field, Input, Loading, Notice, Radio } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';

const TIERS: { value: 'smart' | 'balanced' | 'economy'; title: string; hint: string }[] = [
  { value: 'smart', title: 'Smartest', hint: 'Uses the configured smart Gemini model. Google may require a paid plan; unavailable Gemini models fall back automatically.' },
  { value: 'balanced', title: 'Balanced', hint: 'Uses the configured balanced Gemini model. This is the default level for most conversations.' },
  { value: 'economy', title: 'Fastest and cheapest', hint: 'Uses the configured economy Gemini model for simpler, repetitive requests.' },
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
  const providerStatus = useWQuery<AiProviderStatusResponse>('/ai/providers', { enabled: admin });
  useEffect(() => setSelectedProvider(ws.aiProvider), [ws.aiProvider]);

  const saveKey = useAction((k: string | null) => api.put('/ai-key', { key: k }), {
    success: (_r, k) => (k ? 'Key checked and saved. Your team can now reply.' : 'Your key was removed.'),
    onSuccess: () => {
      setKey('');
      refresh();
    },
  });
  const saveTier = useAction(() => api.patch('/', { aiTier: tier }), { success: 'Saved.', onSuccess: () => refresh() });
  const saveProvider = useAction((provider: string | null) => api.put('/ai/provider', { provider }), {
    success: 'Provider preference saved.',
    invalidate: ['/ai/providers'],
    onSuccess: (_r, provider) => {
      setSelectedProvider(provider);
      refresh();
    },
  });
  const [test, setTest] = useState<null | { ok: boolean; summary: string; suggestedTier: 'smart' | 'balanced' | 'economy' | null; models: { model: string; ok: boolean; reason?: string }[] }>(null);
  const runTest = useAction(() => api.post<{ result: NonNullable<typeof test> }>('/ai/test'), { onSuccess: (r: any) => setTest(r.result) });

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
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <Field label="Preferred provider" hint="If unavailable, AgentHive continues through the server fallback order.">
                  <select
                    className="w-full rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-brand/50"
                    value={selectedProvider ?? ''}
                    onChange={(e) => setSelectedProvider(e.target.value || null)}
                  >
                    <option value="">Automatic (server order)</option>
                    {providerStatus.data!.providers.filter((provider) => provider.configured).map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.name}</option>
                    ))}
                  </select>
                </Field>
                <Button
                  variant="primary"
                  loading={saveProvider.isPending}
                  disabled={selectedProvider === ws.aiProvider}
                  onClick={() => saveProvider.mutate(selectedProvider)}
                >
                  Save provider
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
      {source !== 'none' && (
        <Card
          title="Test my Gemini key"
          hint="Tests the workspace Gemini key, or the server Gemini key if no workspace key is saved. It checks configured Gemini models only; other provider keys are not tested. Test requests may consume Google quota and are excluded from workspace usage totals."
          footer={
            admin && (
              <Button variant="secondary" icon={<Zap size={15} />} loading={runTest.isPending} onClick={() => runTest.mutate(undefined as never)}>
                Test Gemini key
              </Button>
            )
          }
        >
          {test ? (
            <div className="space-y-3" data-testid="key-test-result">
              <Notice tone={test.ok ? 'ok' : 'signal'} title={test.ok ? 'Your key works' : 'Your key cannot be used yet'}>
                {test.summary}
              </Notice>
              <ul className="space-y-1.5 text-sm">
                {test.models.map((m) => (
                  <li key={m.model} className="flex items-start gap-2">
                    {m.ok ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" /> : <XCircle size={16} className="mt-0.5 shrink-0 text-danger" />}
                    <span>
                      <span className="font-mono text-xs">{m.model}</span>
                      {!m.ok && m.reason && <span className="block text-xs text-muted">{m.reason}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              {test.suggestedTier && admin && (
                <Button
                  variant="primary"
                  onClick={() => {
                    setTier(test.suggestedTier!);
                    api.patch('/', { aiTier: test.suggestedTier }).then(() => refresh());
                  }}
                >
                  Switch to {test.suggestedTier}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted">Not tested yet.</p>
          )}
        </Card>
      )}
      <Card
        title="Default thinking level"
        hint="Each employee can override this on their own profile. This level selects among Gemini models; other providers use the model configured in Render."
        footer={
          admin && (
            <Button variant="primary" loading={saveTier.isPending} disabled={tier === ws.aiTier} onClick={() => saveTier.mutate()}>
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
