import { useState } from 'react';
import clsx from 'clsx';
import { Link } from 'react-router-dom';
import { Ban, ChevronDown, ChevronRight, Eye, FlaskConical, Sparkles, Zap } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { dateTime, timeAgo } from '../../lib/format';
import type { RunDetail, RunStep, RunSummary } from '../../lib/types';
import { Button, Empty, ErrorState, Json, Loading, Notice } from '../../ui/kit';
import { StatusPill } from '../../ui/badge';
import { durationText, iconFor } from './shared';
import { useCatalog } from './hooks';
import { ArtPulse } from '../../ui/art';

export const isActiveRun = (status?: string) => status === 'queued' || status === 'running' || status === 'waiting';

/** node id → the latest status that step reached, used to colour the canvas. */
export function runStatusMap(run?: RunDetail | null): Record<string, string> | null {
  if (!run) return null;
  const out: Record<string, string> = {};
  for (const s of run.steps) out[s.nodeId] = s.status;
  return out;
}

export function useRun(runId: string | null | undefined) {
  return useWQuery<{ run: RunDetail }>(`/runs/${runId}`, {
    enabled: !!runId,
    refetchInterval: ((q: any) => (isActiveRun(q.state.data?.run?.status) ? 1500 : false)) as any,
  });
}

function StepRow({ step, color, icon }: { step: RunStep; color: string; icon?: string }) {
  const [open, setOpen] = useState(step.status === 'failed');
  const Icon = iconFor(icon);
  const hasData = step.input !== null && step.input !== undefined ? true : step.output !== null && step.output !== undefined;
  return (
    <li className="rounded-lg border border-line bg-panel">
      <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="grid size-7 shrink-0 place-items-center rounded-md" style={{ background: `${color}24`, color }}>
          <Icon size={14} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{step.nodeName || step.nodeType}</span>
          <span className="block text-xs text-faint">
            {durationText(step.startedAt, step.finishedAt)}
            {step.attempt > 1 ? ` · attempt ${step.attempt}` : ''}
          </span>
        </span>
        <StatusPill status={step.status} />
        {open ? <ChevronDown size={16} className="text-faint" /> : <ChevronRight size={16} className="text-faint" />}
      </button>
      {open && (
        <div className="space-y-2.5 border-t border-line px-3 py-3">
          {step.error && (
            <Notice tone="danger" title="What went wrong">
              {step.error}
            </Notice>
          )}
          {hasData ? (
            <>
              <div>
                <div className="mb-1 text-xs font-medium text-muted">Went in</div>
                <Json value={step.input} max={2500} />
              </div>
              <div>
                <div className="mb-1 text-xs font-medium text-muted">Came out</div>
                <Json value={step.output} max={2500} />
              </div>
            </>
          ) : (
            !step.error && <p className="text-[13px] text-muted">Nothing was recorded for this step.</p>
          )}
        </div>
      )}
    </li>
  );
}

