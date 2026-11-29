import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import clsx from 'clsx';
import { Check, ChevronRight, Layers, Plus, Sparkles } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import type { Agent, AgentTemplate, PackInfo, PackResult } from '../lib/types';
import { money, plural } from '../lib/format';
import { Button, Empty, ErrorState, Field, Input, Loading, Page, PageHeader, Pill, Radio } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { StaffBadge } from '../ui/badge';
import { ArtTeam } from '../ui/art';

const activityText: Record<string, string> = { working: 'Working now', waiting: 'Waiting for your approval', queued: 'Has a task queued', paused: 'Paused', idle: 'Idle' };

function HireModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { api, to } = useWs();
  const nav = useNavigate();
  const tpl = useWQuery<{ templates: AgentTemplate[] }>('/agent-templates', { enabled: open });
  const [picked, setPicked] = useState<AgentTemplate | 'custom' | null>(null);
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [autonomy, setAutonomy] = useState<'ask' | 'auto'>('ask');
  useEffect(() => {
    if (open) {
      setPicked(null);
      setName('');
      setTitle('');
      setAutonomy('ask');
    }
  }, [open]);
  const hire = useAction(
    () =>
      api.post<{ agent: Agent }>('/agents', picked && picked !== 'custom' ? { name: name.trim(), title: title.trim() || picked.title, roleKey: picked.key, autonomy } : { name: name.trim(), title: title.trim(), autonomy }),
    {
      invalidate: ['/agents', '/overview', ''],
      success: (r) => `${r.agent.name} has joined your team.`,
      onSuccess: (r) => {
        onClose();
        nav(to(`team/${r.agent.id}`));
      },
    },
  );
  const choose = (t: AgentTemplate | 'custom') => {
    setPicked(t);
    if (t !== 'custom') {
      setName(t.name);
      setTitle(t.title);
      setAutonomy(t.autonomy);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      width="max-w-2xl"
      title={picked ? 'Set up your new employee' : 'Who do you want to hire?'}
      description={picked ? undefined : 'Start from a role. You can change everything about them afterwards.'}
      footer={
        picked ? (
          <>
            <Button onClick={() => setPicked(null)}>Back</Button>
            <Button variant="primary" loading={hire.isPending} disabled={!name.trim() || !(title.trim() || picked !== 'custom')} onClick={() => hire.mutate()}>
              Hire {name.trim() || 'employee'}
            </Button>
          </>
        ) : undefined
      }
    >
      {!picked ? (
        <div className="space-y-2">
          {tpl.isLoading && <Loading inline />}
          {(tpl.data?.templates ?? []).map((t) => (
            <button key={t.key} onClick={() => choose(t)} className="flex w-full items-start gap-3.5 rounded-lg border border-line p-3 text-left transition-colors hover:border-brand hover:bg-brand-tint/40">
              <StaffBadge name={t.name} color={t.avatarColor} size={44} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="font-semibold">{t.title}</span>
                  <span className="text-[13px] text-muted">usually called {t.name}</span>
                </span>
                <span className="mt-0.5 block text-sm text-muted">{t.description}</span>
              </span>
              <ChevronRight size={16} className="mt-1 shrink-0 text-faint" />
            </button>
          ))}
          <button onClick={() => choose('custom')} className="flex w-full items-center gap-3.5 rounded-lg border border-dashed border-line2 p-3 text-left transition-colors hover:border-brand">
            <span className="grid size-11 place-items-center rounded-[13px] bg-panel2 text-muted">
              <Sparkles size={20} />
            </span>
            <span>
              <span className="block font-semibold">Someone else</span>
              <span className="block text-sm text-muted">Describe the job yourself.</span>
            </span>
          </button>
        </div>
      ) : (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <Input data-autofocus value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Maya" />
            </Field>
            <Field label="Job title">
              <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} placeholder="Customer support" />
            </Field>
          </div>
          <fieldset>
            <legend className="mb-1.5 text-[13px] font-medium">How much freedom should they have?</legend>
            <div className="space-y-2">
              <Radio checked={autonomy === 'ask'} onChange={() => setAutonomy('ask')} title="Ask me first" hint="They draft and prepare, and wait for your approval before sending messages or changing anything in your apps." />
              <Radio checked={autonomy === 'auto'} onChange={() => setAutonomy('auto')} title="Act on their own" hint="They carry out tasks and reply to customers without waiting. You can still review everything in Activity." />
            </div>
          </fieldset>
        </div>
      )}
    </Modal>
  );
}

