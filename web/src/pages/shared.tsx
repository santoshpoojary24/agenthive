import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Check, X } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction } from '../lib/query';
import type { Approval, Conversation, Task } from '../lib/types';
import { CHANNEL_LABEL, atHandle, labelize, taskResultText, timeAgo } from '../lib/format';
import { Button, Textarea } from '../ui/kit';
import { ChannelIcon, StaffBadge, StatusPill } from '../ui/badge';

export function useDecide() {
  const { api } = useWs();
  return useAction(({ id, decision, note }: { id: string; decision: 'approved' | 'rejected'; note?: string }) => api.post(`/approvals/${id}/decide`, { decision, note }), {
    invalidate: ['/approvals', '/overview', '/tasks', '/runs', ''],
    success: (_r, v) => (v.decision === 'approved' ? 'Approved. They are on it.' : 'Declined. Nothing was sent.'),
  });
}

const PARAM_SKIP = new Set(['accessToken']);
/** Show what an employee wants to do in plain terms: long text first, the rest as small facts. */
export function ActionPreview({ approval }: { approval: Approval }) {
  const p = approval.payload ?? {};
  const params: Record<string, unknown> = p.params ?? p.args ?? {};
  const entries = Object.entries(params).filter(([k, v]) => !PARAM_SKIP.has(k) && v !== undefined && v !== null && v !== '');
  const text = entries.find(([k]) => ['text', 'message', 'body', 'reply', 'caption'].includes(k));
  const rest = entries.filter((e) => e !== text);
  if (p.type === 'agent_question')
    return (
      <p className="whitespace-pre-wrap rounded-md bg-panel2 px-3 py-2 text-sm">{String(p.question ?? approval.summary)}</p>
    );
  return (
    <div className="space-y-2">
      {text && <p className="whitespace-pre-wrap rounded-md border-l-2 border-brand bg-panel2 px-3 py-2 text-[14.5px] leading-relaxed">{String(text[1])}</p>}
      {rest.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-[13px]">
          {rest.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{labelize(k)}</dt>
              <dd className="min-w-0 break-words">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {!text && rest.length === 0 && approval.summary && <p className="text-sm text-muted">{approval.summary}</p>}
    </div>
  );
}

export function ApprovalItem({ approval, compact }: { approval: Approval; compact?: boolean }) {
  const { can, to } = useWs();
  const decide = useDecide();
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);
  const pending = approval.status === 'pending';
  const p = approval.payload ?? {};
  const where = p.provider ? `${CHANNEL_LABEL[p.provider] ?? labelize(p.provider)}${p.accountName ? ` (${p.accountName})` : ''}` : null;
  return (
    <article className="relative rounded-lg border border-line bg-panel py-3.5 pl-5 pr-4">
      {pending && <span className="absolute inset-y-0 left-0 w-1 rounded-l-lg bg-signal" />}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold leading-snug">{approval.title}</h3>
          <p className="mt-0.5 text-[13px] text-muted">
            {approval.agentName ? `${approval.agentName} is asking` : approval.kind === 'gate' ? 'An automation is waiting' : 'Waiting for you'}
            {where ? ` about ${where}` : ''} {timeAgo(approval.createdAt)}
          </p>
        </div>
        {!pending && <StatusPill status={approval.status} />}
      </div>
      {(!compact || open) && (
        <div className="mt-3">
          <ActionPreview approval={approval} />
        </div>
      )}
      {pending && can('member') && (
        <div className="mt-3 space-y-2.5">
          {open && <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (optional). It is kept in the activity log." aria-label="Note" />}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" icon={<Check size={15} />} loading={decide.isPending && decide.variables?.decision === 'approved'} onClick={() => decide.mutate({ id: approval.id, decision: 'approved', note: note || undefined })}>
              Approve
            </Button>
            <Button size="sm" icon={<X size={15} />} loading={decide.isPending && decide.variables?.decision === 'rejected'} onClick={() => decide.mutate({ id: approval.id, decision: 'rejected', note: note || undefined })}>
              Decline
            </Button>
            <button className="text-[13px] text-muted hover:text-text" onClick={() => setOpen((o) => !o)}>
              {open ? 'Hide details' : compact ? 'See what will happen' : 'Add a note'}
            </button>
            {approval.taskId && approval.agentId && (
              <Link className="ml-auto text-[13px] text-muted hover:text-text hover:underline" to={to(`team/${approval.agentId}?tab=work&task=${approval.taskId}`)}>
                View the task
              </Link>
            )}
            {approval.runId && (
              <Link className="ml-auto text-[13px] text-muted hover:text-text hover:underline" to={to(`automations/${(approval.payload?.automationId as string) ?? 'run'}?run=${approval.runId}`)}>
                View the run
              </Link>
            )}
          </div>
        </div>
      )}
      {!pending && approval.decisionNote && <p className="mt-2 text-[13px] text-muted">Note: {approval.decisionNote}</p>}
    </article>
  );
}

export function TaskRow({ task, onClick, showAgent = true }: { task: Task; onClick?: () => void; showAgent?: boolean }) {
  const inner: ReactNode = (
    <>
      {showAgent && <StaffBadge name={task.agentName} color={task.agentColor} size={30} />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px] font-medium">{task.title}</span>
        <span className="block truncate text-[13px] text-muted">
          {showAgent ? `${task.agentName} · ` : ''}
          {task.status === 'done' && taskResultText(task) ? taskResultText(task).replace(/\s+/g, ' ').slice(0, 140) : task.status === 'failed' ? task.error ?? 'Could not finish' : timeAgo(task.createdAt)}
        </span>
      </span>
      <StatusPill status={task.status} className="hidden sm:inline-flex" />
      <span className="w-[4.5rem] shrink-0 whitespace-nowrap text-right text-xs text-faint">{timeAgo(task.finishedAt ?? task.createdAt)}</span>
    </>
  );
  const cls = 'row-hover flex w-full items-center gap-3 px-3 py-[var(--row-pad)] text-left';
  return onClick ? (
    <button className={cls} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

/** Small, plain-language marks that say why a chat is near the top of the list. */
export function ChatMarks({ c }: { c: Conversation }) {
  const open = c.status === 'open';
  return (
    <>
      {c.vip && <span className="shrink-0 rounded-full bg-signal-tint px-1.5 text-[11px] font-semibold text-signal-ink" title="Marked as a VIP customer">VIP</span>}
      {open && c.overdue && <span className="shrink-0 rounded-full bg-danger-tint px-1.5 text-[11px] font-semibold text-danger">Waiting {formatWait(c.waitingMinutes)}</span>}
      {open && !c.overdue && (c.priority ?? 1) >= 3 && <span className="shrink-0 rounded-full bg-danger-tint px-1.5 text-[11px] font-semibold text-danger">Urgent</span>}
      {open && !c.overdue && (c.priority ?? 1) === 2 && <span className="shrink-0 rounded-full bg-signal-tint px-1.5 text-[11px] font-medium text-signal-ink">Important</span>}
      {open && c.sentiment === 'angry' && (c.handler === 'ai' || c.waitingSince) && <span className="shrink-0 rounded-full bg-danger-tint px-1.5 text-[11px] font-medium text-danger">Upset</span>}
    </>
  );
}

export function formatWait(minutes: number | null | undefined): string {
  const m = Math.max(0, Math.round(minutes ?? 0));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

export function ConversationRow({ c, selected, onClick }: { c: Conversation; selected?: boolean; onClick?: () => void }) {
  const name = c.contactName || (atHandle(c.contactHandle) || c.contactExternalId);
  const inner = (
    <>
      <span className="relative grid size-9 shrink-0 place-items-center rounded-full bg-panel2 text-muted">
        <ChannelIcon channel={c.channel} size={17} />
        {c.unreadCount > 0 && <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-panel bg-brand" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className={`truncate text-[14.5px] ${c.unreadCount ? 'font-semibold' : 'font-medium'}`}>{name}</span>
          <span className="shrink-0 text-xs text-faint">{timeAgo(c.lastMessageAt)}</span>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[13px] text-muted">{c.lastPreview || 'No messages yet'}</span>
          <ChatMarks c={c} />
          {c.handler === 'human' && c.status === 'open' && <span className="shrink-0 rounded-full bg-signal-tint px-1.5 text-[11px] font-medium text-signal-ink">Needs you</span>}
        </span>
      </span>
    </>
  );
  const cls = `row-hover flex w-full items-center gap-3 px-3 py-[var(--row-pad)] text-left ${selected ? 'bg-brand-tint/50' : ''}`;
  return (
    <button className={cls} onClick={onClick} aria-current={selected ? 'true' : undefined}>
      {inner}
    </button>
  );
}
