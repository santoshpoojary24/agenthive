import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { createPortal } from 'react-dom';
import { Link, useLocation, useMatch } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, MessageSquarePlus, Sparkles, X } from 'lucide-react';
import { useWs } from '../lib/session';
import { errorText } from '../lib/api';
import { useWQuery } from '../lib/query';
import type { AssistantConversationSummary } from '../lib/types';
import { Button, IconButton, Kbd, Notice, Skeleton } from '../ui/kit';
import { useToast } from '../ui/toast';
import { iconFor } from '../pages/automations/shared';
import { AssistantBubble, Composer, isWorking, type ConversationData, type Status } from '../pages/assistant/Chat';

const keyFor = (wid: string) => `agenthive.assistant.chat.${wid}`;
const readId = (wid: string): string | null => {
  try {
    return localStorage.getItem(keyFor(wid));
  } catch {
    return null;
  }
};
const writeId = (wid: string, id: string | null) => {
  try {
    if (id) localStorage.setItem(keyFor(wid), id);
    else localStorage.removeItem(keyFor(wid));
  } catch {
    /* storage can be blocked; the chat still works for this visit */
  }
};

/**
 * A "Build with AI" button on every page. It opens the same Assistant that has its own page, in a small chat panel,
 * so a person can ask for an automation or an AI employee without leaving what they are doing.
 */
