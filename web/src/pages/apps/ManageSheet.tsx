import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import type { Agent, AppDef, CheckStep, Connection } from '../../lib/types';
import { dateTime, timeAgo } from '../../lib/format';
import { CheckCircle2, CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { Button, Loading, Notice, Pill, Select, Switch } from '../../ui/kit';
import { Sheet, useConfirm } from '../../ui/overlay';
import { AppIcon, StaffBadge, StatusPill } from '../../ui/badge';
import { APPROVAL_LABEL, RISK_LABEL, RISK_ORDER, connectionName, type AccessRow } from './shared';
import { AutoReplyCard } from './AutoReplyCard';
import { Rich } from './ConnectModal';

/** Everything about one connected app: its health, who may use it, and what they can do with it. */
export function ManageSheet({ connection, def, agents, onClose }: { connection: Connection; def?: AppDef; agents: Agent[]; onClose: () => void }) {
  const { api, can, to } = useWs();
  const confirm = useConfirm();
  const access = useWQuery<{ agents: AccessRow[] }>(`/apps/${connection.id}/access`);
  const [result, setResult] = useState<{ ok: boolean; note: string; steps?: CheckStep[] | null } | null>(null);
  const inv = ['/apps', '/agents', ''];
  const setAgents = useAction((agentIds: string[]) => api.put(`/apps/${connection.id}/agents`, { agentIds }), { invalidate: inv });
  const setMode = useAction((v: { agentId: string; approvalMode: string }) => api.put(`/agents/${v.agentId}/access/${connection.id}`, { approvalMode: v.approvalMode }), { invalidate: inv });
  const check = useAction(() => api.post<{ ok: boolean; note: string; steps?: CheckStep[] | null }>(`/apps/${connection.id}/check`), { onSuccess: (r) => setResult(r) });
  const disconnect = useAction(() => api.del<{ pausedAutomations: number }>(`/apps/${connection.id}`), {
    invalidate: inv,
    success: (r) => `Disconnected.${r.pausedAutomations ? ` ${r.pausedAutomations} automation${r.pausedAutomations === 1 ? ' was' : 's were'} paused because they used it.` : ''}`,
    onSuccess: onClose,
  });

  const rows = access.data?.agents ?? [];
  const withAccess = new Set(rows.map((r) => r.agentId));
  const toggle = (id: string, on: boolean) => setAgents.mutate(on ? [...withAccess, id] : [...withAccess].filter((x) => x !== id));
  const name = connectionName(connection);
  const byRisk = RISK_ORDER.map((r) => ({ risk: r, items: (def?.actions ?? []).filter((a) => a.risk === r) })).filter((g) => g.items.length);
  const bad = connection.status !== 'connected';

  return (
    <Sheet open onClose={onClose} width="max-w-lg" title={<span className="flex items-center gap-3"><AppIcon provider={connection.provider} color={def?.color} size={30} />{name}</span>}>
      <div className="space-y-7">
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill status={connection.status} />
            <span className="text-[13px] text-muted">{def?.name} · connected {timeAgo(connection.createdAt)}{connection.lastUsedAt ? ` · last used ${timeAgo(connection.lastUsedAt)}` : ''}</span>
          </div>
          {bad && (
            <Notice tone={connection.status === 'error' ? 'danger' : 'signal'} title={connection.status === 'error' ? 'This app is not working' : 'This app needs attention'}>
              {connection.statusDetail || 'The sign-in may have expired. Connect it again to fix this.'}
            </Notice>
          )}
          {connection.expiresAt && !bad && <p className="text-[13px] text-muted">Sign-in renews automatically. Current access runs until {dateTime(connection.expiresAt)}.</p>}
          {can('admin') && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" loading={check.isPending} onClick={() => check.mutate()}>
                Test the connection
              </Button>
              {result && !result.steps?.length && <span className={result.ok ? 'text-[13px] text-ok' : 'text-[13px] text-danger'}>{result.note}</span>}
            </div>
          )}
          {result?.steps && result.steps.length > 0 && <CheckList steps={result.steps} ok={result.ok} note={result.note} />}
        </section>

        {def?.channel && !bad && can('admin') && <AutoReplyCard connection={connection} agents={agents} />}

        <section>
          <h3 className="text-base font-semibold">Who can use this app</h3>
          <p className="mb-3 mt-0.5 text-[13px] text-muted">An employee can only act in {def?.name ?? 'this app'} if you switch them on here.</p>
          {access.isLoading ? (
            <Loading />
          ) : agents.length === 0 ? (
            <p className="text-sm text-muted">You have no employees yet. <Link className="font-medium text-brand hover:underline" to={to('team?hire=1')}>Hire one</Link> to put this app to work.</p>
          ) : (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {agents.map((a) => {
                const row = rows.find((r) => r.agentId === a.id);
                return (
                  <li key={a.id} className="px-3 py-2.5">
                    <div className="flex items-center gap-3">
                      <StaffBadge name={a.name} color={a.avatarColor} size={30} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{a.name}</span>
                        <span className="block truncate text-xs text-muted">{a.title}</span>
                      </span>
                      <Switch checked={!!row} onChange={(v) => toggle(a.id, v)} label={`${a.name} can use ${name}`} disabled={!can('admin') || setAgents.isPending} />
                    </div>
                    {row && (
                      <div className="mt-2 pl-[42px]">
                        <Select aria-label={`Approval setting for ${a.name}`} value={row.approvalMode} onChange={(e) => setMode.mutate({ agentId: a.id, approvalMode: e.target.value })} disabled={!can('admin')} className="!min-h-8 text-[13px]">
                          {Object.entries(APPROVAL_LABEL).map(([v, l]) => (
                            <option key={v} value={v}>{l}</option>
                          ))}
                        </Select>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {byRisk.length > 0 && (
          <section>
            <h3 className="text-base font-semibold">What employees can do here</h3>
            <div className="mt-2 space-y-3">
              {byRisk.map((g) => (
                <div key={g.risk}>
                  <div className="mb-1 text-[13px] font-medium text-muted">{RISK_LABEL[g.risk] ?? g.risk}</div>
                  <ul className="flex flex-wrap gap-1.5">
                    {g.items.map((a) => (
                      <li key={a.key}><Pill title={a.description}>{a.title}</Pill></li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        )}

        {can('admin') && (
          <section className="border-t border-line pt-5">
            <Button
              variant="ghost"
              className="text-danger hover:text-danger"
              loading={disconnect.isPending}
              onClick={async () => {
                if (await confirm({ title: `Disconnect ${name}?`, body: 'Employees lose access straight away and automations that use this app are paused. You can reconnect later.', confirm: 'Disconnect', danger: true })) disconnect.mutate();
              }}
            >
              Disconnect {def?.name}
            </Button>
          </section>
        )}
      </div>
    </Sheet>
  );
}

const STEP_ICON = {
  ok: <CheckCircle2 size={17} className="text-ok" aria-label="Fine" />,
  info: <Info size={17} className="text-info" aria-label="For your information" />,
  warn: <TriangleAlert size={17} className="text-signal" aria-label="Needs attention" />,
  fail: <CircleAlert size={17} className="text-danger" aria-label="Not working" />,
} as const;

/** The result of "Test the connection": one line per thing that was checked, with what to do about anything that is not fine. */
function CheckList({ steps, ok, note }: { steps: CheckStep[]; ok: boolean; note: string }) {
  return (
    <div className="rounded-lg border border-line" role="status" aria-live="polite">
      <div className={`px-3 py-2 text-sm font-medium ${ok ? 'text-ok' : 'text-danger'}`}>{note}</div>
      <ul className="divide-y divide-line border-t border-line">
        {steps.map((s) => (
          <li key={s.key} className="flex gap-2.5 px-3 py-2.5" data-check={s.key} data-status={s.status}>
            <span className="mt-0.5 shrink-0">{STEP_ICON[s.status]}</span>
            <span className="min-w-0 flex-1 text-sm">
              <span className="block font-medium">{s.title}</span>
              <span className="block text-[13px] text-muted">{s.detail}</span>
              {s.fix && (s.status === 'warn' || s.status === 'fail') && (
                <span className="mt-1 block rounded-md bg-panel2 px-2 py-1 text-[13px]">
                  <span className="font-medium">What to do: </span>
                  <Rich text={s.fix} />
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
