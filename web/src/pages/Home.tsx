import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, Check, ChevronRight, Plus, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { useStoredState } from '../lib/prefs';
import { useWQuery } from '../lib/query';
import type { Agent, Overview } from '../lib/types';
import { greeting, money, plural, timeAgo } from '../lib/format';
import { Button, ErrorState, Input, Loading, Meter, Notice, Page, SectionTitle } from '../ui/kit';
import { Menu } from '../ui/overlay';
import { StaffBadge } from '../ui/badge';
import { ApprovalItem, ConversationRow, TaskRow } from './shared';
import { useAiModelCatalog } from '../ui/AiModelPicker';

type SectionId = 'needs' | 'team' | 'tasks' | 'setup' | 'today' | 'conversations';
interface Layout {
  order: SectionId[];
  hidden: SectionId[];
}
const DEFAULT: Layout = { order: ['needs', 'team', 'tasks', 'setup', 'today', 'conversations'], hidden: [] };
const SECTIONS: Record<SectionId, { label: string; col: 'main' | 'side' }> = {
  needs: { label: 'Needs you', col: 'main' },
  team: { label: 'Your team right now', col: 'main' },
  tasks: { label: 'Recent work', col: 'main' },
  setup: { label: 'Getting set up', col: 'side' },
  today: { label: 'Last 24 hours and budget', col: 'side' },
  conversations: { label: 'Recent conversations', col: 'side' },
};

/** The shortest route from "I wish this happened by itself" to a draft automation. */
function AssistantPrompt() {
  const { to } = useWs();
  const nav = useNavigate();
  const [text, setText] = useState('');
  return (
    <form
      data-tour="home-assistant-prompt"
      className="mb-7 flex flex-wrap items-end gap-3 rounded-[10px] border border-line bg-panel p-3 sm:p-4"
      onSubmit={(e) => {
        e.preventDefault();
        const t = text.trim();
        nav(to(t ? `assistant?ask=${encodeURIComponent(t)}` : 'assistant'));
      }}
    >
      <span className="hidden size-9 shrink-0 place-items-center self-center rounded-lg bg-brand text-white sm:grid">
        <Sparkles size={18} />
      </span>
      <label className="block min-w-0 flex-1 basis-64">
        <span className="mb-1 block text-sm font-semibold">What do you want to automate?</span>
        <Input value={text} maxLength={600} onChange={(e) => setText(e.target.value)} placeholder="For example: reply to Instagram messages using our price list" />
      </label>
      <Button type="submit" variant="primary" icon={<Sparkles size={15} />}>
        Ask the Assistant
      </Button>
    </form>
  );
}

function activityLine(a: Agent) {
  switch (a.activity) {
    case 'working':
      return 'Working on something now';
    case 'waiting':
      return 'Waiting for your approval';
    case 'queued':
      return 'Next task is queued';
    case 'paused':
      return 'Paused';
    default:
      return a.tasksDone ? `Idle. Finished ${plural(a.tasksDone, 'task')} so far` : 'Ready for their first task';
  }
}