export function AssistantLauncher() {
  const { api, wid, to, can } = useWs();
  const qc = useQueryClient();
  const toast = useToast();
  const loc = useLocation();
  const editing = useMatch('/w/:wid/automations/:id');
  const automationId = editing?.params.id && editing.params.id !== 'new' ? editing.params.id : undefined;
  const [open, setOpen] = useState(false);
  const [cid, setCid] = useState<string | null>(() => readId(wid));
  const [sending, setSending] = useState(false);
  const isAdmin = can('admin');
  const onAssistantPage = /\/assistant(\/|$)/.test(loc.pathname);
  // Pages with a reply box along the bottom (the Inbox, the AI Engineer) keep the button above it, so it never covers Send.
  const lifted = /\/(inbox|engineer)(\/|$)/.test(loc.pathname);

  const status = useWQuery<Status>('/assistant/status', { enabled: isAdmin && open });
  const conv = useWQuery<ConversationData>(cid ? `/assistant/conversations/${cid}` : '', {
    enabled: isAdmin && !!cid,
    retry: false,
    refetchInterval: ((q: any) => (isWorking(q.state.data) ? 900 : false)) as any,
  });
  // A conversation that no longer exists (deleted on the full page, or another workspace) is forgotten quietly.
  useEffect(() => {
    if (cid && conv.isError) {
      writeId(wid, null);
      setCid(null);
    }
  }, [cid, conv.isError, wid]);
  useEffect(() => {
    setCid(readId(wid));
  }, [wid]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Anything on the page can ask the panel to open with a first question.
  const send = useCallback(
    async (text: string, ctx?: { automationId?: string; fresh?: boolean }) => {
      setSending(true);
      try {
        let id = ctx?.fresh ? null : cid;
        if (!id) {
          const created = await api.post<{ conversation: AssistantConversationSummary }>('/assistant/conversations', ctx?.automationId ? { automationId: ctx.automationId } : {});
          id = created.conversation.id;
          setCid(id);
          writeId(wid, id);
        }
        const out = await api.post<ConversationData>(`/assistant/conversations/${id}/messages`, { text });
        qc.setQueryData(['w', wid, `/assistant/conversations/${id}`], out);
        void qc.invalidateQueries({ queryKey: ['w', wid, '/assistant/conversations'], exact: true });
      } catch (e) {
        toast.show(errorText(e), 'error');
      } finally {
        setSending(false);
      }
    },
    [api, cid, qc, toast, wid],
  );
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ prompt?: string }>).detail;
      setOpen(true);
      if (d?.prompt) void send(d.prompt, { fresh: true });
    };
    window.addEventListener('agenthive:assistant', h);
    return () => window.removeEventListener('agenthive:assistant', h);
  }, [send]);

  const data = conv.data;
  const working = isWorking(data) || sending;
  const aiReady = status.data?.aiConfigured ?? true;
  const ideas = useMemo(() => (status.data?.suggestions ?? []).slice(0, 3), [status.data]);
  const aboutThis = automationId && data?.conversation.contextAutomationId !== automationId;
  const newChat = () => {
    writeId(wid, null);
    setCid(null);
  };

  if (!isAdmin || onAssistantPage) return null;
  return createPortal(
    <>
      {!open && (
        <button type="button" onClick={() => setOpen(true)} aria-label="Build with AI" title="Build with AI (Ctrl+J)" className={clsx('assistant-fab group fixed z-40 flex h-14 items-center gap-0 rounded-full bg-brand pl-[17px] pr-[17px] text-white shadow-panel transition-all hover:gap-2 hover:pr-5', lifted ? 'bottom-44 right-5 sm:bottom-40 sm:right-6' : 'bottom-5 right-5 sm:bottom-6 sm:right-6', working && 'is-working')}>
          <Sparkles size={22} aria-hidden />
          <span className="max-w-0 overflow-hidden whitespace-nowrap text-[14.5px] font-medium opacity-0 transition-all duration-200 group-hover:max-w-[8rem] group-hover:opacity-100 group-focus-visible:max-w-[8rem] group-focus-visible:opacity-100">Build with AI</span>
          {working && <span className="absolute -right-0.5 -top-0.5 size-3.5 rounded-full border-2 border-bg bg-signal live-dot" />}
        </button>
      )}
      {open && (
        <section role="dialog" aria-label="Build with AI" className="assistant-panel fixed inset-x-2 bottom-2 top-16 z-40 flex flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-panel sm:inset-x-auto sm:bottom-6 sm:right-6 sm:top-auto sm:h-[min(40rem,calc(100dvh-5rem))] sm:w-[26rem]">
          <header className="flex items-center gap-2 border-b border-line px-4 py-3">
            <span className="grid size-8 place-items-center rounded-lg bg-brand text-white">
              <Sparkles size={16} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[15px] font-semibold leading-tight">Build with AI</h2>
              <p className="truncate text-[12px] text-muted">{automationId ? 'Looking at this automation with you' : 'Describe it. I build a draft you can review.'}</p>
            </div>
            {cid && (
              <IconButton label="New conversation" size="sm" onClick={newChat}>
                <MessageSquarePlus size={16} />
              </IconButton>
            )}
            {cid && (
              <Link to={to(`assistant/${cid}`)} onClick={() => setOpen(false)} aria-label="Open in full page" title="Open in full page" className="grid size-8 place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text">
                <ExternalLink size={15} />
              </Link>
            )}
            <IconButton label="Close" size="sm" onClick={() => setOpen(false)}>
              <X size={16} />
            </IconButton>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4" aria-live="polite">
            {cid && conv.isLoading ? (
              <div className="space-y-3" aria-busy>
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-16" />
              </div>
            ) : data && data.messages.length > 0 ? (
              <div className="space-y-5">
                {data.messages.map((m) =>
                  m.role === 'user' ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand-tint px-3.5 py-2 text-[14.5px] leading-relaxed">{m.text}</div>
                    </div>
                  ) : (
                    <AssistantBubble key={m.id} m={m} />
                  ),
                )}
              </div>
            ) : (
              <div className="flex h-full flex-col justify-center">
                <h3 className="font-display text-[1.15rem] font-semibold leading-snug">What should your AI team take off your plate?</h3>
                <p className="mt-1.5 text-[13.5px] text-muted">Say it the way you would tell a colleague. I connect your apps and employees, check the result, and wait for your OK before anything runs.</p>
                {status.data && !status.data.aiConfigured && (
                  <Notice tone="signal" className="mt-4" title="Connect an AI provider first" action={<Link to={to('settings/ai')} onClick={() => setOpen(false)}><Button size="sm">AI settings</Button></Link>}>
                    Keys starting with AQ. and AIza both work.
                  </Notice>
                )}
                <div className="mt-4 flex flex-col gap-2">
                  {ideas.map((s) => {
                    const Icon = iconFor(s.icon);
                    return (
                      <button key={s.id} type="button" disabled={working || !aiReady} onClick={() => void send(s.prompt, { automationId })} className="flex items-center gap-2.5 rounded-xl border border-line bg-panel2 px-3 py-2.5 text-left text-[13.5px] transition-colors hover:border-brand disabled:opacity-50">
                        <Icon size={15} className="shrink-0 text-brand" aria-hidden />
                        <span className="min-w-0">{s.title}</span>
                      </button>
                    );
                  })}
                  {status.isLoading && !status.data && (
                    <>
                      <Skeleton className="h-10" />
                      <Skeleton className="h-10" />
                    </>
                  )}
                </div>
              </div>
            )}
            {aboutThis && data && data.messages.length > 0 && (
              <button type="button" onClick={() => void send('Look at this automation and tell me what it does and what you would improve.', { automationId, fresh: true })} className="mt-4 text-[13px] font-medium text-brand hover:underline">
                Ask about the automation I am looking at →
              </button>
            )}
          </div>

          <div className="border-t border-line bg-bg/60 px-3 py-3">
            <Composer onSend={(t) => void send(t, { automationId: cid ? undefined : automationId })} busy={working} disabled={!aiReady} placeholder={working ? 'Working on it…' : automationId && !cid ? 'Ask about this automation, or ask for a change' : 'Describe what to build'} autoFocus />
            <p className="mt-1.5 hidden text-center text-[11.5px] text-faint sm:block">
              <Kbd>Ctrl</Kbd> + <Kbd>J</Kbd> opens or closes this chat
            </p>
          </div>
        </section>
      )}
    </>,
    document.body,
  );
}