/** One run in full: what started it, every step, and what each one did. */
export function RunDetailView({ runId, onShowOnCanvas, canCancel = true }: { runId: string; onShowOnCanvas?: () => void; canCancel?: boolean }) {
  const { api, to, can } = useWs();
  const q = useRun(runId);
  const catalog = useCatalog();
  const cancel = useAction(() => api.post(`/runs/${runId}/cancel`), { invalidate: ['/runs', '/automations'], success: 'Run cancelled.' });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const run = q.data!.run;
  const defs = new Map((catalog.data?.nodes ?? []).map((n) => [n.type, n]));
  const active = isActiveRun(run.status);
  const waitingOnApproval = run.approvals.some((a) => a.status === 'pending');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <StatusPill status={run.status} />
        <span className="inline-flex items-center gap-1 text-[13px] text-muted">
          {run.mode === 'test' ? <FlaskConical size={14} /> : <Zap size={14} />}
          {run.mode === 'test' ? 'Test run' : 'Live run'}
        </span>
        <span className="text-[13px] text-muted">Started {dateTime(run.startedAt ?? run.createdAt)}</span>
        {run.finishedAt && <span className="text-[13px] text-muted">Took {durationText(run.startedAt ?? run.createdAt, run.finishedAt)}</span>}
        {run.costUsd > 0 && <span className="num text-[13px] text-muted">AI cost ${run.costUsd.toFixed(4)}</span>}
        <span className="ml-auto flex gap-2">
          {onShowOnCanvas && (
            <Button size="sm" icon={<Eye size={14} />} onClick={onShowOnCanvas}>
              Show on canvas
            </Button>
          )}
          {active && canCancel && (
            <Button size="sm" variant="danger" icon={<Ban size={14} />} loading={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel run
            </Button>
          )}
        </span>
      </div>
      {run.error && (
        <Notice
          tone="danger"
          title="This run failed"
          action={
            can('admin') ? (
              <Link
                to={to(`assistant?automation=${run.automationId}&prompt=${encodeURIComponent(`Why did the run that started ${dateTime(run.startedAt ?? run.createdAt)} fail, and how do I fix it?`)}`)}
                className="inline-flex items-center gap-1.5 rounded-md border border-line2 bg-panel px-2.5 py-1.5 text-[13px] font-medium text-brand hover:border-brand"
              >
                <Sparkles size={14} /> Ask the Assistant why
              </Link>
            ) : undefined
          }
        >
          {run.error}
        </Notice>
      )}
      {run.mode === 'test' && (
        <p className="text-[13px] text-muted">A test run follows your steps for real but does not send messages or change anything in your apps: it shows what would have happened.</p>
      )}
      {run.status === 'waiting' && (
        <Notice tone="signal" title={waitingOnApproval ? 'Waiting for someone to approve' : 'Waiting'}>
          {waitingOnApproval ? (
            <>
              The run continues as soon as it is decided in <Link className="font-medium text-brand hover:underline" to={to('approvals')}>Approvals</Link>.
            </>
          ) : (
            'This run is paused on a Wait step and will carry on by itself.'
          )}
        </Notice>
      )}
      <div>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-faint">What started it</h4>
        <Json value={run.trigger} max={1800} />
      </div>
      <div>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-faint">Steps</h4>
        {run.steps.length === 0 ? (
          <p className="text-sm text-muted">{active ? 'Starting…' : 'No steps ran.'}</p>
        ) : (
          <ol className="space-y-2" aria-label="Steps in this run">
            {run.steps.map((s) => {
              const def = defs.get(s.nodeType);
              return <StepRow key={s.id} step={s} color={def?.color ?? '#64748b'} icon={def?.icon} />;
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

/** The list of recent runs for one automation, with the selected run beside it. */
export function RunsTab({ automationId, selected, onSelect, onShowOnCanvas }: { automationId: string; selected: string | null; onSelect: (id: string) => void; onShowOnCanvas: (id: string) => void }) {
  const { can } = useWs();
  const q = useWQuery<{ runs: RunSummary[] }>(`/runs?automationId=${automationId}&limit=40`, { poll: 5000 });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const runs = q.data!.runs;
  if (runs.length === 0)
    return (
      <Empty art={<ArtPulse />} title="No runs yet">
        Press Test run on the canvas to see exactly what this automation does, step by step.
      </Empty>
    );
  const current = selected && runs.some((r) => r.id === selected) ? selected : runs[0]!.id;
  return (
    <div className="grid min-h-0 flex-1 gap-0 overflow-hidden md:grid-cols-[320px_1fr]">
      <ul className="max-h-48 divide-y divide-line overflow-y-auto border-b border-line md:max-h-none md:border-b-0 md:border-r" aria-label="Recent runs">
        {runs.map((r) => (
          <li key={r.id}>
            <button onClick={() => onSelect(r.id)} aria-current={r.id === current} className={clsx('row-hover flex w-full flex-col gap-1 px-4 py-3 text-left', r.id === current && 'bg-brand-tint/50')}>
              <span className="flex items-center justify-between gap-2">
                <StatusPill status={r.status} />
                <span className="text-xs text-faint">{timeAgo(r.createdAt)}</span>
              </span>
              <span className="truncate text-[13px] text-muted">{r.error ?? `${r.mode === 'test' ? 'Test run' : 'Live run'} · ${r.triggerType.replace('trigger.', '').replace('_', ' ')}`}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="min-h-0 overflow-y-auto p-4 sm:p-5">
        <RunDetailView key={current} runId={current} canCancel={can('member')} onShowOnCanvas={() => onShowOnCanvas(current)} />
      </div>
    </div>
  );
}