export function Home() {
  const { wid, ws, to, can } = useWs();
  const { user } = useSession();
  const nav = useNavigate();
  useAiModelCatalog(can('admin'));
  const [layout, setLayout] = useStoredState<Layout>(`ah.home.${wid}`, DEFAULT);
  const ov = useWQuery<Overview>('/overview', { poll: 10000 });
  const agents = useWQuery<{ agents: Agent[] }>('/agents', { poll: 15_000 });

  const order = useMemo(() => {
    const known = layout.order.filter((s) => s in SECTIONS);
    for (const s of DEFAULT.order) if (!known.includes(s)) known.push(s);
    return known;
  }, [layout]);
  const visible = order.filter((s) => !layout.hidden.includes(s));

  if (ov.isLoading || agents.isLoading) return <Loading variant="cards" />;
  if (ov.isError) return <ErrorState error={ov.error} retry={() => ov.refetch()} />;
  const o = ov.data!;
  const team = agents.data?.agents ?? [];
  const setupLeft = o.setup.filter((s) => !s.done);
  const needsConvos = o.recentConversations.filter((c) => c.handler === 'human' && c.status === 'open');
  const needsCount = o.pendingApprovals.length + needsConvos.length;

  const move = (id: SectionId, dir: -1 | 1) => {
    const i = order.indexOf(id);
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j]!, next[i]!];
    setLayout({ ...layout, order: next });
  };
  const toggle = (id: SectionId) => setLayout({ ...layout, order: order, hidden: layout.hidden.includes(id) ? layout.hidden.filter((h) => h !== id) : [...layout.hidden, id] });

  const n = o.numbers;
  const render: Record<SectionId, () => React.ReactNode> = {
    needs: () => (
      <section aria-labelledby="h-needs">
        <SectionTitle count={needsCount || undefined}>
          <span id="h-needs">Needs you</span>
        </SectionTitle>
        {needsCount === 0 ? (
          <p className="rounded-lg border border-dashed border-line2 px-4 py-5 text-sm text-muted">Nothing is waiting on you. Your team will show requests and handed-over conversations here.</p>
        ) : (
          <div className="space-y-2.5">
            {o.pendingApprovals.slice(0, 4).map((a) => (
              <ApprovalItem key={a.id} approval={a} compact />
            ))}
            {o.pendingApprovals.length > 4 && (
              <Link className="block text-sm font-medium text-brand hover:underline" to={to('approvals')}>
                See all {o.pendingApprovals.length} approvals
              </Link>
            )}
            {needsConvos.length > 0 && (
              <div className="overflow-hidden rounded-lg border border-line bg-panel">
                <div className="border-b border-line bg-signal-tint px-3 py-1.5 text-[13px] font-medium text-signal-ink">Customers waiting for a person</div>
                <div className="divide-y divide-line">
                  {needsConvos.slice(0, 4).map((c) => (
                    <ConversationRow key={c.id} c={c} onClick={() => nav(to(`inbox?c=${c.id}`))} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    ),
    team: () => (
      <section aria-labelledby="h-team">
        <SectionTitle
          actions={
            can('admin') && (
              <Button size="sm" icon={<Plus size={15} />} onClick={() => nav(to('team?hire=1'))}>
                Hire
              </Button>
            )
          }
        >
          <span id="h-team">Your team right now</span>
        </SectionTitle>
        {team.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line2 px-4 py-5 text-sm text-muted">No one here yet. Hire your first AI employee and give them something to do.</p>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {team.map((a) => (
              <li key={a.id}>
                <Link to={to(`team/${a.id}`)} className="row-hover flex items-center gap-3.5 px-4 py-[calc(var(--row-pad)+0.1rem)]">
                  <StaffBadge name={a.name} color={a.avatarColor} size={40} status={a.activity} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate font-semibold">{a.name}</span>
                      <span className="truncate text-[13px] text-muted">{a.title}</span>
                    </span>
                    <span className={clsx('block truncate text-[13.5px]', a.activity === 'waiting' ? 'font-medium text-signal-ink' : 'text-muted')}>{activityLine(a)}</span>
                  </span>
                  <span className="hidden text-right text-xs text-faint sm:block">
                    <span className="block">{a.appCount ? plural(a.appCount, 'app') : 'No apps yet'}</span>
                    <span className="block">{money(a.monthSpendUsd)} this month</span>
                  </span>
                  <ChevronRight size={16} className="text-faint" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    ),
    tasks: () => (
      <section aria-labelledby="h-tasks">
        <SectionTitle actions={<Link to={to('activity')} className="text-sm font-medium text-brand hover:underline">All activity</Link>}>
          <span id="h-tasks">Recent work</span>
        </SectionTitle>
        {o.recentTasks.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line2 px-4 py-5 text-sm text-muted">Finished tasks show up here, with what each employee did.</p>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {o.recentTasks.slice(0, 6).map((t) => (
              <TaskRow key={t.id} task={t} onClick={() => nav(to(`team/${t.agentId}?tab=work&task=${t.id}`))} />
            ))}
          </div>
        )}
      </section>
    ),
    setup: () =>
      setupLeft.length === 0 ? null : (
        <section aria-labelledby="h-setup" className="rounded-[10px] border border-line bg-panel p-4">
          <h2 id="h-setup" className="text-lg font-semibold">
            Getting set up
          </h2>
          <p className="mb-3 mt-0.5 text-[13px] text-muted">
            {o.setup.length - setupLeft.length} of {o.setup.length} done
          </p>
          <ol className="space-y-1">
            {o.setup.map((s) => (
              <li key={s.key}>
                <Link to={to(s.to)} className={clsx('flex items-start gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-panel2', s.done && 'opacity-60')}>
                  <span className={clsx('mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border text-[11px] font-semibold', s.done ? 'border-transparent bg-ok text-white' : 'border-line2 text-muted')}>{s.done ? <Check size={12} strokeWidth={3} /> : o.setup.indexOf(s) + 1}</span>
                  <span className="min-w-0">
                    <span className={clsx('block text-sm font-medium', s.done && 'line-through')}>{s.title}</span>
                    {!s.done && <span className="block text-[13px] text-muted">{s.hint}</span>}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      ),
    today: () => (
      <section aria-labelledby="h-today" className="rounded-[10px] border border-line bg-panel p-4">
        <h2 id="h-today" className="text-lg font-semibold">
          Last 24 hours
        </h2>
        <p className="mt-2 text-[15px] leading-relaxed text-muted">
          Your team finished <b className="num text-text">{n.tasks24h}</b> {n.tasks24h === 1 ? 'task' : 'tasks'}, sent <b className="num text-text">{n.repliesSent24h}</b> {n.repliesSent24h === 1 ? 'reply' : 'replies'} and ran <b className="num text-text">{n.runs24h}</b> {n.runs24h === 1 ? 'automation' : 'automations'}
          {n.failedRuns24h > 0 && (
            <>
              , <b className="num text-danger">{n.failedRuns24h}</b> of which failed
            </>
          )}
          .
        </p>
        <div className="mt-4 border-t border-line pt-3">
          <div className="flex items-baseline justify-between text-sm">
            <span className="text-muted">AI spend this month</span>
            <span className="num">{money(o.usage.spentUsd)}</span>
          </div>
          {o.usage.budgetUsd > 0 ? (
            <>
              <div className="mt-2">
                <Meter value={o.usage.spentUsd} max={o.usage.budgetUsd} />
              </div>
              <p className="mt-1.5 text-xs text-faint">of your {money(o.usage.budgetUsd)} limit</p>
            </>
          ) : (
            <p className="mt-1 text-xs text-faint">
              No limit set.{' '}
              {can('admin') && (
                <Link className="text-brand hover:underline" to={to('settings/budget')}>
                  Set one
                </Link>
              )}
            </p>
          )}
        </div>
      </section>
    ),
    conversations: () => (
      <section aria-labelledby="h-convos">
        <SectionTitle actions={<Link to={to('inbox')} className="text-sm font-medium text-brand hover:underline">Inbox</Link>}>
          <span id="h-convos">Recent conversations</span>
        </SectionTitle>
        {o.recentConversations.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line2 px-4 py-5 text-sm text-muted">{n.channels ? 'No messages yet. New customer messages appear here as they arrive.' : 'Connect Instagram, WhatsApp, Telegram or Gmail to start receiving customer messages.'}</p>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {o.recentConversations.slice(0, 5).map((c) => (
              <ConversationRow key={c.id} c={c} onClick={() => nav(to(`inbox?c=${c.id}`))} />
            ))}
          </div>
        )}
      </section>
    ),
  };

  const col = (c: 'main' | 'side') => visible.filter((s) => SECTIONS[s].col === c).map((s) => <div key={s}>{render[s]()}</div>);
  const first = (user?.name ?? '').split(' ')[0];
  return (
    <Page>
      <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div data-tour="home-intro">
          <h1 className="text-[2rem] font-semibold sm:text-[2.4rem]">
            {greeting()}
            {first ? `, ${first}` : ''}.
          </h1>
          <p className="mt-1 text-[15px] text-muted">
            {needsCount > 0 ? `${plural(needsCount, 'thing')} ${needsCount === 1 ? 'needs' : 'need'} you.` : team.length ? `${ws.name} is running smoothly.` : `Let's get ${ws.name} set up.`}
          </p>
        </div>
        <Menu
          width="w-72"
          trigger={({ toggle: t, props }) => (
            <Button size="sm" variant="ghost" icon={<SlidersHorizontal size={15} />} onClick={t} {...props}>
              Customize
            </Button>
          )}
        >
          {() => (
            <div className="px-1 py-1">
              <div className="px-2.5 pb-1.5 pt-1 text-xs text-muted">Choose what Home shows and in what order.</div>
              {order.map((id, i) => (
                <div key={id} className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-panel2">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-1 text-sm">
                    <input type="checkbox" className="size-4 accent-[var(--brand)]" checked={!layout.hidden.includes(id)} onChange={() => toggle(id)} />
                    <span className="truncate">{SECTIONS[id].label}</span>
                  </label>
                  <button className="grid size-6 place-items-center rounded text-faint hover:text-text disabled:opacity-30" disabled={i === 0} onClick={() => move(id, -1)} aria-label={`Move ${SECTIONS[id].label} up`}>
                    <ArrowUp size={14} />
                  </button>
                  <button className="grid size-6 place-items-center rounded text-faint hover:text-text disabled:opacity-30" disabled={i === order.length - 1} onClick={() => move(id, 1)} aria-label={`Move ${SECTIONS[id].label} down`}>
                    <ArrowDown size={14} />
                  </button>
                </div>
              ))}
              <button className="mt-1 w-full rounded-md px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-panel2 hover:text-text" onClick={() => setLayout(DEFAULT)}>
                Reset to default
              </button>
            </div>
          )}
        </Menu>
      </div>
      {!o.ai.configured && (
        <Notice tone="signal" title="Your AI team cannot think yet" className="mb-6" action={can('admin') ? <Link to={to('settings/ai')} className="rounded-md bg-signal px-3 py-1.5 text-sm font-medium text-[#2b1c00]">Add an AI key</Link> : undefined}>
          Add a Gemini key or ask your administrator to configure an AI provider in Render so employees can read messages and reply.
        </Notice>
      )}
      {can('admin') && <AssistantPrompt />}
      <div className="grid gap-x-8 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-8">{col('main')}</div>
        <div className="min-w-0 space-y-8">{col('side')}</div>
      </div>
      {visible.length === 0 && <p className="py-10 text-center text-sm text-muted">Everything is hidden. Use Customize to bring sections back.</p>}
    </Page>
  );
}
