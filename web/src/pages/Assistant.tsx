import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowUp, History, MessageSquarePlus, Plus, Trash2, Wand2 } from 'lucide-react';
import { useWs } from '../lib/session';
import { errorText } from '../lib/api';
import { useAction, useWQuery } from '../lib/query';
import { timeAgo } from '../lib/format';
import type { AssistantConversationSummary, AssistantMessage, AssistantSuggestion } from '../lib/types';
import { Button, ErrorState, IconButton, Kbd, Loading, Notice } from '../ui/kit';
import { Sheet, useConfirm } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { iconFor } from './automations/shared';
import { Markdown } from './assistant/Markdown';
import { AssistantBubble, Composer, isWorking, type ConversationData, type Status } from './assistant/Chat';
import { ArtSpark } from '../ui/art';
import { AiModelPicker } from '../ui/AiModelPicker';

/* ---------------------------------------------------------- history list */
function HistoryList({ activeId, onPick, onNew }: { activeId?: string; onPick: (id: string) => void; onNew: () => void }) {
  const { api, to } = useWs();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useWQuery<{ conversations: AssistantConversationSummary[] }>('/assistant/conversations');
  const remove = async (c: AssistantConversationSummary) => {
    if (!(await confirm({ title: 'Delete this conversation?', body: 'The automations it created stay where they are.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.del(`/assistant/conversations/${c.id}`);
      await qc.invalidateQueries({ queryKey: ['w'], predicate: (x) => String(x.queryKey[2]).startsWith('/assistant') });
      if (c.id === activeId) nav(to('assistant'), { replace: true });
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };
  return (
    <div className="flex h-full flex-col">
      <div className="p-3">
        <Button className="w-full" icon={<MessageSquarePlus size={16} />} onClick={onNew}>
          New conversation
        </Button>
      </div>
      <p className="px-4 pb-1.5 text-xs font-semibold uppercase tracking-wide text-faint">Chat history</p>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <ErrorState error={q.error} retry={() => q.refetch()} />
        ) : q.data!.conversations.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted">Your conversations will appear here.</p>
        ) : (
          <ul className="space-y-0.5">
            {q.data!.conversations.map((c) => (
              <li key={c.id} className="group relative">
                <button onClick={() => onPick(c.id)} aria-current={c.id === activeId} className={clsx('row-hover block w-full rounded-lg px-3 py-2 pr-9 text-left', c.id === activeId && 'bg-brand-tint/60')}>
                  <span className="block truncate text-sm font-medium">{c.title}</span>
                  <span className="block text-xs text-faint">{timeAgo(c.updatedAt)}</span>
                </button>
                <IconButton label={`Delete “${c.title}”`} size="sm" className="absolute right-1 top-1.5 opacity-0 focus:opacity-100 group-hover:opacity-100" onClick={() => void remove(c)}>
                  <Trash2 size={14} />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- messages */
function Thread({ data, onSend, aiReady }: { data: ConversationData; onSend: (t: string) => void; aiReady: boolean }) {
  const { to } = useWs();
  const endRef = useRef<HTMLDivElement>(null);
  const working = isWorking(data);
  const last = data.messages.at(-1);
  const signature = `${data.messages.length}:${last?.steps.length}:${last?.text.length}:${last?.artifacts.length}`;
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [signature]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6">
          {data.conversation.contextAutomationId && (
            <p className="text-center text-xs text-faint">
              Looking at an automation with you ·{' '}
              <Link className="text-brand hover:underline" to={to(`automations/${data.conversation.contextAutomationId}`)}>
                open it
              </Link>
            </p>
          )}
          {data.messages.map((m) =>
            m.role === 'user' ? (
              <div key={m.id} className="flex justify-end" data-testid="user-message">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand-tint px-4 py-2.5 text-[15px] leading-relaxed">{m.text}</div>
              </div>
            ) : (
              <AssistantBubble key={m.id} m={m} />
            ),
          )}
          <div ref={endRef} />
        </div>
      </div>
      <div className="border-t border-line bg-bg/80 px-4 py-3 backdrop-blur sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          <Composer onSend={onSend} busy={working} disabled={!aiReady} placeholder={working ? 'The Assistant is working…' : 'Ask for a change, or something new'} autoFocus />
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- empty state */
function Start({ status, onSend, busy }: { status?: Status; onSend: (t: string) => void; busy: boolean }) {
  const { to } = useWs();
  const [all, setAll] = useState(false);
  const ideas = status?.suggestions ?? [];
  const shown = all ? ideas : ideas.slice(0, 4);
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col justify-center px-4 py-10 sm:px-6">
      <div className="page-enter mb-6 text-center">
        <ArtSpark />
        <h1 className="mt-1 font-display text-2xl font-semibold tracking-tight sm:text-[1.7rem]">What do you want to automate?</h1>
      </div>
      {status && !status.aiConfigured && (
        <Notice tone="signal" title="The Assistant needs an AI key" className="mb-4" action={<Link to={to('settings/ai')}><Button size="sm">Open AI settings</Button></Link>}>
          Add a Gemini key or configure an AI provider in Render before using the Assistant. Until then you can still pick a ready-made template.
        </Notice>
      )}
      <Composer big autoFocus onSend={onSend} busy={busy} disabled={status ? !status.aiConfigured : false} placeholder="Tell me what to build, for example: reply to my Instagram DMs and hand angry customers to me" />
      <div className="mt-4 flex flex-wrap justify-center gap-2" role="list" aria-label="Ideas">
        {shown.map((s) => {
          const Icon = iconFor(s.icon);
          return (
            <button key={s.id} role="listitem" disabled={busy || (status ? !status.aiConfigured : true)} onClick={() => onSend(s.prompt)} className="inline-flex items-center gap-1.5 rounded-full border border-line2 bg-panel px-3.5 py-1.5 text-[13.5px] text-muted transition-colors hover:border-brand hover:text-ink disabled:opacity-50">
              <Icon size={14} className="text-brand" />
              {s.title}
            </button>
          );
        })}
        {ideas.length > 4 && (
          <button onClick={() => setAll((v) => !v)} className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[13.5px] font-medium text-brand hover:underline">
            {all ? 'Show fewer' : 'See all ideas'}
          </button>
        )}
      </div>
      <p className="mt-8 text-center text-[13.5px] text-muted">
        Prefer to build it yourself?{' '}
        <Link to={to('automations?new=1')} className="font-medium text-brand hover:underline">
          Start from a template or a blank canvas
        </Link>
      </p>
      <ul className="mx-auto mt-6 grid max-w-2xl gap-3 text-[13px] text-muted sm:grid-cols-3">
        {[
          ['Describe it', 'in your own words. No setup screens.'],
          ['I build a draft', 'using your connected apps and team, and check it works.'],
          ['You stay in control', 'Nothing runs until you review it and turn it on.'],
        ].map(([t, d]) => (
          <li key={t} className="rounded-xl border border-line bg-panel px-3.5 py-3">
            <span className="block font-medium text-ink">{t}</span>
            {d}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* -------------------------------------------------------------------- page */
export default function Assistant() {
  const { api, to, wid, can, ws, refresh } = useWs();
  const { cid } = useParams();
  const nav = useNavigate();
  const [search] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [draftAi, setDraftAi] = useState<{ provider: string; model: string }>({
    provider: ws.aiProvider ?? '',
    model: ws.aiModel ?? '',
  });
  useEffect(() => {
    setDraftAi({ provider: ws.aiProvider ?? '', model: ws.aiModel ?? '' });
  }, [ws.aiProvider, ws.aiModel]);
  const status = useWQuery<Status>('/assistant/status');
  const path = cid ? `/assistant/conversations/${cid}` : '';
  const conv = useWQuery<ConversationData>(path, {
    enabled: !!cid,
    retry: false,
    refetchInterval: ((q: any) => (isWorking(q.state.data) ? 900 : false)) as any,
  });

  const setConversation = (id: string, data: ConversationData) => {
    qc.setQueryData(['w', wid, `/assistant/conversations/${id}`], data);
    void qc.invalidateQueries({ queryKey: ['w', wid, '/assistant/conversations'], exact: true });
  };

  const activeProvider = cid && conv.data ? (conv.data.conversation.aiProvider ?? '') : draftAi.provider;
  const activeModel = cid && conv.data ? (conv.data.conversation.aiModel ?? '') : draftAi.model;

  const updateAiChoice = async (next: { provider: string; model: string }) => {
    try {
      if (cid && conv.data) {
        const res = await api.patch<{ conversation: AssistantConversationSummary }>(`/assistant/conversations/${cid}`, {
          aiProvider: next.provider || null,
          aiModel: next.provider ? next.model.trim() || null : null,
        });
        setConversation(cid, { ...conv.data, conversation: res.conversation });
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

  /** Create a conversation if needed, post the question, and show the answer as it is built. */
  const send = useCallback(
    async (text: string, opts: { automationId?: string } = {}) => {
      setStarting(true);
      try {
        let id = cid;
        const aiPayload = {
          aiProvider: draftAi.provider || null,
          aiModel: draftAi.provider ? draftAi.model.trim() || null : null,
        };
        if (!id) {
          const created = await api.post<{ conversation: AssistantConversationSummary }>('/assistant/conversations', {
            ...(opts.automationId ? { automationId: opts.automationId } : {}),
            ...aiPayload,
          });
          id = created.conversation.id;
          nav(to(`assistant/${id}`), { replace: true });
        }
        const out = await api.post<ConversationData>(`/assistant/conversations/${id}/messages`, { text });
        setConversation(id, out);
      } catch (e) {
        toast.show(errorText(e), 'error');
      } finally {
        setStarting(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cid, api, wid, draftAi],
  );

  // Arriving from "Ask the Assistant" on an automation or a failed run: open a conversation about it, optionally with a first question.
  const automationParam = search.get('automation');
  const promptParam = search.get('prompt');
  const startedFor = useRef<string | null>(null);
  useEffect(() => {
    if (cid || !automationParam || startedFor.current === automationParam) return;
    startedFor.current = automationParam;
    void (async () => {
      try {
        const created = await api.post<{ conversation: AssistantConversationSummary }>('/assistant/conversations', { automationId: automationParam });
        const id = created.conversation.id;
        nav(to(`assistant/${id}`), { replace: true });
        if (promptParam) {
          const out = await api.post<ConversationData>(`/assistant/conversations/${id}/messages`, { text: promptParam });
          setConversation(id, out);
        }
      } catch (e) {
        toast.show(errorText(e), 'error');
        nav(to('assistant'), { replace: true });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cid, automationParam]);

  // Arriving from the Home box or a shortcut with a first question: start the conversation straight away.
  const askParam = search.get('ask');
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (cid || automationParam || !askParam || askedFor.current === askParam || !can('admin') || !status.data?.aiConfigured) return;
    askedFor.current = askParam;
    void send(askParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cid, askParam, automationParam, status.data?.aiConfigured]);

  const aiReady = status.data?.aiConfigured ?? true;
  const newChat = () => {
    setHistoryOpen(false);
    nav(to('assistant'));
  };
  const pick = (id: string) => {
    setHistoryOpen(false);
    nav(to(`assistant/${id}`));
  };

  const body = useMemo(() => {
    if (!can('admin')) return <div className="p-6"><Notice tone="info" title="The Assistant is for admins">It builds automations and hires AI employees for you, so it needs the admin role. Ask an admin to build this, or to change your role.</Notice></div>;
    if (cid && conv.isLoading) return <Loading />;
    if (cid && conv.isError) return <div className="p-6"><ErrorState error={conv.error} retry={() => nav(to('assistant'), { replace: true })} /></div>;
    if (cid && conv.data) return <Thread data={conv.data} onSend={(t) => void send(t)} aiReady={aiReady} />;
    if (automationParam || (askParam && (!status.data || status.data.aiConfigured))) return <Loading label="Opening the Assistant…" />;
    return <Start status={status.data} onSend={(t) => void send(t)} busy={starting} />;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [can, cid, conv.data, conv.isLoading, conv.isError, status.data, starting, aiReady, automationParam, askParam, send]);

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem]">
      <aside className="hidden w-64 shrink-0 border-r border-line bg-panel/60 lg:block" aria-label="Chat history">
        {can('admin') && <HistoryList activeId={cid} onPick={pick} onNew={newChat} />}
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Assistant">
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 sm:px-6">
          <Wand2 size={18} className="text-brand" aria-hidden />
          <h2 className="font-display text-base font-semibold">Assistant</h2>
          {can('admin') && (
            <div className="ml-1">
              <AiModelPicker
                compact
                provider={activeProvider}
                model={activeModel}
                autoLabel="Auto (fallback)"
                onChange={(next) => void updateAiChoice(next)}
              />
            </div>
          )}
          <div className="ml-auto flex items-center gap-1.5 lg:hidden">
            <Button size="sm" icon={<History size={15} />} onClick={() => setHistoryOpen(true)}>
              Chat history
            </Button>
            <IconButton label="New conversation" size="sm" onClick={newChat}>
              <Plus size={16} />
            </IconButton>
          </div>
        </header>
        {body}
      </section>
      <Sheet open={historyOpen} onClose={() => setHistoryOpen(false)} title="Chat history" width="max-w-sm">
        <div className="-m-5 h-[70vh]">
          <HistoryList activeId={cid} onPick={pick} onNew={newChat} />
        </div>
      </Sheet>
    </div>
  );
}
