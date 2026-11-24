import { useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, RefreshCw, Trash2, XCircle, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, Field, Input, Notice, Radio } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';

type AiTestResult = {
  ok: boolean;
  summary: string;
  suggestedTier: 'smart' | 'balanced' | 'economy' | null;
  models: { model: string; ok: boolean; reason?: string }[];
};
type FreeLlmModel = {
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
};
type FreeLlmInfo = {
  configured: boolean;
  routes?: Record<'smart' | 'balanced' | 'economy', string>;
  models?: FreeLlmModel[];
};

const TIERS: { value: 'smart' | 'balanced' | 'economy'; title: string; hint: string }[] = [
  { value: 'smart', title: 'Smartest', hint: 'Gemini 4 Argon: best judgement for tricky customers and longer tasks. Costs the most, and Google offers it on paid plans only. On a free key AgentHive uses the next model instead.' },
  { value: 'balanced', title: 'Balanced', hint: 'Gemini 3.8 Flash: a good default, careful enough for most conversations without running up costs. Works on free keys.' },
  { value: 'economy', title: 'Fastest and cheapest', hint: 'Gemini 3.5 Flash-Lite: quick answers for simple, repetitive questions like opening hours and prices.' },
];

export function AiTab() {
  const { ws, api, can, refresh } = useWs();
  const confirm = useConfirm();
  const admin = can('admin');
  const [key, setKey] = useState('');
  const [tier, setTier] = useState(ws.aiTier);

  const saveKey = useAction((k: string | null) => api.put('/ai-key', { key: k }), {
    success: (_r, k) => (k ? 'Key checked and saved. Your team can now reply.' : 'Your key was removed.'),
    onSuccess: () => {
      setKey('');
      refresh();
    },
  });
  const saveTier = useAction(() => api.patch('/', { aiTier: tier }), { success: 'Saved.', onSuccess: () => refresh() });
  const [test, setTest] = useState<AiTestResult | null>(null);
  const [routerTest, setRouterTest] = useState<AiTestResult | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const serverRouter = useWQuery<FreeLlmInfo>('/ai/freellmapi', { staleTime: 60_000 });
  const runTest = useAction(() => api.post<{ result: AiTestResult }>('/ai/test'), { onSuccess: (r) => setTest(r.result) });
  const runRouterTest = useAction(() => api.post<{ result: AiTestResult }>('/ai/freellmapi/test'), { onSuccess: (r) => setRouterTest(r.result) });

  const source = ws.aiKeySource;
  const usingFreeLlmApi = source === 'freellm';
  const freeLlmModels = (serverRouter.data?.models ?? []).filter((model) => `${model.name} ${model.id} ${model.provider} ${model.platforms.join(' ')}`.toLowerCase().includes(modelSearch.trim().toLowerCase()));
  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      {source === 'none' ? (
        <Notice tone="signal" title="Your AI team cannot reply yet">
          Add a Gemini API key below, or ask your server administrator to configure the server AI provider.
        </Notice>
      ) : (
        <Notice tone="ok" title="Your AI team is ready to work">
          {source === 'workspace'
            ? 'Using the Gemini key you added for this workspace.'
            : usingFreeLlmApi
              ? 'Using the server administrator’s FreeLLMAPI router for text AI.'
              : 'Using the AI provider configured by the server administrator.'}
        </Notice>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (key.trim()) saveKey.mutate(key.trim());
        }}
      >
        <Card
          title="Gemini API key"
          hint={
            usingFreeLlmApi
              ? 'Optional workspace-specific Gemini key. When saved, it overrides the server FreeLLMAPI router for text AI in this workspace. The key is checked with Google and stored encrypted.'
              : 'AI employees think with Google Gemini. The key is checked with Google before it is saved, then stored encrypted. Usage is billed to your Google account.'
          }
          footer={
            admin && (
              <>
                {ws.ownGeminiKey && (
                  <Button
                    variant="ghost"
                    className="mr-auto text-danger hover:text-danger"
                    icon={<Trash2 size={15} />}
                    onClick={async () => {
                      if (await confirm({ title: 'Remove your key?', body: source === 'workspace' ? 'Your employees stop working until a key is added again.' : 'The server key will be used instead.', confirm: 'Remove key', danger: true })) saveKey.mutate(null);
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
        title="FreeLLMAPI server router"
        hint="Inspect the server-managed router’s connected models, usable context windows, capabilities, and current readiness. Its API key stays on the server."
      >
        {serverRouter.isLoading ? (
          <p className="text-sm text-muted" role="status">Loading router details…</p>
        ) : serverRouter.isError ? (
          <Notice tone="signal" title="Could not load FreeLLMAPI details">
            {serverRouter.error instanceof Error ? serverRouter.error.message : 'Try refreshing the model catalog.'}
          </Notice>
        ) : !serverRouter.data?.configured ? (
          <Notice tone="info" title="FreeLLMAPI is not configured on this server">
            A server operator can configure <code>FREELLMAPI_BASE_URL</code> and <code>FREELLMAPI_API_KEY</code> in the deployment environment.
          </Notice>
        ) : (
          <>
            <Notice tone={usingFreeLlmApi ? 'ok' : 'info'} title={usingFreeLlmApi ? 'This workspace is using FreeLLMAPI for text AI' : 'FreeLLMAPI is available, but not active for this workspace'}>
              {usingFreeLlmApi
                ? 'Text requests use these server routes. A workspace Gemini key, if added, takes priority for that workspace.'
                : 'This workspace’s Gemini key takes priority. The server router remains available for workspaces without their own Gemini key.'}
            </Notice>
            <div className="grid gap-2 sm:grid-cols-3">
              {(['smart', 'balanced', 'economy'] as const).map((level) => (
                <div key={level} className="rounded-md border border-line bg-panel2 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted">{level} route</p>
                  <p className="mt-1 break-all font-mono text-sm">{serverRouter.data?.routes?.[level] ?? 'Not reported'}</p>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <Field label={`Connected models (${serverRouter.data.models?.length ?? 0})`}>
                <Input type="search" value={modelSearch} onChange={(e) => setModelSearch(e.target.value)} placeholder="Search model, provider, or platform" />
              </Field>
              <div className="flex gap-2">
                <Button variant="secondary" icon={<RefreshCw size={15} />} loading={serverRouter.isFetching} onClick={() => void serverRouter.refetch()}>
                  Refresh models
                </Button>
                <Button variant="primary" icon={<Zap size={15} />} loading={runRouterTest.isPending} disabled={!admin} onClick={() => { setRouterTest(null); runRouterTest.mutate(undefined as never); }}>
                  Test FreeLLMAPI
                </Button>
              </div>
            </div>
            {freeLlmModels.length ? (
              <div className="space-y-2" aria-label="Connected FreeLLMAPI models">
                {freeLlmModels.map((model) => (
                  <details key={model.id} className="rounded-md border border-line bg-panel2">
                    <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                      <span className="min-w-0">
                        <span className="block font-medium">{model.name}</span>
                        <span className="block break-all font-mono text-xs text-muted">{model.id}</span>
                      </span>
                      <span className={`rounded-full px-2 py-1 text-xs ${model.executionStatus === 'ready' ? 'bg-ok/10 text-ok' : model.executionStatus === 'exhausted' ? 'bg-danger/10 text-danger' : 'bg-signal/10 text-signal'}`}>
                        {model.executionStatus === 'ready' ? 'Ready' : model.executionStatus === 'exhausted' ? 'Temporarily exhausted' : model.executionStatus === 'needsKey' ? 'Needs provider key' : model.available ? 'Connected' : 'Unavailable'}
                      </span>
                    </summary>
                    <dl className="grid gap-x-4 gap-y-2 border-t border-line px-3 py-3 text-sm sm:grid-cols-2">
                      <div><dt className="text-xs text-muted">Provider</dt><dd>{model.provider}</dd></div>
                      <div><dt className="text-xs text-muted">Serving platforms</dt><dd>{model.platforms.length ? model.platforms.join(', ') : 'Not reported'}</dd></div>
                      <div><dt className="text-xs text-muted">Usable context window</dt><dd>{model.contextWindow ? `${model.contextWindow.toLocaleString()} tokens` : 'Not reported'}</dd></div>
                      <div><dt className="text-xs text-muted">Capabilities</dt><dd>{[model.supportsTools && 'Tool calling', model.supportsVision && 'Vision'].filter(Boolean).join(', ') || 'Not reported'}</dd></div>
                      <div className="sm:col-span-2"><dt className="text-xs text-muted">Supported parameters</dt><dd className="break-words">{model.supportedParameters.length ? model.supportedParameters.join(', ') : 'Not reported'}</dd></div>
                    </dl>
                  </details>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted">{serverRouter.data.models?.length ? 'No connected models match this search.' : 'No connected models were reported by the router.'}</p>
            )}
            <p className="text-xs text-muted">
              The router’s model catalog reports usable context windows and readiness, but does not publish per-model request, daily, or monthly quota caps. Upstream provider limits and cooldowns can change; check the FreeLLMAPI dashboard for quota details.
            </p>
            {routerTest && (
              <div className="space-y-3" data-testid="freellmapi-test-result">
                <Notice tone={routerTest.ok ? 'ok' : 'signal'} title={routerTest.ok ? 'FreeLLMAPI test passed' : 'FreeLLMAPI test failed'}>
                  {routerTest.summary}
                </Notice>
                <ul className="space-y-1.5 text-sm">
                  {routerTest.models.map((model) => (
                    <li key={model.model} className="flex items-start gap-2">
                      {model.ok ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-ok" /> : <XCircle size={16} className="mt-0.5 shrink-0 text-danger" />}
                      <span><span className="font-mono text-xs">{model.model}</span>{!model.ok && model.reason && <span className="block text-xs text-muted">{model.reason}</span>}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </Card>
      {source !== 'none' && !usingFreeLlmApi && (
        <Card
          title="Test my key"
          hint={
            'Asks each Gemini model one tiny question and shows which ones your key can use. Free keys often have no allowance for the biggest model, and AgentHive then uses the next one automatically.'
          }
          footer={
            admin && (
              <Button variant="secondary" icon={<Zap size={15} />} loading={runTest.isPending} onClick={() => runTest.mutate(undefined as never)}>
                Test my key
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
        hint={usingFreeLlmApi ? 'FreeLLMAPI routes each level through its configured model pool. Each employee can override the level on their profile.' : 'Each employee can override this on their own profile.'}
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
            <Radio
              key={t.value}
              checked={tier === t.value}
              onChange={() => setTier(t.value)}
              title={t.title}
              hint={usingFreeLlmApi ? `Uses FreeLLMAPI's ${t.value} routing strategy. Choose available models and fallback behavior in its dashboard.` : t.hint}
              disabled={!admin}
            />
          ))}
        </div>
      </Card>
    </div>
  );
}
