import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { AlertTriangle, ArrowLeft, ChevronRight, Plus } from 'lucide-react';
import { api, errorText, wapi } from '../lib/api';
import { BRAND_COLOR } from '../lib/brand';
import { store } from '../lib/storage';
import { money, plural } from '../lib/format';
import { useSession } from '../lib/session';
import type { PackInfo, Role, Workspace } from '../lib/types';
import { Button, Check2, CopyButton, Empty, ErrorState, Field, Input, Loading, Notice, Page, PageHeader, Pill, Select } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { StaffBadge } from '../ui/badge';
import { ColorPicker } from './settings/BrandCard';
import { TYPES } from './Welcome';

interface ClientRow {
  id: string;
  name: string;
  businessType: string | null;
  role: Role;
  paused: boolean;
  brand: { name: string; color: string };
  team: number;
  waiting: number;
  approvals: number;
  spentUsd: number;
  budgetUsd: number;
  problems: string[];
  lastActivityAt: string | null;
}
interface Overview {
  clients: ClientRow[];
  totals: { waiting: number; approvals: number; problems: number; spentUsd: number };
}

function Mark() {
  return (
    <span className="grid size-8 place-items-center rounded-[9px] bg-brand" aria-hidden>
      <svg viewBox="0 0 32 32" width="20" height="20">
        <path d="M16 6.5l8 4.6v9.8l-8 4.6-8-4.6v-9.8z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
        <circle cx="16" cy="16" r="2.7" fill="#F2A516" />
      </svg>
    </span>
  );
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'signal' }) {
  return (
    <div className="rounded-[10px] border border-line bg-panel px-4 py-3">
      <div className={clsx('num text-[1.6rem] font-semibold leading-tight', tone === 'signal' && Number(value) > 0 && 'text-signal-ink')}>{value}</div>
      <div className="text-[13px] text-muted">{label}</div>
    </div>
  );
}

const ROLE_WORD: Record<Role, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };

function NewClientModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { workspaces } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const packs = useQuery({ queryKey: ['packs'], queryFn: () => api.get<{ packs: PackInfo[] }>('/agency/packs'), staleTime: 600_000, retry: false, enabled: open });
  // Workspaces whose AI key could be reused: the person must manage them and they must have a key of their own.
  const keyHolders = useMemo(() => workspaces.filter((w) => w.ownGeminiKey && (w.role === 'owner' || w.role === 'admin')), [workspaces]);
  const [name, setName] = useState('');
  const [type, setType] = useState(TYPES[0]!);
  const [usePack, setUsePack] = useState(true);
  const [brandName, setBrandName] = useState('');
  const [color, setColor] = useState('');
  const [keyFrom, setKeyFrom] = useState('');
  const [email, setEmail] = useState('');
  const [done, setDone] = useState<{ ws: Workspace; link: string | null; pack: string | null; keyCopied: boolean; inviteError: string | null } | null>(null);
  useEffect(() => {
    if (open) {
      setName('');
      setType(TYPES[0]!);
      setUsePack(true);
      setBrandName('');
      setColor('');
      setKeyFrom(keyHolders[0]?.id ?? '');
      setEmail('');
      setDone(null);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const pack = packs.data?.packs.find((p) => p.businessTypes.includes(type));
  const emailOk = email.trim() === '' || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
  const create = useMutation({
    mutationFn: async () => {
      const out = await api.post<{ workspace: Workspace; keyCopied: boolean; pack: { agent: { name: string } } | null }>('/agency/clients', {
        name: name.trim(),
        businessType: type === 'Something else' ? undefined : type,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
        ...(pack && usePack ? {} : { pack: null }),
        brand: brandName.trim() || color ? { name: brandName.trim(), color } : undefined,
        copyAiKeyFrom: keyFrom || null,
      });
      let link: string | null = null;
      let inviteError: string | null = null;
      if (email.trim()) {
        try {
          link = (await wapi(out.workspace.id).post<{ link: string }>('/invites', { email: email.trim(), role: 'admin' })).link;
        } catch (e) {
          inviteError = errorText(e);
        }
      }
      return { ws: out.workspace, link, pack: out.pack?.agent.name ?? null, keyCopied: out.keyCopied, inviteError };
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['agency'] });
      void qc.invalidateQueries({ queryKey: ['me'] });
      setDone(r);
    },
    onError: (e) => toast.show(errorText(e), 'error'),
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      width="max-w-xl"
      title={done ? `${done.ws.name} is ready` : 'New client'}
      description={done ? undefined : 'A separate workspace for one business, set up in one go. Their data never mixes with your other clients.'}
      footer={
        done ? (
          <>
            <Button onClick={onClose}>Back to all workspaces</Button>
            <Button variant="primary" onClick={() => nav(`/w/${done.ws.id}`)}>
              Open {done.ws.name}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" loading={create.isPending} disabled={!name.trim() || !emailOk || (!!color && !BRAND_COLOR.test(color))} onClick={() => create.mutate()}>
              Create client
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="space-y-4 text-[15px]">
          <ul className="list-disc space-y-1 pl-5">
            <li>Workspace created{done.ws.brand?.name || done.ws.brand?.color ? ', with their own name and colour' : ''}.</li>
            {done.pack && <li>{done.pack} was hired from the starter pack, with notes for you to fill in.</li>}
            <li>{done.keyCopied ? 'Your AI key was reused, so replies work straight away.' : 'No AI key yet. Add one in Settings, AI, before the team can reply.'}</li>
          </ul>
          {done.link && (
            <div>
              <p className="mb-1.5 text-[13px] font-medium">Invitation for {email.trim()}. Send them this link; it works once and expires in 7 days.</p>
              <div className="flex gap-2">
                <input readOnly value={new URL(done.link, window.location.origin).toString()} onFocus={(e) => e.currentTarget.select()} aria-label="Invitation link" className="w-full min-w-0 rounded-md border border-line2 bg-panel px-3 py-2 text-[13px]" />
                <CopyButton text={new URL(done.link, window.location.origin).toString()} />
              </div>
            </div>
          )}
          {done.inviteError && <Notice tone="signal">The workspace was created, but the invitation was not: {done.inviteError}</Notice>}
        </div>
      ) : (
        <div className="space-y-5">
          <Field label="Client name">
            <Input data-autofocus value={name} maxLength={80} placeholder="Glow Salon" onChange={(e) => setName(e.target.value)} />
          </Field>
          <div>
            <span className="mb-1.5 block text-[13px] font-medium">Kind of business</span>
            <div className="flex flex-wrap gap-1.5">
              {TYPES.filter((t) => t !== 'Something else').map((t) => (
                <button key={t} type="button" aria-pressed={type === t} onClick={() => setType(t)} className={clsx('rounded-full border px-3 py-1 text-[13px] transition-colors', type === t ? 'border-brand bg-brand-tint font-medium text-brand' : 'border-line2 bg-panel text-muted hover:text-text')}>
                  {t}
                </button>
              ))}
            </div>
          </div>
          {pack && (
            <Check2
              checked={usePack}
              onChange={setUsePack}
              label={
                <span>
                  <span className="font-medium">Start with {pack.employee.name} ({pack.employee.title.toLowerCase()})</span>
                  <span className="mt-0.5 block text-[13px] text-muted">{pack.tagline}</span>
                </span>
              }
            />
          )}
          {keyHolders.length > 0 && (
            <Field label="AI key" hint="Reuse the key of one of your workspaces, so the new client does not need one of their own. It is copied securely and never shown.">
              <Select value={keyFrom} onChange={(e) => setKeyFrom(e.target.value)} aria-label="AI key">
                <option value="">Do not copy a key</option>
                {keyHolders.map((w) => (
                  <option key={w.id} value={w.id}>
                    Use the key from {w.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <details className="rounded-lg border border-line bg-panel2 px-3.5 py-2.5">
            <summary className="cursor-pointer text-[14px] font-medium">Their own name and colour (optional)</summary>
            <div className="mt-3 space-y-4">
              <Field label="App name" hint="Shown instead of “AgentHive” for this client.">
                <Input value={brandName} maxLength={40} placeholder="AgentHive" onChange={(e) => setBrandName(e.target.value)} />
              </Field>
              <ColorPicker value={color} onChange={setColor} />
            </div>
          </details>
          <Field label="Invite the client" hint="Optional. They join as an admin. You get a link to send them." error={emailOk ? undefined : 'That does not look like an email address.'} optional>
            <Input type="email" value={email} maxLength={200} placeholder="owner@glowsalon.com" onChange={(e) => setEmail(e.target.value)} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

function ClientCard({ c }: { c: ClientRow }) {
  const accent = BRAND_COLOR.test(c.brand.color) ? c.brand.color : undefined;
  const base = `/w/${c.id}`;
  const link = 'rounded-md px-2 py-1 text-[13px] font-medium text-brand hover:bg-brand-tint';
  return (
    <li className="rounded-[10px] border border-line bg-panel">
      <div className="flex items-start gap-3.5 p-4">
        <StaffBadge name={c.name} color={accent ?? '#2c333d'} size={44} />
        <div className="min-w-0 flex-1">
          <Link to={base} className="group flex flex-wrap items-center gap-x-2 gap-y-0.5" aria-label={`Open ${c.name}`}>
            <span className="text-[16px] font-semibold group-hover:underline">{c.name}</span>
            <span className="text-sm text-muted">{c.businessType || 'Workspace'}</span>
            {c.role !== 'owner' && <Pill>{ROLE_WORD[c.role]}</Pill>}
            {c.paused && <Pill tone="signal">Paused</Pill>}
          </Link>
          <p className="mt-0.5 text-[13.5px] text-muted">
            {plural(c.team, 'AI employee')} · {money(c.spentUsd)} spent this month{c.budgetUsd > 0 ? ` of ${money(c.budgetUsd)}` : ''}
          </p>
          {c.problems.length > 0 && (
            <ul className="mt-2 space-y-1">
              {c.problems.map((p) => (
                <li key={p} className="flex items-start gap-1.5 text-[13.5px] text-signal-ink">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                  {p}
                </li>
              ))}
            </ul>
          )}
          <div className="-ml-2 mt-2 flex flex-wrap gap-1">
            {c.waiting > 0 && (
              <Link to={`${base}/inbox`} className={link}>
                {plural(c.waiting, 'chat')} waiting
              </Link>
            )}
            {c.approvals > 0 && (
              <Link to={`${base}/approvals`} className={link}>
                {plural(c.approvals, 'approval')} waiting
              </Link>
            )}
            {c.problems.length > 0 && c.role !== 'viewer' && c.role !== 'member' && (
              <Link to={`${base}/settings`} className={link}>
                Fix in Settings
              </Link>
            )}
            {c.waiting === 0 && c.approvals === 0 && c.problems.length === 0 && <span className="px-2 py-1 text-[13px] text-ok">All quiet</span>}
          </div>
        </div>
        <Link to={base} aria-label={`Open ${c.name}`} className="mt-3 text-faint hover:text-text" tabIndex={-1}>
          <ChevronRight size={18} aria-hidden />
        </Link>
      </div>
    </li>
  );
}

/** Everything you run, in one list: who needs you first, and a quick way to set up the next client. */
export default function Agency() {
  const { user, workspaces } = useSession();
  const [adding, setAdding] = useState(false);
  const q = useQuery({ queryKey: ['agency'], queryFn: () => api.get<Overview>('/agency'), refetchInterval: 15_000 });
  useEffect(() => {
    document.title = 'All workspaces · AgentHive';
  }, []);
  const last = store.get('ah.lastWorkspace');
  const back = workspaces.find((w) => w.id === last) ?? workspaces[0];
  return (
    <div className="min-h-dvh bg-bg">
      <header className="border-b border-line bg-panel">
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-3 sm:px-6">
          <Mark />
          <span className="font-display text-[1.1rem] font-semibold tracking-tight">AgentHive</span>
          <span className="flex-1" />
          {back && (
            <Link to={`/w/${back.id}`} className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-text">
              <ArrowLeft size={15} aria-hidden /> Back to {back.name}
            </Link>
          )}
        </div>
      </header>
      <Page>
        <div className="mx-auto max-w-4xl">
        <PageHeader
          title="All your workspaces"
          subtitle={`${user ? `${user.name.split(' ')[0]}, here` : 'Here'} is every business you run, with the ones that need you first.`}
          actions={
            <Button variant="primary" icon={<Plus size={16} />} onClick={() => setAdding(true)}>
              New client
            </Button>
          }
        />
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <ErrorState error={q.error} retry={() => q.refetch()} />
        ) : q.data!.clients.length === 0 ? (
          <Empty title="No workspaces yet" action={<Button variant="primary" onClick={() => setAdding(true)}>Create your first client</Button>}>
            Each business gets its own team, knowledge and apps.
          </Empty>
        ) : (
          <>
            <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label="Chats waiting" value={q.data!.totals.waiting} tone="signal" />
              <Stat label="Approvals waiting" value={q.data!.totals.approvals} tone="signal" />
              <Stat label="Things to fix" value={q.data!.totals.problems} tone="signal" />
              <Stat label="AI spend this month" value={money(q.data!.totals.spentUsd)} />
            </div>
            <ul className="stagger space-y-3">
              {q.data!.clients.map((c) => (
                <ClientCard key={c.id} c={c} />
              ))}
            </ul>
          </>
        )}
        </div>
      </Page>
      <NewClientModal open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}
