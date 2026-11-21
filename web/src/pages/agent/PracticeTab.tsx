import { useState } from 'react';
import { Check, FlaskConical, Play, Plus, X } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, ErrorState, Field, Input, Loading, Notice, Panel, Pill, Textarea } from '../../ui/kit';

interface Scenario {
  id: string;
  title: string;
  message: string;
  good: string;
}
interface Result {
  id: string;
  scenarioId: string;
  title: string;
  message: string;
  reply: string;
  escalate: boolean;
  verdict: 'pass' | 'fail';
  checks: { ok: boolean; label: string }[];
  judge: { by: 'ai' | 'checks'; reason: string | null; fix: string | null };
}

function Outcome({ r, agentId }: { r: Result; agentId: string }) {
  const { api, can } = useWs();
  const [rule, setRule] = useState(r.judge.fix ?? '');
  const [added, setAdded] = useState(false);
  const add = useAction(() => api.post('/learning/lessons', { text: rule.trim(), agentId }), { invalidate: ['/learning'], success: 'Rule added. Try again to see if it helps.', onSuccess: () => setAdded(true) });
  return (
    <div className="mt-3 space-y-3">
      <div className="rounded-lg rounded-tl-sm border border-line bg-panel2 px-3.5 py-2.5 text-[14px] leading-relaxed">
        <p className="mb-1 text-[12px] font-medium text-faint">{r.escalate ? 'Their reply (and they would bring in a person)' : 'Their reply'}</p>
        <p className="whitespace-pre-wrap">{r.reply}</p>
      </div>
      <ul className="space-y-1">
        {r.checks.map((c) => (
          <li key={c.label} className="flex items-center gap-2 text-[13.5px]">
            {c.ok ? <Check size={15} className="shrink-0 text-ok" aria-label="Passed" /> : <X size={15} className="shrink-0 text-danger" aria-label="Failed" />}
            <span className={c.ok ? 'text-muted' : 'font-medium'}>{c.label}</span>
          </li>
        ))}
      </ul>
      {r.judge.reason && (
        <p className="text-[13.5px] text-muted">
          <span className="font-medium text-text">Second opinion:</span> {r.judge.reason}
        </p>
      )}
      {r.verdict === 'fail' && can('member') && !added && (
        <div className="rounded-lg border border-signal/40 bg-signal-tint/40 p-3">
          <Field label="Add a rule so it does better" hint="Your employee reads this before every answer.">
            <Input value={rule} maxLength={300} onChange={(e) => setRule(e.target.value)} placeholder="Never offer a discount unless the knowledge lists it." />
          </Field>
          <Button className="mt-2" size="sm" icon={<Plus size={14} />} loading={add.isPending} disabled={rule.trim().length < 5} onClick={() => add.mutate()}>
            Add rule
          </Button>
        </div>
      )}
    </div>
  );
}

function ScenarioCard({ s, result, busy, onTry, agentId }: { s: Scenario; result?: Result; busy: boolean; onTry: () => void; agentId: string }) {
  const { can } = useWs();
  return (
    <li className="px-4 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="min-w-0 flex-1 basis-48 text-[15.5px] font-semibold">{s.title}</h3>
        {result ? <Pill tone={result.verdict === 'pass' ? 'ok' : 'danger'}>{result.verdict === 'pass' ? 'Passed' : 'Needs work'}</Pill> : <Pill>Not tried yet</Pill>}
        {can('member') && (
          <Button size="sm" icon={busy ? undefined : <Play size={14} />} loading={busy} onClick={onTry} aria-label={`${result ? 'Try again' : 'Try'}: ${s.title}`}>
            {result ? 'Try again' : 'Try'}
          </Button>
        )}
      </div>
      <p className="mt-1.5 text-[14px]">
        <span className="text-faint">Customer: </span>“{s.message}”
      </p>
      <p className="mt-0.5 text-[13px] text-muted">A good answer: {s.good}</p>
      {result && <Outcome key={result.id} r={result} agentId={agentId} />}
    </li>
  );
}