/** Industry starter packs: a ready-made employee plus notes to fill in, in one click. */
function PacksModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { api, to } = useWs();
  const q = useWQuery<{ packs: PackInfo[] }>('/packs', { enabled: open });
  const agents = useWQuery<{ agents: Agent[] }>('/agents', { enabled: open });
  const [done, setDone] = useState<PackResult | null>(null);
  useEffect(() => {
    if (open) setDone(null);
  }, [open]);
  const add = useAction((key: string) => api.post<PackResult>(`/packs/${key}/apply`, {}), { invalidate: ['/agents', '/knowledge', '/settings/features', '/overview', ''], onSuccess: (r) => setDone(r) });
  const have = (p: PackInfo) => (agents.data?.agents ?? []).some((a) => !a.isManager && a.name === p.employee.name);
  return (
    <Modal open={open} onClose={onClose} width="max-w-2xl" title={done ? `${done.agent.name} is ready` : 'Starter packs'} description={done ? undefined : 'Pick your kind of business. You get a trained employee and notes to fill in with your own details. Nothing is switched on until you say so.'}>
      {done ? (
        <div className="space-y-4">
          <p className="text-[15px]">
            {done.agent.created ? `${done.agent.name} has joined your team` : `${done.agent.name} was already on your team`}
            {done.docs.some((d) => d.created) ? `, and ${done.docs.filter((d) => d.created).length} notes were added to Knowledge.` : '.'}
          </p>
          <div>
            <h3 className="mb-1.5 text-[13px] font-medium">Do these next</h3>
            <ol className="list-decimal space-y-1 pl-5 text-[14.5px]">
              {done.next.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ol>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link to={to('knowledge')} onClick={onClose} className="btn-press inline-flex items-center rounded-md bg-brand px-3.5 py-2 text-sm font-medium text-brand-ink hover:bg-brand-hover">
              Fill in the blanks
            </Link>
            <Link to={to(`team/${done.agent.id}`)} onClick={onClose} className="btn-press inline-flex items-center rounded-md border border-line2 bg-panel px-3.5 py-2 text-sm font-medium hover:bg-panel2">
              Meet {done.agent.name}
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {q.isLoading && <Loading inline />}
          {(q.data?.packs ?? []).map((p) => (
            <div key={p.key} className="flex items-start gap-3.5 rounded-lg border border-line p-3">
              <span className="grid size-11 shrink-0 place-items-center rounded-[13px] bg-brand-tint text-brand">
                <Layers size={20} aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{p.title}</span>
                <span className="mt-0.5 block text-sm text-muted">{p.tagline}</span>
                <span className="mt-1 block text-[13px] text-faint">
                  {p.employee.name}, {p.employee.title.toLowerCase()} · {p.docs.length} notes to fill in{p.books ? ' · can book appointments' : ''}
                </span>
              </span>
              {have(p) ? (
                <span className="mt-1 inline-flex items-center gap-1 text-[13px] text-ok">
                  <Check size={14} aria-hidden /> Added
                </span>
              ) : (
                <Button aria-label={`Add the ${p.title} pack`} loading={add.isPending && add.variables === p.key} disabled={add.isPending} onClick={() => add.mutate(p.key)}>
                  Add
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function Team() {
  const { to, can } = useWs();
  const [sp, setSp] = useSearchParams();
  const q = useWQuery<{ agents: Agent[] }>('/agents', { poll: 15_000 });
  const hireOpen = sp.get('hire') === '1';
  const setHire = (v: boolean) => {
    const n = new URLSearchParams(sp);
    if (v) n.set('hire', '1');
    else n.delete('hire');
    setSp(n, { replace: true });
  };
  const packsOpen = sp.get('packs') === '1';
  const setPacks = (v: boolean) => {
    const n = new URLSearchParams(sp);
    if (v) n.set('packs', '1');
    else n.delete('packs');
    setSp(n, { replace: true });
  };
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const agents = q.data!.agents;
  return (
    <Page>
      <PageHeader title="Team" subtitle="Your AI employees. Each one has a job, the apps you allow, and their own memory." actions={
          can('admin') && (
            <>
              <Button icon={<Layers size={16} />} onClick={() => setPacks(true)}>
                Starter packs
              </Button>
              <Button variant="primary" icon={<Plus size={16} />} onClick={() => setHire(true)}>
                Hire an employee
              </Button>
            </>
          )
        }
      />
      {agents.length === 0 ? (
        <Empty art={<ArtTeam />} title="No one on the team yet" action={
            can('admin') ? (
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => setHire(true)}>
                  Hire your first employee
                </Button>
                <Button onClick={() => setPacks(true)}>Or start from a starter pack</Button>
              </div>
            ) : undefined
          }
        >
          A support agent can answer customer messages. A researcher can look things up. Start with whoever would save you the most time.
        </Empty>
      ) : (
        <ul className="stagger divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
          {agents.map((a) => (
            <li key={a.id}>
              <Link to={to(`team/${a.id}`)} className="row-hover flex items-center gap-4 px-4 py-3.5">
                <StaffBadge name={a.name} color={a.avatarColor} size={46} status={a.activity} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-[16px] font-semibold">{a.name}</span>
                    <span className="text-sm text-muted">{a.title}</span>
                    {a.isManager && <Pill tone="brand">Team lead</Pill>}
                    {a.status === 'paused' && <Pill>Paused</Pill>}
                  </span>
                  <span className={clsx('mt-0.5 block text-[13.5px]', a.activity === 'waiting' ? 'font-medium text-signal-ink' : 'text-muted')}>
                    {activityText[a.activity] ?? 'Idle'} · {a.autonomy === 'auto' ? 'Acts on their own' : 'Asks before acting'}
                  </span>
                </span>
                <span className="hidden text-right text-[13px] text-muted md:block">
                  <span className="block">{plural(a.tasksDone, 'task')} done</span>
                  <span className="block">{a.appCount ? plural(a.appCount, 'app') : 'No apps yet'}</span>
                </span>
                <span className="hidden w-20 text-right text-[13px] text-muted sm:block">
                  <span className="num block text-text">{money(a.monthSpendUsd)}</span>
                  this month
                </span>
                <ChevronRight size={16} className="text-faint" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      <HireModal open={hireOpen} onClose={() => setHire(false)} />
      <PacksModal open={packsOpen} onClose={() => setPacks(false)} />
    </Page>
  );
}
