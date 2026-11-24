import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Code2, History, MessageSquarePlus, Plus, Terminal, Trash2 } from 'lucide-react';
import { useWs } from '../lib/session';
import { errorText } from '../lib/api';
import { useWQuery } from '../lib/query';
import { timeAgo } from '../lib/format';
import { statusLabel, type EngSession } from '../lib/engineer';
import { Button, ErrorState, IconButton, Loading, Notice } from '../ui/kit';
import { Sheet, useConfirm } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { Composer } from './assistant/Chat';
import { EditorsPanel } from './engineer/Editors';
import { Thread } from './engineer/Thread';
import { ROLE_COLOR } from './engineer/Blocks';
import { StaffBadge } from '../ui/badge';
import { AiModelPicker } from '../ui/AiModelPicker';

const EXAMPLES = [
  'A TypeScript function that turns any text into a URL slug, with tests',
  'A small Express API with a /health route and one POST route that saves notes to a JSON file',
  'A Python script that renames the photos in a folder by the date they were taken',
  'A React form for booking an appointment, with validation',
];
const TEAM: { role: string; does: string }[] = [
  { role: 'Analyst', does: 'Works out what you really want, and asks you when it is not clear' },
  { role: 'Architect', does: 'Plans the files and the steps' },
  { role: 'Developer', does: 'Writes each file' },
  { role: 'Tester', does: 'Writes the tests' },
  { role: 'Reviewer', does: 'Reads it all, and sends problems back to be fixed' },
];

