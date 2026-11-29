import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import clsx from 'clsx';
import { ArrowLeft, Check, CircleAlert, GraduationCap, Inbox as InboxIcon, RotateCw, Search, Send, Sparkles, UserRound } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useWs } from '../lib/session';
import { useAction, useInvalidate, useWQuery } from '../lib/query';
import type { Conversation, Message } from '../lib/types';
import { CHANNEL_LABEL, atHandle, dayLabel, timeOfDay } from '../lib/format';
import { Button, Empty, Field, Input, Loading, Notice, Segmented, Spinner, Textarea } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { ChannelIcon } from '../ui/badge';
import { ChatMarks, ConversationRow, formatWait } from './shared';
import { ArtInbox } from '../ui/art';

interface ChannelHealth {
  id: string;
  provider: string;
  name: string;
  mode: 'webhook' | 'polling';
  state: 'receiving' | 'waiting' | 'problem';
  headline: string;
  detail: string;
  lastInboundAt: string | null;
}

/** Is each connected channel actually receiving? Shows what is wrong, in words, with a way to fix it. */
function ChannelStrip() {
  const { to } = useWs();
  const q = useWQuery<{ channels: ChannelHealth[] }>('/inbox/channels', { poll: 10000 });
  const channels = q.data?.channels ?? [];
  if (!channels.length) return null;
  const problems = channels.filter((c) => c.state === 'problem');
  return (
    <div className="space-y-2" aria-label="Channel status">
      <div className="flex flex-wrap gap-1.5">
        {channels.map((c) => (
          <span
            key={c.id}
            title={`${c.headline}. ${c.detail}`}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px]',
              c.state === 'problem' ? 'border-danger/40 bg-danger/10 text-danger' : c.state === 'waiting' ? 'border-line text-muted' : 'border-ok/40 bg-ok/10 text-ok',
            )}
          >
            <span className={clsx('size-1.5 rounded-full', c.state === 'problem' ? 'bg-danger' : c.state === 'waiting' ? 'bg-faint' : 'bg-ok')} />
            <ChannelIcon channel={c.provider} size={12} />
            {CHANNEL_LABEL[c.provider] ?? c.provider}
            <span className="hidden sm:inline">· {c.state === 'receiving' ? 'receiving' : c.state === 'waiting' ? 'ready' : 'needs attention'}</span>
          </span>
        ))}
      </div>
      {problems.map((c) => (
        <div key={c.id} className="rounded-lg border border-danger/30 bg-danger/5 p-2.5 text-[13px]" role="alert">
          <p className="font-medium text-danger">{c.headline}</p>
          <p className="mt-0.5 text-muted">{c.detail}</p>
          <Link to={to(`apps?manage=${c.id}`)} className="mt-1.5 inline-block font-medium text-brand hover:underline">
            Find out why and fix it
          </Link>
        </div>
      ))}
    </div>
  );
}

type Filter = 'open' | 'human' | 'ai' | 'resolved';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'open', label: 'All open' },
  { value: 'human', label: 'Needs you' },
  { value: 'ai', label: 'AI handling' },
  { value: 'resolved', label: 'Resolved' },
];

function bubbleTitle(m: Message) {
  if (m.sender === 'agent') return `${m.agentName ?? 'AI employee'} (AI)`;
  if (m.sender === 'human') return 'You';
  return '';
}

interface Draft {
  id: string;
  text: string;
  escalate: boolean;
  reason: string | null;
  agentName: string | null;
}