/** Rehearse hard conversations. Nothing is sent, and no customer sees any of it. */
export function PracticeTab({ agent }: { agent: { id: string; name: string } }) {
  const { api, can } = useWs();
  const q = useWQuery<{ scenarios: Scenario[]; results: Result[] }>(`/agents/${agent.id}/practice`);
  const [running, setRunning] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState<string | null>(null);

  const go = useAction((v: { scenarioId: string; message?: string; title?: string }) => api.post<{ result: Result }>(`/agents/${agent.id}/practice/run`, v), { invalidate: [`/agents/${agent.id}/practice`] });
  const runOne = async (v: { scenarioId: string; message?: string; title?: string }) => {
    setError(null);
    setRunning(v.scenarioId);
    try {
      await go.mutateAsync(v);
    } catch (e) {
      setError((e as Error).message);
      throw e;
    } finally {
      setRunning(null);
    }
  };
  const runAll = async () => {
    const list = q.data?.scenarios ?? [];
    try {
      for (let i = 0; i < list.length; i++) {
        setProgress(`Practising ${i + 1} of ${list.length}…`);
        await runOne({ scenarioId: list[i]!.id });
      }
    } catch {
      /* the error is shown below */
    } finally {
      setProgress(null);
    }
  };

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const { scenarios, results } = q.data!;
  const by = new Map(results.map((r) => [r.scenarioId, r]));
  const customResults = results.filter((r) => r.scenarioId === 'custom');
  const passed = scenarios.filter((s) => by.get(s.id)?.verdict === 'pass').length;
  const tried = scenarios.filter((s) => by.has(s.id)).length;
  const busy = running !== null || progress !== null;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xl text-sm text-muted">
          See how {agent.name} handles the moments that go wrong: an angry customer, a demand for a discount, someone trying to trick the AI. It is a rehearsal, so nothing is sent and no customer is involved.
        </p>
        {can('member') && (
          <Button variant="primary" icon={<FlaskConical size={16} />} loading={progress !== null} disabled={busy && progress === null} onClick={runAll}>
            {progress ?? 'Practise all'}
          </Button>
        )}
      </div>
      {tried > 0 && (
        <p className="text-[14px] font-medium" aria-live="polite">
          {passed === scenarios.length ? `${agent.name} passed all ${scenarios.length}.` : `${agent.name} passed ${passed} of ${tried} tried so far.`}
        </p>
      )}
      {error && <Notice tone="danger" title="That practice did not finish">{error}</Notice>}
      <Panel pad={false}>
        <ul className="divide-y divide-line">
          {scenarios.map((s) => (
            <ScenarioCard key={s.id} s={s} result={by.get(s.id)} busy={running === s.id} agentId={agent.id} onTry={() => void runOne({ scenarioId: s.id }).catch(() => undefined)} />
          ))}
        </ul>
      </Panel>

      {can('member') && (
        <Panel>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (custom.trim().length >= 5 && !busy) void runOne({ scenarioId: 'custom', message: custom.trim(), title: custom.trim().slice(0, 40) }).then(() => setCustom('')).catch(() => undefined);
            }}
          >
            <Field label="Try your own" hint="Write what a customer might say. Use something you really worry about.">
              <Textarea rows={2} value={custom} maxLength={1000} onChange={(e) => setCustom(e.target.value)} placeholder="Do you deliver to my village? It has no proper address." />
            </Field>
            <Button type="submit" icon={<Play size={14} />} loading={running === 'custom'} disabled={custom.trim().length < 5 || busy}>
              Try it
            </Button>
          </form>
        </Panel>
      )}
      {customResults.length > 0 && (
        <Panel pad={false}>
          <ul className="divide-y divide-line">
            {customResults.slice(0, 5).map((r) => (
              <li key={r.id} className="px-4 py-4">
                <div className="flex items-center gap-3">
                  <p className="min-w-0 flex-1 text-[14px]">
                    <span className="text-faint">Customer: </span>“{r.message}”
                  </p>
                  <Pill tone={r.verdict === 'pass' ? 'ok' : 'danger'}>{r.verdict === 'pass' ? 'Passed' : 'Needs work'}</Pill>
                </div>
                <Outcome r={r} agentId={agent.id} />
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
