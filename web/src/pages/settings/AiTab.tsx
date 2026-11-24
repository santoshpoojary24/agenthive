import { useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Trash2, XCircle, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction } from '../../lib/query';
import { Button, Field, Input, Notice, Radio } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';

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
  const [test, setTest] = useState<null | { ok: boolean; summary: string; suggestedTier: 'smart' | 'balanced' | 'economy' | null; models: { model: string; ok: boolean; reason?: string }[] }>(null);
  const runTest = useAction(() => api.post<{ result: NonNullable<typeof test> }>('/ai/test'), { onSuccess: (r: any) => setTest(r.result) });

  const source = ws.aiKeySource;
  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      {source === 'none' ? (
        <Notice tone="signal" title="Your AI team cannot reply yet">
          Add a Gemini API key below. It is free to create and takes about a minute.
        </Notice>
      ) : (
        <Notice tone="ok" title="Your AI team is ready to work">
          {source === 'workspace' ? 'Using the Gemini key you added for this workspace.' : 'Using the key provided by the server administrator.'}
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
          hint="AI employees think with Google Gemini. The key is checked with Google before it is saved, then stored encrypted. Usage is billed to your Google account."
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
      {source !== 'none' && (
        <Card
          title="Test my key"
          hint="Asks each Gemini model one tiny question and shows which ones your key can use. Free keys often have no allowance for the biggest model, and AgentHive then uses the next one automatically."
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
        hint="Each employee can override this on their own profile."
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