/** Copilot: a drafted reply waits above the box. The person reads it, edits it and sends it. Nothing goes out by itself. */
function CopilotBox({ id, auto, lastIn, usedId, onUse }: { id: string; auto: boolean; lastIn: string; usedId: string | null; onUse: (d: Draft) => void }) {
  const { api, wid } = useWs();
  const invalidate = useInvalidate();
  const q = useWQuery<{ draft: Draft | null; autoSuggest: boolean }>(`/inbox/${id}/draft`);
  const tried = useRef(new Set<string>());
  const make = useAction((force: boolean) => api.post<{ draft: Draft }>(`/inbox/${id}/draft`, { force }), { onSuccess: () => void invalidate(`/inbox/${id}/draft`) });
  const draft = q.data?.draft ?? null;
  useEffect(() => {
    if (!auto || !q.isSuccess || !q.data?.autoSuggest || draft || make.isPending || !lastIn || tried.current.has(`${wid}:${lastIn}`)) return;
    tried.current.add(`${wid}:${lastIn}`);
    make.mutate(false);
  }, [auto, q.isSuccess, q.data?.autoSuggest, draft, lastIn]); // eslint-disable-line react-hooks/exhaustive-deps

  if (make.isPending)
    return (
      <div className="mb-3 rounded-lg border border-line bg-panel2 p-3" aria-live="polite">
        <p className="flex items-center gap-2 text-[13px] font-medium text-muted">
          <Spinner className="size-3.5" /> Writing a reply for you…
        </p>
        <div className="mt-2 space-y-1.5">
          <div className="skeleton h-3 w-11/12 rounded" />
          <div className="skeleton h-3 w-2/3 rounded" />
        </div>
      </div>
    );
  if (!draft)
    return (
      <div className="mb-2">
        <button type="button" className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[13px] font-medium text-brand hover:underline" onClick={() => make.mutate(false)}>
          <Sparkles size={14} aria-hidden /> Suggest a reply
        </button>
      </div>
    );
  return (
    <div className="mb-3 rounded-lg border border-brand/40 bg-brand-tint/40 p-3" role="group" aria-label="Suggested reply">
      <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-brand">
        <Sparkles size={14} aria-hidden /> Suggested reply{draft.agentName ? ` from ${draft.agentName}` : ''}
      </p>
      <p className="mt-1.5 whitespace-pre-wrap text-[14px] leading-relaxed">{draft.text}</p>
      {draft.escalate && <p className="mt-1.5 text-[13px] text-signal-ink">Please check before sending{draft.reason ? `: ${draft.reason}` : '.'}</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" onClick={() => onUse(draft)} disabled={usedId === draft.id}>
          {usedId === draft.id ? 'In the box below' : 'Use this reply'}
        </Button>
        <Button size="sm" loading={make.isPending} onClick={() => make.mutate(true)}>
          Write another
        </Button>
      </div>
    </div>
  );
}

/** "That was not right": say what the reply should have been, and the team follows it from now on. */
function TeachModal({ conversationId, message, onClose }: { conversationId: string; message: Message; onClose: () => void }) {
  const { api } = useWs();
  const [better, setBetter] = useState('');
  const teach = useAction(() => api.post(`/inbox/${conversationId}/messages/${message.id}/teach`, { better: better.trim() }), {
    invalidate: ['/learning'],
    success: 'Learned. Your AI team will answer like this from now on.',
    onSuccess: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="Teach your AI employee"
      description="Write what the reply should have said. Your team turns it into a rule and follows it in every chat from now on. You can switch rules off under Knowledge."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<GraduationCap size={15} />} disabled={better.trim().length < 3} loading={teach.isPending} onClick={() => teach.mutate()}>
            Teach this
          </Button>
        </>
      }
    >
      <p className="mb-3 rounded-md bg-panel2 px-3 py-2 text-[13.5px] text-muted">
        <span className="font-medium text-text">It said:</span> {message.text}
      </p>
      <Field label="What it should have said">
        <Textarea rows={4} value={better} onChange={(e) => setBetter(e.target.value)} maxLength={3000} autoFocus placeholder="Shipping is free above ₹999. Below that it is ₹60." />
      </Field>
    </Modal>
  );
}
function Thread({ id, onBack }: { id: string; onBack: () => void }) {
  const { api, can, wid, to } = useWs();
  const invalidate = useInvalidate();
  const q = useQuery({ queryKey: ['w', wid, `/inbox/${id}`], queryFn: () => api.get<{ conversation: Conversation; messages: Message[] }>(`/inbox/${id}`), refetchInterval: 4000 });
  const [text, setText] = useState('');
  const [draftId, setDraftId] = useState<string | null>(null);
  const [teaching, setTeaching] = useState<Message | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const count = q.data?.messages.length ?? 0;

  useEffect(() => {
    if (q.data?.conversation.unreadCount) void api.post(`/inbox/${id}/read`).then(() => invalidate('/inbox', ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, q.data?.conversation.unreadCount]);
  useEffect(() => {
    void endRef.current?.scrollIntoView({ block: 'end' });
  }, [count, id]);
  useEffect(() => {
    setText('');
    setDraftId(null);
  }, [id]);

  const patch = useAction((b: { handler?: 'ai' | 'human'; status?: 'open' | 'resolved' }) => api.patch(`/inbox/${id}`, b), {
    invalidate: ['/inbox', '/overview', ''],
    success: (_r, b) => (b.handler === 'ai' ? 'The AI will answer new messages here.' : b.handler === 'human' ? 'The AI will stay quiet in this conversation.' : b.status === 'resolved' ? 'Marked as resolved.' : 'Reopened.'),
  });
  // Refresh in every case: a failed attempt also updates the reason shown under the message.
  const resend = useAction((messageId: string) => api.post(`/inbox/${id}/messages/${messageId}/resend`).finally(() => void invalidate('/inbox', '')), {
    success: 'Delivered.',
    invalidate: ['/inbox', '/overview', ''],
  });
  const send = useAction((t: string) => api.post(`/inbox/${id}/reply`, { text: t, draftId: draftId ?? undefined }), {
    invalidate: ['/inbox', '/overview', '/learning', ''],
    onSuccess: () => {
      setText('');
      setDraftId(null);
    },
  });

  if (q.isLoading) return <Loading />;
  if (q.isError) return <Empty title="This conversation is not available">It may have been removed.</Empty>;
  const { conversation: c, messages } = q.data!;
  const name = c.contactName || (atHandle(c.contactHandle) || c.contactExternalId);
  const windowClosed = c.channel === 'instagram' && c.lastInboundAt && Date.now() - new Date(c.lastInboundAt).getTime() > 24 * 3600 * 1000;
  const waWindowClosed = c.channel === 'whatsapp' && c.lastInboundAt && Date.now() - new Date(c.lastInboundAt).getTime() > 24 * 3600 * 1000;

  let lastDay = '';
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-panel px-4 py-3">
        <button className="-ml-1 grid size-8 place-items-center rounded-md text-muted hover:bg-panel2 lg:hidden" onClick={onBack} aria-label="Back to conversations">
          <ArrowLeft size={18} />
        </button>
        <span className="grid size-9 place-items-center rounded-full bg-panel2 text-muted">
          <ChannelIcon channel={c.channel} size={18} />
        </span>
        <div className="min-w-0 flex-1 basis-40">
          <h2 className="flex items-center gap-2 font-sans text-[16px] font-semibold leading-tight">
            <span className="truncate">{name}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              <ChatMarks c={c} />
            </span>
          </h2>
          <p className="truncate text-[13px] text-muted">
            {CHANNEL_LABEL[c.channel] ?? c.channel}
            {c.contactHandle && c.contactName ? ` · ${atHandle(c.contactHandle)}` : ''}
            {c.personId && (
              <>
                {' · '}
                <Link to={to(`people/${c.personId}`)} className="font-medium text-brand hover:underline">
                  See everything about this customer
                </Link>
              </>
            )}
          </p>
        </div>
        {can('member') && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Segmented
              label="Who answers"
              value={c.handler}
              onChange={(v) => patch.mutate({ handler: v })}
              options={[
                { value: 'ai', label: 'AI answers' },
                { value: 'human', label: 'I answer' },
              ]}
            />
            <Button size="sm" icon={<Check size={15} />} onClick={() => patch.mutate({ status: c.status === 'open' ? 'resolved' : 'open' })}>
              {c.status === 'open' ? 'Resolve' : 'Reopen'}
            </Button>
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto bg-bg px-4 py-4" role="log" aria-label="Messages">
        <div className="mx-auto flex max-w-2xl flex-col gap-1.5">
          {c.handler === 'human' && c.status === 'open' && (
            <Notice tone="signal" className="mb-3" title={c.overdue ? `Waiting ${formatWait(c.waitingMinutes)} for you` : 'This conversation is with you'}>
              {c.priorityReason ? `${c.priorityReason}. ` : ''}The AI will not reply here until you hand it back.
            </Notice>
          )}
          {c.routingNote && c.status === 'open' && !(c.handler === 'human') && /^(Nothing answered|The workflow could not|The message arrived|No workflow|The workflow “)/.test(c.routingNote) && (
            <Notice tone="danger" className="mb-3" title="The AI did not answer the last message">
              {c.routingNote}
            </Notice>
          )}
          {c.routingNote && c.handler === 'human' && c.status === 'open' && /^The workflow could not/.test(c.routingNote) && (
            <Notice tone="danger" className="mb-3" title="The AI did not answer the last message">
              {c.routingNote}
            </Notice>
          )}
          {messages.map((m) => {
            const d = dayLabel(m.createdAt);
            const head = d !== lastDay ? ((lastDay = d), <div key={`d-${m.id}`} className="my-3 text-center text-xs text-faint">{d}</div>) : null;
            const mine = m.direction === 'out';
            if (m.sender === 'system')
              return (
                <div key={m.id}>
                  {head}
                  <p className="my-1 text-center text-[13px] text-muted">{m.text}</p>
                </div>
              );
            return (
              <div key={m.id}>
                {head}
                <div className={clsx('flex flex-col', mine ? 'items-end' : 'items-start')}>
                  {mine && <span className="mb-0.5 px-1 text-[12px] text-faint">{bubbleTitle(m)}</span>}
                  <div className={clsx('max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-[14.5px] leading-relaxed', mine ? (m.sender === 'agent' ? 'rounded-br-md bg-brand-tint text-text' : 'rounded-br-md bg-brand text-brand-ink') : 'rounded-bl-md border border-line bg-panel', m.status === 'failed' && 'ring-1 ring-danger')}>{m.text || <span className="italic text-muted">Attachment</span>}</div>
                  <span className="mt-0.5 flex items-center gap-1.5 px-1 text-[11.5px] text-faint">
                    {timeOfDay(m.createdAt)}
                    {m.sender === 'agent' && m.status !== 'failed' && can('member') && (
                      <button type="button" className="inline-flex items-center gap-1 rounded px-1 text-faint underline-offset-2 hover:text-brand hover:underline" onClick={() => setTeaching(m)}>
                        <GraduationCap size={12} aria-hidden /> Not right? Teach
                      </button>
                    )}
                    {m.status === 'failed' && (
                      <span className="flex items-center gap-1.5 text-danger">
                        <CircleAlert size={12} /> Not delivered
                        {can('member') && (
                          <button
                            type="button"
                            disabled={resend.isPending}
                            className="inline-flex items-center gap-1 rounded border border-danger/40 px-1.5 py-0.5 text-[11.5px] font-medium hover:bg-danger/10 disabled:opacity-60"
                            onClick={() => resend.mutate(m.id)}
                          >
                            <RotateCw size={11} aria-hidden className={clsx(resend.isPending && resend.variables === m.id && 'animate-spin')} /> {resend.isPending && resend.variables === m.id ? 'Sending…' : 'Resend'}
                          </button>
                        )}
                      </span>
                    )}
                  </span>
                  {m.status === 'failed' && m.error && <span className="max-w-[85%] px-1 text-[12.5px] text-danger">{m.error}</span>}
                </div>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>
      </div>

      <footer className="border-t border-line bg-panel px-4 py-3">
        {can('member') ? (
          <form
            className="mx-auto max-w-2xl"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) send.mutate(text.trim());
            }}
          >
            <CopilotBox
              id={id}
              auto={c.handler === 'human' && c.status === 'open' && messages.filter((m) => m.sender !== 'system').at(-1)?.direction === 'in'}
              lastIn={messages.filter((m) => m.direction === 'in').at(-1)?.id ?? ''}
              usedId={draftId}
              onUse={(d) => {
                setText(d.text);
                setDraftId(d.id);
              }}
            />
            {(windowClosed || waWindowClosed) && (
              <p className="mb-2 text-[13px] text-signal-ink">
                {windowClosed ? 'Instagram only allows replies within 24 hours of the customer’s last message, so this reply may not be delivered.' : 'WhatsApp only allows free-form replies within 24 hours of the customer’s last message.'}
              </p>
            )}
            <div className="flex items-end gap-2">
              <Textarea
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) {
                    e.preventDefault();
                    send.mutate(text.trim());
                  }
                }}
                placeholder={c.handler === 'ai' ? 'Reply yourself. This takes over from the AI in this conversation.' : 'Write a reply…'}
                aria-label="Your reply"
                className="min-h-[2.75rem] flex-1 resize-none"
              />
              <Button type="submit" variant="primary" icon={<Send size={16} />} loading={send.isPending} disabled={!text.trim()}>
                Send
              </Button>
            </div>
            <p className="mt-1.5 text-xs text-faint">Press Ctrl+Enter to send.</p>
          </form>
        ) : (
          <p className="text-center text-sm text-muted">You can read conversations but not reply.</p>
        )}
      </footer>
      {teaching && <TeachModal conversationId={id} message={teaching} onClose={() => setTeaching(null)} />}
    </div>
  );
}

