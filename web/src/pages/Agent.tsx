import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Brain, ChevronDown, FlaskConical, PauseCircle, PlayCircle, Send, Trash2, Wand2 } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useInvalidate, useWQuery } from '../lib/query';
import type { Agent, AgentAccess, AgentMemory, AppDef, Connection, Task, TaskStep } from '../lib/types';
import { dateTime, labelize, money, plural, taskResultText, timeAgo, timeOfDay } from '../lib/format';
import { amountField, useCurrency, usdFromField } from '../lib/currency';
import { Button, Check2, Empty, ErrorState, Field, Input, Json, Loading, Notice, Page, Pill, Radio, Select, Spinner, Switch, Tabs, Textarea } from '../ui/kit';
import { Sheet, useConfirm } from '../ui/overlay';
import { AppIcon, StaffBadge, StatusPill } from '../ui/badge';
import { TaskRow } from './shared';
import { PracticeTab } from './agent/PracticeTab';
import { VoiceTab } from './agent/VoiceTab';
import { ArtApps } from '../ui/art';

type Tab = 'chat' | 'voice' | 'work' | 'practice' | 'apps' | 'profile' | 'memory';
interface Detail {
  agent: Agent;
  access: AgentAccess[];
  memory: AgentMemory[];
}

const PROVIDERS = ['instagram', 'whatsapp', 'telegram', 'gmail', 'sheets', 'drive', 'calendar', 'slack', 'github', 'notion', 'shopify', 'razorpay'];
export function toolLabel(name?: string): string {
  if (!name) return 'Used a tool';
  const fixed: Record<string, string> = {
    search_knowledge: 'Searched the knowledge base',
    remember: 'Saved a note to memory',
    recall: 'Looked in memory',
    ask_human: 'Asked for your go-ahead',
    delegate_task: 'Handed work to a colleague',
  };
  if (fixed[name]) return fixed[name]!;
  const p = PROVIDERS.find((x) => name.startsWith(`${x}_`));
  return p ? `${labelize(p)}: ${labelize(name.slice(p.length + 1)).toLowerCase()}` : labelize(name);
}

/* --------------------------------- chat --------------------------------- */
interface ChatMsg {
  id: string;
  role: 'user' | 'agent' | 'system';
  text: string;
  taskId?: string | null;
  createdAt: string;
}
const STARTERS = ['What can you help me with?', 'Summarize what you have done recently.', 'What would you need from me to start working on my customer messages?'];

