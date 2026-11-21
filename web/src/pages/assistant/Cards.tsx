import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Check, CircleAlert, ExternalLink, FlaskConical, Power, Loader2 } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import type { Automation, AssistantArtifact, AssistantStep, RunSummary } from '../../lib/types';
import { Button, Spinner } from '../../ui/kit';
import { StatusPill, StaffBadge } from '../../ui/badge';
import { iconFor } from '../automations/shared';
import { useCatalog } from '../automations/hooks';

/** The live steps while the Assistant works, then a quiet "what I did" once it is done. */
export function Progress({ steps, working }: { steps: AssistantStep[]; working: boolean }) {
  if (!steps.length) return working ? <p className="flex items-center gap-2 text-sm text-muted"><Spinner className="size-4" /> Thinking…</p> : null;
  const list = (
    <ol className="space-y-1.5" aria-label="What the Assistant did">
      {steps.map((s) => (
        <li key={s.id} className="flex items-start gap-2 text-[13.5px]">
          <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
            {s.status === 'running' ? <Loader2 size={14} className="animate-spin text-brand" /> : s.status === 'done' ? <Check size={14} className="text-ok" /> : <CircleAlert size={14} className="text-signal" />}
          </span>
          <span className={s.status === 'running' ? 'text-ink' : 'text-muted'}>
            {s.label}
            {s.status === 'failed' && s.detail ? <span className="text-faint"> — {s.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
  if (working) return <div className="rounded-lg border border-line bg-panel2/60 px-3.5 py-3">{list}</div>;
  return (
    <details className="group text-sm">
      <summary className="cursor-pointer select-none text-[13px] text-faint hover:text-muted">What I did ({steps.length} step{steps.length === 1 ? '' : 's'})</summary>
      <div className="mt-2 rounded-lg border border-line bg-panel2/60 px-3.5 py-3">{list}</div>
    </details>
  );
}

function WorkflowCard({ id, fallbackName }: { id: string; fallbackName: string }) {
  const { api, to, can } = useWs();
  const nav = useNavigate();
  const q = useWQuery<{ automation: Automation }>(`/automations/${id}`, { retry: false });
  const catalog = useCatalog();
  const toggle = useAction((status: 'active' | 'paused') => api.post(`/automations/${id}/status`, { status }), {
    invalidate: ['/automations'],
    success: (_r, s) => (s === 'active' ? 'Turned on. It will now start by itself.' : 'Turned off.'),
  });
  const test = useAction(() => api.post<{ runId: string }>(`/automations/${id}/run`, { mode: 'test' }), { invalidate: ['/runs', '/automations'], onSuccess: (r) => nav(to(`automations/${id}?tab=runs&run=${r.runId}`)) });

  if (q.isLoading) return <div className="h-28 animate-pulse rounded-xl border border-line bg-panel" />;
  if (q.isError || !q.data)
    return <div className="rounded-xl border border-dashed border-line px-4 py-3 text-sm text-muted">“{fallbackName}” no longer exists.</div>;
  const a = q.data.automation;
  const defs = new Map((catalog.data?.nodes ?? []).map((n) => [n.type, n]));
  const ordered = [...a.graph.nodes].sort((x, y) => x.position.y - y.position.y || x.position.x - y.position.x);
  const shown = ordered.slice(0, 7);
  const live = a.status === 'active';
  return (
    <div className="rounded-xl border border-line bg-panel shadow-sm" data-testid="workflow-card">
      <div className="flex items-start gap-3 px-4 pt-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate font-display text-[15.5px] font-semibold">{a.name}</h4>
            <StatusPill status={a.status} />
          </div>
          <p className="mt-0.5 text-[13px] text-muted">{a.triggerSummary}</p>
        </div>
      </div>
      <ol className="mx-4 mt-3 flex flex-wrap items-center gap-1.5" aria-label="Steps">
        {shown.map((n, i) => {
          const def = defs.get(n.type);
          const Icon = iconFor(def?.icon);
          const color = def?.color ?? '#64748b';
          return (
            <li key={n.id} className="flex items-center gap-1.5">
              <span title={n.name} className="inline-flex max-w-[11rem] items-center gap-1.5 rounded-md border border-line bg-panel2 py-1 pl-1 pr-2 text-[12.5px]">
                <span className="grid size-5 shrink-0 place-items-center rounded" style={{ background: `${color}26`, color }}>
                  <Icon size={12} />
                </span>
                <span className="truncate">{n.name}</span>
              </span>
              {i < shown.length - 1 && <ArrowRight size={12} className="text-faint" aria-hidden />}
            </li>
          );
        })}
        {ordered.length > shown.length && <li className="text-xs text-faint">+{ordered.length - shown.length} more</li>}
      </ol>
      {a.issues.length > 0 && (
        <p className="mx-4 mt-3 flex items-start gap-1.5 text-[13px] text-signal">
          <CircleAlert size={14} className="mt-0.5 shrink-0" /> {a.issues.length} thing{a.issues.length === 1 ? '' : 's'} to fix before it can be turned on.
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
        <Link to={to(`automations/${id}`)} className="inline-flex">
          <Button size="sm" variant="primary" icon={<ExternalLink size={14} />}>
            Open and review
          </Button>
        </Link>
        {can('member') && (
          <Button size="sm" icon={<FlaskConical size={14} />} loading={test.isPending} onClick={() => test.mutate()} disabled={a.issues.length > 0}>
            Test run
          </Button>
        )}
        {can('admin') &&
          (live ? (
            <Button size="sm" icon={<Power size={14} />} loading={toggle.isPending} onClick={() => toggle.mutate('paused')}>
              Turn off
            </Button>
          ) : (
            <Button size="sm" icon={<Power size={14} />} loading={toggle.isPending} onClick={() => toggle.mutate('active')} disabled={a.issues.length > 0} title={a.issues.length ? 'Fix the problems first' : undefined}>
              Turn on
            </Button>
          ))}
      </div>
    </div>
  );
}

export function ArtifactCard({ a }: { a: AssistantArtifact }) {
  const { to } = useWs();
  if (a.type === 'workflow') return <WorkflowCard id={a.automationId} fallbackName={a.name} />;
  return (
    <Link to={to(`team/${a.agentId}`)} className="flex items-center gap-3 rounded-xl border border-line bg-panel px-4 py-3 hover:border-line2" data-testid="employee-card">
      <StaffBadge name={a.name} size={36} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">{a.name} joined your team</span>
        <span className="block truncate text-[13px] text-muted">{a.title}</span>
      </span>
      <ArrowRight size={16} className="text-faint" />
    </Link>
  );
}

export type { RunSummary };
