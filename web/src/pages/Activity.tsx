import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import type { AuditEntry, RunSummary, Task } from '../lib/types';
import { dateTime, describeAction, money, timeAgo } from '../lib/format';
import { Button, Empty, ErrorState, Loading, Page, PageHeader, Pill, Select, Tabs } from '../ui/kit';
import { StatusPill } from '../ui/badge';
import { TaskRow } from './shared';
import { TaskSheet } from './Agent';
import { ArtPulse } from '../ui/art';

type Tab = 'work' | 'runs' | 'log';

function WorkList() {
  const [sp, setSp] = useSearchParams();
  const [status, setStatus] = useState('');
  const q = useWQuery<{ tasks: Task[] }>(`/tasks?limit=100${status ? `&status=${status}` : ''}`, { poll: 6000 });
  const open = sp.get('task');
  const setOpen = (id: string | null) => {
    const n = new URLSearchParams(sp);
    if (id) n.set('task', id);
    else n.delete('task');
    setSp(n, { replace: true });
  };
  return (
    <div className="space-y-4">
      <div className="max-w-[14rem]">
        <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All work</option>
          <option value="running">In progress</option>
          <option value="waiting_approval">Waiting for approval</option>
          <option value="done">Finished</option>
          <option value="failed">Failed</option>
        </Select>
      </div>
      {q.isLoading ? (
        <Loading inline />
      ) : q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : q.data!.tasks.length === 0 ? (
        <Empty art={<ArtPulse />} title="No work yet">When an employee answers a customer, completes a job or takes part in an automation, it is listed here.</Empty>
      ) : (
        <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
          {q.data!.tasks.map((t) => (
            <TaskRow key={t.id} task={t} onClick={() => setOpen(t.id)} />
          ))}
        </div>
      )}
      {open && <TaskSheet id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function RunList() {
  const { to } = useWs();
  const q = useWQuery<{ runs: RunSummary[] }>('/runs?limit=60', { poll: 6000 });
  if (q.isLoading) return <Loading inline />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (q.data!.runs.length === 0) return <Empty art={<ArtPulse />} title="No automation runs yet">Runs appear here the moment an automation is triggered, with every step it took.</Empty>;
  return (
    <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
      {q.data!.runs.map((r) => (
        <Link key={r.id} to={to(`automations/${r.automationId}?run=${r.id}`)} className="row-hover flex items-center gap-3 px-4 py-[var(--row-pad)]">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{r.automationName}</span>
            <span className="block truncate text-[13px] text-muted">{r.error ?? `${r.mode === 'test' ? 'Test run' : 'Live run'}, started by ${r.triggerType.replace('trigger.', '').replace('_', ' ')}`}</span>
          </span>
          {r.mode === 'test' && <Pill>Test</Pill>}
          <StatusPill status={r.status} className="hidden sm:inline-flex" />
          <span className="hidden w-14 text-right text-xs text-faint sm:block">{r.costUsd > 0 ? money(r.costUsd) : ''}</span>
          <span className="w-16 shrink-0 text-right text-xs text-faint">{timeAgo(r.createdAt)}</span>
        </Link>
      ))}
    </div>
  );
}

function AuditLog() {
  const { api, wid } = useWs();
  const q = useInfiniteQuery({
    queryKey: ['w', wid, '/activity'],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => api.get<{ entries: AuditEntry[] }>(`/activity?limit=50${pageParam ? `&before=${pageParam}` : ''}`),
    getNextPageParam: (last) => (last.entries.length >= 50 ? last.entries[last.entries.length - 1]!.id : undefined),
  });
  if (q.isLoading) return <Loading inline />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const entries = q.data!.pages.flatMap((p) => p.entries);
  if (!entries.length) return <Empty art={<ArtPulse />} title="Nothing recorded yet">Every important action by you or your employees is logged here and cannot be edited.</Empty>;
  return (
    <div className="space-y-4">
      <ol className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
        {entries.map((e) => (
          <li key={e.id} className="flex items-baseline gap-3 px-4 py-[var(--row-pad)] text-sm">
            <span className="min-w-0 flex-1">
              <span className="font-medium">{e.actorName ?? (e.actorType === 'system' ? 'AgentHive' : 'Someone')}</span> {describeAction(e.action)}
              {e.detail && typeof e.detail === 'object' && 'name' in (e.detail as object) ? <span className="text-muted">: {String((e.detail as { name: unknown }).name)}</span> : null}
            </span>
            <span className="shrink-0 text-xs text-faint" title={dateTime(e.createdAt)}>
              {timeAgo(e.createdAt)}
            </span>
          </li>
        ))}
      </ol>
      {q.hasNextPage && (
        <div className="text-center">
          <Button loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            Show older
          </Button>
        </div>
      )}
    </div>
  );
}

export default function ActivityPage() {
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get('tab') as Tab) || 'work';
  const setTab = (t: Tab) => {
    const n = new URLSearchParams();
    n.set('tab', t);
    setSp(n, { replace: true });
  };
  return (
    <Page>
      <PageHeader title="Activity" subtitle="Everything your team and your automations have done, in one place." />
      <Tabs<Tab>
        label="Activity"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'work', label: 'Employee work' },
          { value: 'runs', label: 'Automation runs' },
          { value: 'log', label: 'Audit log' },
        ]}
      />
      <div className="pt-5">
        {tab === 'work' && <WorkList />}
        {tab === 'runs' && <RunList />}
        {tab === 'log' && <AuditLog />}
      </div>
    </Page>
  );
}