function ChatTab({ agent }: { agent: Agent }) {
  const { api, can, wid, to } = useWs();
  const invalidate = useInvalidate();
  const q = useQuery({ queryKey: ['w', wid, `/agents/${agent.id}/chat`], queryFn: () => api.get<{ messages: ChatMsg[] }>(`/agents/${agent.id}/chat`) });
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [note, setNote] = useState<{ status: string } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const send = useAction((t: string) => api.post<{ reply: string; status: string; taskId: string }>(`/agents/${agent.id}/chat`, { text: t }), {
    onSuccess: (r) => {
      setNote(r.status === 'waiting_approval' ? { status: r.status } : null);
      setPending(null);
      void invalidate('/agents', '/tasks', '/approvals', '');
      void q.refetch();
    },
    onError: () => setPending(null),
  });
  const clear = useAction(() => api.del(`/agents/${agent.id}/chat`), { onSuccess: () => void q.refetch(), success: 'Conversation cleared.' });
  const msgs = q.data?.messages ?? [];
  useEffect(() => {
    void endRef.current?.scrollIntoView({ block: 'end' });
  }, [msgs.length, pending]);
  const submit = (t: string) => {
    if (!t.trim() || send.isPending) return;
    setPending(t.trim());
    setText('');
    send.mutate(t.trim());
  };
  return (
    <div className="flex h-[min(34rem,calc(100dvh-20rem))] min-h-[22rem] flex-col rounded-[10px] border border-line bg-panel">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" role="log" aria-label={`Conversation with ${agent.name}`}>
        <div className="mx-auto flex max-w-2xl flex-col gap-2">
          {q.isLoading && <Loading inline />}
          {!q.isLoading && msgs.length === 0 && !pending && (
            <div className="py-6 text-center">
              <StaffBadge name={agent.name} color={agent.avatarColor} size={52} />
              <h3 className="mt-3 text-lg font-semibold">Talk to {agent.name}</h3>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted">Ask a question or give a job. {agent.name} can use the apps you have allowed, and will check with you first when needed.</p>
              {can('member') && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {STARTERS.map((s) => (
                    <button key={s} className="rounded-full border border-line px-3 py-1.5 text-[13px] text-muted hover:border-brand hover:text-text" onClick={() => submit(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {[...msgs, ...(pending ? [{ id: 'pending', role: 'user' as const, text: pending, createdAt: new Date().toISOString() }] : [])].map((m) => (
            <div key={m.id} className={clsx('flex flex-col', m.role === 'user' ? 'items-end' : 'items-start')}>
              <div className={clsx('max-w-[88%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-[14.5px] leading-relaxed', m.role === 'user' ? 'rounded-br-md bg-brand text-brand-ink' : 'rounded-bl-md bg-panel2')}>{m.text}</div>
              <span className="mt-0.5 px-1 text-[11.5px] text-faint">{timeOfDay(m.createdAt)}</span>
            </div>
          ))}
          {send.isPending && (
            <div className="flex items-center gap-2 text-sm text-muted">
              <Spinner className="size-4" /> {agent.name} is working on it…
            </div>
          )}
          {note && (
            <Notice tone="signal" title={`${agent.name} needs your go-ahead`} action={<Link to={to('approvals')} className="text-sm font-medium underline">Open approvals</Link>}>
              They prepared the next step and are waiting for you to approve it.
            </Notice>
          )}
          <div ref={endRef} />
        </div>
      </div>
      <form
        className="border-t border-line p-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit(text);
        }}
      >
        <div className="mx-auto flex max-w-2xl items-end gap-2">
          <Textarea
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit(text);
              }
            }}
            disabled={!can('member') || agent.status === 'paused'}
            placeholder={agent.status === 'paused' ? `${agent.name} is paused` : `Message ${agent.name}…`}
            aria-label={`Message ${agent.name}`}
            className="min-h-[2.75rem] flex-1 resize-none"
          />
          <Button type="submit" variant="primary" icon={<Send size={16} />} disabled={!text.trim() || !can('member') || agent.status === 'paused'} loading={send.isPending}>
            Send
          </Button>
        </div>
        {msgs.length > 0 && can('member') && (
          <div className="mx-auto mt-1.5 max-w-2xl text-right">
            <button type="button" className="text-xs text-faint hover:text-text" onClick={() => clear.mutate()}>
              Clear this conversation
            </button>
          </div>
        )}
      </form>
    </div>
  );
}

/* --------------------------------- work --------------------------------- */
function StepView({ s }: { s: TaskStep }) {
  if (s.type === 'thought') return <p className="text-[13.5px] italic text-muted">{s.text}</p>;
  if (s.type === 'answer') return <p className="whitespace-pre-wrap rounded-md bg-panel2 px-3 py-2 text-sm">{s.text}</p>;
  const failed = s.result && typeof s.result === 'object' && 'error' in (s.result as object);
  return (
    <details className="group rounded-md border border-line">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm">
        <ChevronDown size={14} className="text-faint transition-transform group-open:rotate-180" />
        <span className="flex-1 font-medium">{toolLabel(s.name)}</span>
        {failed && <Pill tone="danger">Problem</Pill>}
      </summary>
      <div className="space-y-2 border-t border-line px-3 py-2.5">
        {s.args !== undefined && (
          <div>
            <div className="mb-1 text-xs text-muted">What they asked for</div>
            <Json value={s.args} />
          </div>
        )}
        {s.result !== undefined && (
          <div>
            <div className="mb-1 text-xs text-muted">What came back</div>
            <Json value={s.result} />
          </div>
        )}
      </div>
    </details>
  );
}

export function TaskSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { api, can, wid, to } = useWs();
  const q = useQuery({ queryKey: ['w', wid, `/tasks/${id}`], queryFn: () => api.get<{ task: Task }>(`/tasks/${id}`), refetchInterval: (query) => (['running', 'queued', 'waiting_approval', 'waiting_task'].includes((query.state.data as { task: Task } | undefined)?.task.status ?? '') ? 2500 : false) });
  const cancel = useAction(() => api.post(`/tasks/${id}/cancel`), { invalidate: ['/tasks', '/agents', ''], success: 'Task cancelled.' });
  const t = q.data?.task;
  const live = t && ['running', 'queued', 'waiting_approval', 'waiting_task'].includes(t.status);
  return (
    <Sheet
      open
      onClose={onClose}
      title={t?.title ?? 'Task'}
      footer={
        live && can('member') ? (
          <Button variant="danger" loading={cancel.isPending} onClick={() => cancel.mutate()}>
            Cancel this task
          </Button>
        ) : undefined
      }
    >
      {q.isLoading || !t ? (
        <Loading inline />
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
            <StatusPill status={t.status} />
            <span>Started {dateTime(t.startedAt ?? t.createdAt)}</span>
            {t.costUsd > 0 && <span>Cost {money(t.costUsd)}</span>}
            {t.source !== 'manual' && <span>From {t.source === 'chat' ? 'a chat' : t.source === 'automation' ? 'an automation' : t.source === 'delegation' ? 'a colleague' : t.source}</span>}
          </div>
          <div>
            <h3 className="mb-1 text-sm font-semibold">The job</h3>
            <p className="whitespace-pre-wrap rounded-md bg-panel2 px-3 py-2 text-sm">{t.instructions}</p>
          </div>
          {t.status === 'waiting_approval' && (
            <Notice tone="signal" title="Waiting for your approval" action={<Link to={to('approvals')} className="text-sm font-medium underline">Open approvals</Link>}>
              {t.agentName} will carry on as soon as you decide.
            </Notice>
          )}
          {t.error && <Notice tone="danger" title="Could not finish">{t.error}</Notice>}
          {taskResultText(t) && (
            <div>
              <h3 className="mb-1 text-sm font-semibold">Result</h3>
              <p className="whitespace-pre-wrap rounded-md border-l-2 border-brand bg-panel2 px-3 py-2 text-[14.5px] leading-relaxed">{taskResultText(t)}</p>
            </div>
          )}
          {!!t.steps?.length && (
            <div>
              <h3 className="mb-2 text-sm font-semibold">What they did, step by step</h3>
              <div className="space-y-2">
                {t.steps.map((s, i) => (
                  <StepView key={i} s={s} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

function WorkTab({ agent }: { agent: Agent }) {
  const { api, can } = useWs();
  const [sp, setSp] = useSearchParams();
  const [text, setText] = useState('');
  const [practice, setPractice] = useState(false);
  const tasks = useWQuery<{ tasks: Task[] }>(`/tasks?agentId=${agent.id}&limit=50`, { poll: 5000 });
  const open = sp.get('task');
  const setOpen = (id: string | null) => {
    const n = new URLSearchParams(sp);
    if (id) n.set('task', id);
    else n.delete('task');
    setSp(n, { replace: true });
  };
  const give = useAction(() => api.post<{ task: Task }>(`/agents/${agent.id}/tasks`, { instructions: text.trim(), dryRun: practice }), {
    invalidate: ['/tasks', '/agents', '/overview', ''],
    onSuccess: (r) => {
      setText('');
      setOpen(r.task.id);
    },
    success: (_r) => (practice ? 'Practice run finished. Nothing was sent.' : `${agent.name} is on it.`),
  });
  const list = tasks.data?.tasks ?? [];
  return (
    <div className="space-y-6">
      {can('member') && (
        <section className="rounded-[10px] border border-line bg-panel p-4">
          <h2 className="text-lg font-semibold">Give {agent.name} a job</h2>
          <p className="mb-3 mt-0.5 text-sm text-muted">Say what you want done, as you would to a person. They will use their apps and knowledge to do it.</p>
          <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Reply to everyone who commented on yesterday’s post and thank them." aria-label="The job" />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <Check2 checked={practice} onChange={setPractice} label={<span>Practice first <span className="text-muted">(they work it out but send and change nothing)</span></span>} />
            <Button variant="primary" icon={practice ? <FlaskConical size={16} /> : <Wand2 size={16} />} disabled={text.trim().length < 3 || agent.status === 'paused'} loading={give.isPending} onClick={() => give.mutate()}>
              {practice ? 'Run a practice' : 'Start the job'}
            </Button>
          </div>
        </section>
      )}
      <section>
        <h2 className="mb-2.5 text-lg font-semibold">Recent work</h2>
        {tasks.isLoading ? (
          <Loading inline />
        ) : list.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line2 px-4 py-6 text-center text-sm text-muted">Nothing yet. Jobs you give, messages they answer and automations they take part in appear here.</p>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {list.map((t) => (
              <TaskRow key={t.id} task={t} showAgent={false} onClick={() => setOpen(t.id)} />
            ))}
          </div>
        )}
      </section>
      {open && <TaskSheet id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/* --------------------------------- apps --------------------------------- */
const RISK: Record<string, string> = { read: 'Looks things up', external: 'Sends something to people', write: 'Changes data', destructive: 'Deletes data' };

function AccessRow({ agent, conn, def, access }: { agent: Agent; conn: Connection; def?: AppDef; access?: AgentAccess }) {
  const { api, can } = useWs();
  const [open, setOpen] = useState(false);
  const on = !!access;
  const inv = ['/agents', '/apps', ''];
  const grant = useAction((on2: boolean) => (on2 ? api.put(`/agents/${agent.id}/access/${conn.id}`, { approvalMode: 'inherit' }) : api.del(`/agents/${agent.id}/access/${conn.id}`)), { invalidate: inv });
  const save = useAction((b: { approvalMode?: string; allowedActions?: string[] | null }) => api.put(`/agents/${agent.id}/access/${conn.id}`, b), { invalidate: inv });
  const actions = def?.actions ?? [];
  const allowed = access?.allowedActions;
  const isAllowed = (k: string) => !allowed || allowed.includes(k);
  const toggleAction = (k: string, v: boolean) => {
    const current = allowed ?? actions.map((a) => a.key);
    const next = v ? [...new Set([...current, k])] : current.filter((x) => x !== k);
    save.mutate({ allowedActions: next.length === actions.length ? null : next });
  };
  return (
    <li className="px-4 py-3.5">
      <div className="flex items-center gap-3.5">
        <AppIcon provider={conn.provider} color={def?.color} size={38} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{conn.accountName || conn.label}</div>
          <div className="truncate text-[13px] text-muted">
            {def?.name ?? conn.provider}
            {conn.status !== 'connected' && ' · needs attention'}
          </div>
        </div>
        {on && actions.length > 0 && (
          <button className="flex items-center gap-1 text-[13px] text-muted hover:text-text" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            Settings <ChevronDown size={14} className={clsx('transition-transform', open && 'rotate-180')} />
          </button>
        )}
        <Switch checked={on} onChange={(v) => grant.mutate(v)} label={`${agent.name} can use ${conn.accountName || conn.label}`} disabled={!can('admin') || grant.isPending} />
      </div>
      {on && open && (
        <div className="mt-3.5 space-y-4 rounded-lg bg-panel2 p-3.5">
          <Field label="Should they ask you before using this app?">
            <Select value={access?.approvalMode ?? 'inherit'} onChange={(e) => save.mutate({ approvalMode: e.target.value })} disabled={!can('admin')}>
              <option value="inherit">Follow {agent.name}’s setting ({agent.autonomy === 'auto' ? 'act on their own' : 'ask first'})</option>
              <option value="always">Always ask me first</option>
              <option value="never">Never ask. They can act freely here</option>
            </Select>
          </Field>
          <fieldset>
            <legend className="mb-1.5 text-[13px] font-medium">What they are allowed to do</legend>
            <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
              {actions.map((a) => (
                <Check2 key={a.key} checked={isAllowed(a.key)} disabled={!can('admin')} onChange={(v) => toggleAction(a.key, v)} label={<span>{a.title} <span className="text-xs text-faint">{RISK[a.risk] ?? ''}</span></span>} />
              ))}
            </div>
          </fieldset>
        </div>
      )}
    </li>
  );
}

function AppsTab({ agent, access }: { agent: Agent; access: AgentAccess[] }) {
  const { to, api, can } = useWs();
  const apps = useWQuery<{ catalog: AppDef[]; connections: Connection[] }>('/apps');
  const setAutonomy = useAction((a: 'ask' | 'auto') => api.patch(`/agents/${agent.id}`, { autonomy: a }), { invalidate: ['/agents', ''], success: 'Saved.' });
  if (apps.isLoading) return <Loading inline />;
  const conns = apps.data?.connections ?? [];
  const catalog = apps.data?.catalog ?? [];
  return (
    <div className="space-y-6">
      <section>
        <h2 className="text-lg font-semibold">How much freedom does {agent.name} have?</h2>
        <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
          <Radio checked={agent.autonomy === 'ask'} onChange={() => setAutonomy.mutate('ask')} disabled={!can('admin')} title="Ask me first" hint="Before sending a message or changing anything, they ask for your approval." />
          <Radio checked={agent.autonomy === 'auto'} onChange={() => setAutonomy.mutate('auto')} disabled={!can('admin')} title="Act on their own" hint="They carry out actions straight away. Apps can still be set to always ask." />
        </div>
      </section>
      <section>
        <h2 className="text-lg font-semibold">Apps {agent.name} can use</h2>
        <p className="mb-3 mt-0.5 text-sm text-muted">Switch an app on and {agent.name} can use it to do their work. Switch it off and they cannot touch it.</p>
        {conns.length === 0 ? (
          <Empty art={<ArtApps />} title="No apps connected yet" action={<Link to={to('apps')} className="inline-flex h-10 items-center rounded-md bg-brand px-4 text-sm font-medium text-brand-ink hover:bg-brand-hover">Connect an app</Link>}>
            Connect Instagram, Gmail or another app first, then choose here who can use it.
          </Empty>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {conns.map((c) => (
              <AccessRow key={c.id} agent={agent} conn={c} def={catalog.find((d) => d.key === c.provider)} access={access.find((a) => a.connectionId === c.id)} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/* -------------------------------- profile -------------------------------- */
const COLORS = ['#0b6e6e', '#4f46e5', '#c2410c', '#be185d', '#7c3aed', '#0369a1', '#4d7c0f', '#b45309', '#475569', '#9f1239'];
function ProfileTab({ agent }: { agent: Agent }) {
  const { api, can, to } = useWs();
  const cur = useCurrency();
  const nav = useNavigate();
  const confirm = useConfirm();
  const [f, setF] = useState(() => ({ name: agent.name, title: agent.title, persona: agent.persona, instructions: agent.instructions, goals: agent.goals, tone: agent.tone, language: agent.language, tier: agent.tier ?? '', aiProvider: agent.aiProvider ?? '', avatarColor: agent.avatarColor, budget: amountField(agent.monthlyBudgetUsd), canDelegate: agent.canDelegate }));
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const dirty = useMemo(() => JSON.stringify(f) !== JSON.stringify({ name: agent.name, title: agent.title, persona: agent.persona, instructions: agent.instructions, goals: agent.goals, tone: agent.tone, language: agent.language, tier: agent.tier ?? '', aiProvider: agent.aiProvider ?? '', avatarColor: agent.avatarColor, budget: amountField(agent.monthlyBudgetUsd), canDelegate: agent.canDelegate }), [f, agent]);
  const save = useAction(
    () => api.patch(`/agents/${agent.id}`, { name: f.name.trim(), title: f.title.trim(), persona: f.persona, instructions: f.instructions, goals: f.goals, tone: f.tone, language: f.language, tier: f.tier || null, aiProvider: f.aiProvider || null, avatarColor: f.avatarColor, monthlyBudgetUsd: f.budget.trim() === '' ? null : f.budget === amountField(agent.monthlyBudgetUsd) ? agent.monthlyBudgetUsd : usdFromField(f.budget), canDelegate: f.canDelegate }),
    { invalidate: ['/agents', ''], success: 'Saved.' },
  );
  const remove = useAction(() => api.del(`/agents/${agent.id}`), {
    invalidate: ['/agents', ''],
    success: `${agent.name} has left the team.`,
    onSuccess: () => nav(to('team')),
  });
  const ro = !can('admin');
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name">
          <Input value={f.name} onChange={(e) => set('name', e.target.value)} required maxLength={60} disabled={ro} />
        </Field>
        <Field label="Job title">
          <Input value={f.title} onChange={(e) => set('title', e.target.value)} required maxLength={80} disabled={ro} />
        </Field>
      </div>
      <Field label="Badge colour">
        <div className="flex flex-wrap gap-2">
          {COLORS.map((c) => (
            <button key={c} type="button" disabled={ro} onClick={() => set('avatarColor', c)} aria-label={`Colour ${c}`} aria-pressed={f.avatarColor === c} className={clsx('size-8 rounded-[10px] ring-offset-2 ring-offset-bg transition', f.avatarColor === c ? 'ring-2 ring-text' : 'hover:scale-105')} style={{ background: c }} />
          ))}
        </div>
      </Field>
      <Field label="Who they are" hint="A short description of their personality and background. Written to them, in the second person.">
        <Textarea rows={3} value={f.persona} onChange={(e) => set('persona', e.target.value)} disabled={ro} />
      </Field>
      <Field label="How they should work" hint="Rules, steps and things to avoid. For example: never promise refunds, always ask for the order number.">
        <Textarea rows={6} value={f.instructions} onChange={(e) => set('instructions', e.target.value)} disabled={ro} />
      </Field>
      <Field label="What success looks like">
        <Textarea rows={2} value={f.goals} onChange={(e) => set('goals', e.target.value)} disabled={ro} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Tone of voice">
          <Input value={f.tone} onChange={(e) => set('tone', e.target.value)} disabled={ro} />
        </Field>
        <Field label="Language">
          <Input value={f.language} onChange={(e) => set('language', e.target.value)} disabled={ro} />
        </Field>
        <Field label="Thinking power" hint="Smarter is slower and costs more.">
          <Select value={f.tier} onChange={(e) => set('tier', e.target.value)} disabled={ro}>
            <option value="">Use the workspace setting</option>
            <option value="smart">Smartest</option>
            <option value="balanced">Balanced</option>
            <option value="economy">Economy</option>
          </Select>
        </Field>
        <Field label="AI provider" hint="Prefer a specific provider. Falls back automatically if unavailable.">
          <Select value={f.aiProvider} onChange={(e) => set('aiProvider', e.target.value)} disabled={ro}>
            <option value="">Automatic (workspace default)</option>
            <option value="nvidia">NVIDIA NIM</option>
            <option value="google">Google Gemini</option>
            <option value="openrouter">OpenRouter</option>
            <option value="cohere">Cohere</option>
            <option value="requesty">Requesty</option>
            <option value="agnes">Agnes AI</option>
            <option value="blaze">BlazeAPI</option>
            <option value="xkiro">xKiro</option>
          </Select>
        </Field>
        <Field label={`Monthly spending limit (${cur.code})`} hint="Leave empty for no separate limit.">
          <Input type="number" min={0} step="0.5" value={f.budget} onChange={(e) => set('budget', e.target.value)} disabled={ro} />
        </Field>
      </div>
      <Check2 checked={f.canDelegate} onChange={(v) => set('canDelegate', v)} disabled={ro} label="Can hand work to colleagues when another employee is better suited" />
      {can('admin') && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
          {!agent.isManager ? (
            <Button
              variant="ghost"
              className="text-danger hover:text-danger"
              icon={<Trash2 size={16} />}
              onClick={async () => {
                if (await confirm({ title: `Remove ${agent.name}?`, body: 'Their memory and task history are deleted. Automations that use them will stop working until you pick someone else.', confirm: 'Remove employee', danger: true })) remove.mutate();
              }}
            >
              Remove from team
            </Button>
          ) : (
            <span />
          )}
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
            Save changes
          </Button>
        </div>
      )}
    </form>
  );
}

/* --------------------------------- memory --------------------------------- */
function MemoryTab({ agent, memory }: { agent: Agent; memory: AgentMemory[] }) {
  const { api, can } = useWs();
  const [key, setKey] = useState('');
  const [content, setContent] = useState('');
  const add = useAction(() => api.put(`/agents/${agent.id}/memory`, { key: key.trim(), content: content.trim() }), {
    invalidate: [`/agents/${agent.id}`],
    onSuccess: () => {
      setKey('');
      setContent('');
    },
    success: 'Remembered.',
  });
  const del = useAction((k: string) => api.del(`/agents/${agent.id}/memory/${encodeURIComponent(k)}`), { invalidate: [`/agents/${agent.id}`], success: 'Forgotten.' });
  return (
    <div className="space-y-6">
      <p className="max-w-[62ch] text-sm text-muted">{agent.name} saves useful facts here as they work, such as a customer’s preference or a decision you made. You can add or remove notes yourself.</p>
      {can('member') && (
        <form
          className="space-y-3 rounded-[10px] border border-line bg-panel p-4"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <Field label="What is this about?">
            <Input value={key} onChange={(e) => setKey(e.target.value)} placeholder="Delivery times" maxLength={120} />
          </Field>
          <Field label="What should they remember?">
            <Textarea rows={2} value={content} onChange={(e) => setContent(e.target.value)} placeholder="Orders to Mumbai arrive in 2 days, everywhere else in 4 to 5." maxLength={2000} />
          </Field>
          <Button type="submit" variant="primary" loading={add.isPending} disabled={!key.trim() || !content.trim()} icon={<Brain size={16} />}>
            Add to memory
          </Button>
        </form>
      )}
      {memory.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line2 px-4 py-6 text-center text-sm text-muted">Nothing remembered yet.</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
          {memory.map((m) => (
            <li key={m.key} className="flex items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{m.key}</div>
                <p className="mt-0.5 whitespace-pre-wrap text-sm text-muted">{m.content}</p>
                {m.updatedAt && <p className="mt-1 text-xs text-faint">Updated {timeAgo(m.updatedAt)}</p>}
              </div>
              {can('member') && (
                <button className="rounded p-1.5 text-faint hover:bg-panel2 hover:text-danger" onClick={() => del.mutate(m.key)} aria-label={`Forget ${m.key}`}>
                  <Trash2 size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* --------------------------------- page --------------------------------- */
export default function AgentPage() {
  const { agentId = '' } = useParams();
  const { api, to, can } = useWs();
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get('tab') as Tab) || 'chat';
  const q = useWQuery<Detail>(`/agents/${agentId}`, { poll: 8000 });
  const toggle = useAction((status: 'active' | 'paused') => api.patch(`/agents/${agentId}`, { status }), { invalidate: ['/agents', ''], success: (_r, s) => (s === 'paused' ? 'Paused. They will not start anything new.' : 'Back at work.') });
  const setTab = (t: Tab) => {
    const n = new URLSearchParams(sp);
    n.set('tab', t);
    n.delete('task');
    setSp(n, { replace: true });
  };
  if (q.isLoading) return <Loading variant="detail" />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const { agent, access, memory } = q.data!;
  return (
    <Page>
      <Link to={to('team')} className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted hover:text-text">
        <ArrowLeft size={15} /> Team
      </Link>
      <header className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-3">
        <StaffBadge name={agent.name} color={agent.avatarColor} size={64} status={agent.activity} />
        <div className="min-w-0 flex-1">
          <h1 className="text-[2rem] font-semibold">{agent.name}</h1>
          <p className="text-[15px] text-muted">
            {agent.title}
            {agent.isManager && ' · Team lead'}
          </p>
          <p className="mt-1 text-[13px] text-muted">
            {agent.activity === 'working' ? 'Working on something now' : agent.activity === 'waiting' ? 'Waiting for your approval' : agent.activity === 'paused' ? 'Paused' : 'Ready'} · {plural(agent.tasksDone, 'task')} done · {money(agent.monthSpendUsd)} this month
          </p>
        </div>
        {can('admin') && (
          <Button icon={agent.status === 'paused' ? <PlayCircle size={16} /> : <PauseCircle size={16} />} onClick={() => toggle.mutate(agent.status === 'paused' ? 'active' : 'paused')} loading={toggle.isPending}>
            {agent.status === 'paused' ? 'Resume' : 'Pause'}
          </Button>
        )}
      </header>
      <Tabs<Tab>
        label={`${agent.name} sections`}
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'chat', label: 'Chat' },
          { value: 'voice', label: 'Voice' },
          { value: 'work', label: 'Work' },
          { value: 'practice', label: 'Practice' },
          { value: 'apps', label: 'Apps and freedom' },
          { value: 'profile', label: 'Profile' },
          { value: 'memory', label: 'Memory' },
        ]}
      />
      <div className="pt-6">
        {tab === 'chat' && <ChatTab agent={agent} />}
        {tab === 'voice' && <VoiceTab agent={agent} />}
        {tab === 'work' && <WorkTab agent={agent} />}
        {tab === 'practice' && <PracticeTab agent={agent} />}
        {tab === 'apps' && <AppsTab agent={agent} access={access} />}
        {tab === 'profile' && <ProfileTab key={agent.id + agent.name} agent={agent} />}
        {tab === 'memory' && <MemoryTab agent={agent} memory={memory} />}
      </div>
    </Page>
  );
}