export default function InboxPage() {
  const { api, to, wid } = useWs();
  const [sp, setSp] = useSearchParams();
  const selected = sp.get('c');
  const [filter, setFilter] = useState<Filter>('open');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (filter === 'resolved') p.set('status', 'resolved');
    else {
      p.set('status', 'open');
      if (filter === 'human') p.set('handler', 'human');
      if (filter === 'ai') p.set('handler', 'ai');
    }
    if (debounced) p.set('q', debounced);
    return p.toString();
  }, [filter, debounced]);

  const list = useQuery({ queryKey: ['w', wid, `/inbox?${params}`], queryFn: () => api.get<{ conversations: Conversation[]; unread: number }>(`/inbox?${params}`), refetchInterval: 5000 });
  const apps = useWQuery<{ connections: { provider: string; status: string }[] }>('/apps');
  const hasChannel = (apps.data?.connections ?? []).some((c) => ['instagram', 'whatsapp', 'telegram', 'gmail'].includes(c.provider));
  const convos = list.data?.conversations ?? [];
  const open = (id: string | null) => {
    const n = new URLSearchParams(sp);
    if (id) n.set('c', id);
    else n.delete('c');
    setSp(n, { replace: false });
  };

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem]">
      <section className={clsx('flex min-h-0 w-full flex-col border-r border-line bg-panel lg:w-[23rem] lg:shrink-0', selected && 'hidden lg:flex')} aria-label="Conversations">
        <div className="space-y-3 border-b border-line p-3.5">
          <div className="flex items-center justify-between">
            <h1 className="text-[1.4rem] font-semibold">Inbox</h1>
            {!!list.data?.unread && <span className="rounded-full bg-brand px-2 py-0.5 text-xs font-semibold text-brand-ink">{list.data.unread} new</span>}
          </div>
          <ChannelStrip />
          <div className="relative">
            <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name or message" className="pl-8" aria-label="Search conversations" />
          </div>
          <div className="-mx-1 flex gap-1 overflow-x-auto px-1">
            {FILTERS.map((f) => (
              <button key={f.value} onClick={() => setFilter(f.value)} aria-pressed={filter === f.value} className={clsx('whitespace-nowrap rounded-full border px-2.5 py-1 text-[13px] transition-colors', filter === f.value ? 'border-brand bg-brand-tint font-medium text-brand' : 'border-line text-muted hover:text-text')}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
          {list.isLoading && (
            <div className="grid place-items-center py-10">
              <Spinner />
            </div>
          )}
          {!list.isLoading && convos.length === 0 && (
            <div className="px-5 py-12 text-center">
              <div className="mx-auto mb-3 grid size-11 place-items-center rounded-full bg-brand-tint text-brand">
                <InboxIcon size={20} />
              </div>
              {debounced ? (
                <p className="text-sm text-muted">No conversations match “{debounced}”.</p>
              ) : !hasChannel ? (
                <>
                  <h3 className="font-semibold">No customer channel connected</h3>
                  <p className="mt-1 text-sm text-muted">Connect Instagram, WhatsApp, Telegram or Gmail and customer messages will land here.</p>
                  <Link to={to('apps')} className="mt-4 inline-flex h-9 items-center rounded-md bg-brand px-3.5 text-sm font-medium text-brand-ink hover:bg-brand-hover">
                    Connect an app
                  </Link>
                </>
              ) : filter === 'human' ? (
                <p className="text-sm text-muted">No one is waiting for you. When an AI employee hands over a customer, it shows up here.</p>
              ) : (
                <>
                  <h3 className="font-semibold">No messages yet</h3>
                  <p className="mt-1 text-sm text-muted">When a customer writes to you, the conversation appears here and your AI employee can answer it.</p>
                </>
              )}
            </div>
          )}
          {convos.map((c) => (
            <ConversationRow key={c.id} c={c} selected={c.id === selected} onClick={() => open(c.id)} />
          ))}
        </div>
      </section>

      <section className={clsx('min-w-0 flex-1', !selected && 'hidden lg:block')} aria-label="Conversation">
        {selected ? (
          <Thread key={selected} id={selected} onBack={() => open(null)} />
        ) : (
          <div className="grid h-full place-items-center bg-bg">
            <Empty art={<ArtInbox />} title="Pick a conversation">
              Choose one from the list to read it, take over from the AI, or send a reply yourself.
            </Empty>
          </div>
        )}
      </section>
    </div>
  );
}