function HistoryList({ activeId, onPick, onNew }: { activeId?: string; onPick: (id: string) => void; onNew: () => void }) {
  const { api, can, to } = useWs();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', { poll: 8000 });
  const remove = async (s: EngSession) => {
    if (!(await confirm({ title: 'Delete this chat?', body: 'The chat and the files in it are removed. Anything you already copied into your own project stays there.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.del(`/engineer/sessions/${s.id}`);
      await qc.invalidateQueries({ queryKey: ['w'], predicate: (x) => String(x.queryKey[2]).startsWith('/engineer') });
      if (s.id === activeId) nav(to('engineer'), { replace: true });
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };
  return (
    <div className="flex h-full flex-col">
      <div className="p-3">
        <Button className="w-full" icon={<MessageSquarePlus size={16} />} onClick={onNew}>
          New chat
        </Button>
      </div>
      <p className="px-4 pb-1.5 text-xs font-semibold uppercase tracking-wide text-faint">Chats</p>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <ErrorState error={q.error} retry={() => q.refetch()} />
        ) : q.data!.sessions.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted">Your chats with the AI Engineer will appear here.</p>
        ) : (
          <ul className="space-y-0.5" data-testid="eng-history">
            {q.data!.sessions.map((s) => (
              <li key={s.id} className="group relative">
                <button onClick={() => onPick(s.id)} aria-current={s.id === activeId} className={clsx('row-hover block w-full rounded-lg px-3 py-2 pr-9 text-left', s.id === activeId && 'bg-brand-tint/60')}>
                  <span className="block truncate text-sm font-medium">{s.title}</span>
                  <span className="flex items-center gap-1.5 text-xs text-faint">
                    <span className={clsx(s.status === 'awaiting_answer' && 'font-medium text-signal-ink', s.status === 'failed' && 'text-danger')}>{statusLabel(s)}</span>
                    <span aria-hidden>·</span>
                    <span>{timeAgo(s.updatedAt)}</span>
                    {s.source === 'vscode' && <Terminal size={11} aria-label="Started from VS Code" />}
                  </span>
                </button>
                {(s.mine || can('admin')) && (
                  <IconButton label={`Delete “${s.title}”`} size="sm" className="absolute right-1 top-1.5 opacity-0 focus:opacity-100 group-hover:opacity-100" onClick={() => void remove(s)}>
                    <Trash2 size={14} />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Start({ onSend, busy, aiReady }: { onSend: (t: string) => void; busy: boolean; aiReady: boolean }) {
  const { to } = useWs();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-2xl">
        <h2 className="font-display text-2xl font-semibold tracking-tight sm:text-[28px]">What do you want built?</h2>
        <p className="mt-2 text-[15px] text-muted">Describe it in your own words. A team of AI roles plans it, writes the code and checks it. If something is unclear, they ask you before they start.</p>
        {!aiReady && (
          <Notice
            tone="signal"
            title="The AI Engineer needs an AI key"
            className="mt-5"
            action={
              <Link to={to('settings/ai')}>
                <Button size="sm">Open AI settings</Button>
              </Link>
            }
          >
            Add your Google AI Studio key first. It is free to create.
          </Notice>
        )}
        <div className="mt-5">
          <Composer big autoFocus minLength={3} maxLength={8000} busy={busy} disabled={!aiReady} label="Describe what you want built" onSend={onSend} placeholder="For example: a function that turns text into URL slugs, with tests" />
        </div>
        <div className="mt-4 flex flex-wrap gap-2" role="list" aria-label="Ideas">
          {EXAMPLES.map((x) => (
            <button key={x} role="listitem" disabled={busy || !aiReady} onClick={() => onSend(x)} className="rounded-full border border-line2 bg-panel px-3.5 py-1.5 text-left text-[13.5px] text-muted transition-colors hover:border-brand hover:text-ink disabled:opacity-50">
              {x}
            </button>
          ))}
        </div>

        <h3 className="mt-10 text-sm font-semibold">Who is on the team</h3>
        <ul className="mt-3 grid gap-2.5 sm:grid-cols-2">
          {TEAM.map((m) => (
            <li key={m.role} className="flex items-start gap-3 rounded-xl border border-line bg-panel p-3">
              <StaffBadge name={m.role} color={ROLE_COLOR[m.role]} size={32} />
              <div className="min-w-0">
                <p className="text-sm font-medium">{m.role}</p>
                <p className="text-[13px] text-muted">{m.does}</p>
              </div>
            </li>
          ))}
        </ul>
        <Notice tone="info" className="mt-6" title="What to expect">
          It is one AI model (Gemini) taking each role in turn, so it can be wrong. You see a short note from each role about what it decided and why. It writes code for you to read; it never runs it. You copy or download the files, or use the VS Code extension to review them against your own project before anything is written.
        </Notice>
      </div>
    </div>
  );
}

/** The AI Engineer: say what to build, answer its questions, and get reviewed code. The same chats appear in VS Code. */
export default function Engineer() {
  const { sid } = useParams();
  const { api, can, ws, wid, to, refresh } = useWs();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [draftAi, setDraftAi] = useState<{ provider: string; model: string }>({
    provider: ws.aiProvider ?? '',
    model: ws.aiModel ?? '',
  });
  useEffect(() => {
    setDraftAi({ provider: ws.aiProvider ?? '', model: ws.aiModel ?? '' });
  }, [ws.aiProvider, ws.aiModel]);
  const sessionsQ = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', { enabled: can('member') });
  const activeSession = sid ? sessionsQ.data?.sessions.find((s) => s.id === sid) : undefined;
  const activeProvider = activeSession ? (activeSession.aiProvider ?? '') : draftAi.provider;
  const activeModel = activeSession ? (activeSession.aiModel ?? '') : draftAi.model;

  const editorsOpen = search.get('editors') === '1';
  const setEditors = (on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set('editors', '1');
    else next.delete('editors');
    setSearch(next, { replace: true });
  };
  const aiReady = ws.aiKeySource !== 'none';

  const updateAiChoice = async (next: { provider: string; model: string }) => {
    try {
      if (sid && activeSession && (activeSession.mine || can('admin'))) {
        await api.patch(`/engineer/sessions/${sid}`, {
          aiProvider: next.provider || null,
          aiModel: next.provider ? next.model.trim() || null : null,
        });
        await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/sessions'] });
      } else {
        setDraftAi(next);
        if (can('admin')) {
          await api.put('/ai/provider', { provider: next.provider || null, model: next.provider ? next.model.trim() || null : null });
          void qc.invalidateQueries({ queryKey: ['w', wid, '/ai/providers'] });
          void qc.invalidateQueries({ queryKey: ['w', wid, '/ai/models'] });
          refresh();
        }
      }
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  const create = async (prompt: string) => {
    setCreating(true);
    try {
      const out = await api.post<{ session: EngSession }>('/engineer/sessions', {
        prompt,
        source: 'web',
        aiProvider: draftAi.provider || null,
        aiModel: draftAi.provider ? draftAi.model.trim() || null : null,
      });
      await qc.invalidateQueries({ queryKey: ['w'], predicate: (x) => String(x.queryKey[2]).startsWith('/engineer') });
      nav(to(`engineer/${out.session.id}`));
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setCreating(false);
    }
  };
  const pick = (id: string) => {
    setHistoryOpen(false);
    nav(to(`engineer/${id}`));
  };
  const newChat = () => {
    setHistoryOpen(false);
    nav(to('engineer'));
  };

  if (!can('member')) {
    return (
      <div className="p-6">
        <Notice tone="info" title="The AI Engineer is for members">
          Viewers can look around but cannot start builds. Ask an owner or admin to change your role.
        </Notice>
      </div>
    );
  }
  return (
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem]">
      <aside className="hidden w-64 shrink-0 border-r border-line bg-panel/60 lg:block" aria-label="Chats">
        <HistoryList activeId={sid} onPick={pick} onNew={newChat} />
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="AI Engineer">
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 sm:px-6">
          <Code2 size={18} className="text-brand" aria-hidden />
          <h1 className="whitespace-nowrap font-display text-base font-semibold">AI Engineer</h1>
          <div className="ml-1">
            <AiModelPicker
              compact
              provider={activeProvider}
              model={activeModel}
              disabled={Boolean(activeSession && !activeSession.mine && !can('admin'))}
              autoLabel="Auto (fallback)"
              onChange={(next) => void updateAiChoice(next)}
            />
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <Button size="sm" icon={<Terminal size={15} />} onClick={() => setEditors(true)}>
              VS Code
            </Button>
            <Button size="sm" className="lg:hidden" icon={<History size={15} />} onClick={() => setHistoryOpen(true)}>
              Chats
            </Button>
            <IconButton label="New chat" size="sm" className="lg:hidden" onClick={newChat}>
              <Plus size={16} />
            </IconButton>
          </div>
        </header>
        {sid ? <Thread key={sid} sid={sid} /> : <Start onSend={(t) => void create(t)} busy={creating} aiReady={aiReady} />}
      </section>
      <Sheet open={historyOpen} onClose={() => setHistoryOpen(false)} title="Chats" width="max-w-sm">
        <div className="-m-5 h-[70vh]">
          <HistoryList activeId={sid} onPick={pick} onNew={newChat} />
        </div>
      </Sheet>
      <Sheet open={editorsOpen} onClose={() => setEditors(false)} title="Editors" width="max-w-lg">
        <EditorsPanel />
      </Sheet>
    </div>
  );
}
