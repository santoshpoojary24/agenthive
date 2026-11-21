import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useSearchParams } from 'react-router-dom';
import { Clock, MessageSquareText, Phone, PhoneCall, PhoneIncoming, PhoneMissed, PhoneOff, PhoneOutgoing, Globe } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import { CHANNEL_NAME, clock, type VoiceCall, type VoiceOverview } from '../lib/voice';
import { dateTime, money, timeAgo } from '../lib/format';
import { Button, Empty, ErrorState, Field, Input, Notice, Page, PageHeader, Pill, Segmented, Select, Skeleton, Textarea } from '../ui/kit';
import { Modal, Sheet } from '../ui/overlay';
import { StaffBadge } from '../ui/badge';
import { ArtCall } from '../ui/art';

const STATUS: Record<VoiceCall['status'], { label: string; tone: 'ok' | 'danger' | 'signal' | 'info' | 'neutral' }> = {
  completed: { label: 'Answered', tone: 'ok' },
  in_progress: { label: 'Live now', tone: 'info' },
  ringing: { label: 'Ringing', tone: 'signal' },
  missed: { label: 'Missed', tone: 'signal' },
  failed: { label: 'Failed', tone: 'danger' },
};

function Direction({ c }: { c: VoiceCall }) {
  const Icon = c.channel === 'web' ? Globe : c.status === 'missed' ? PhoneMissed : c.status === 'failed' ? PhoneOff : c.direction === 'outbound' ? PhoneOutgoing : PhoneIncoming;
  return (
    <span className={clsx('grid size-9 shrink-0 place-items-center rounded-full', c.status === 'missed' ? 'bg-signal-tint text-signal-ink' : c.status === 'failed' ? 'bg-danger-tint text-danger' : 'bg-brand-tint text-brand')} aria-hidden>
      <Icon size={17} />
    </span>
  );
}

const who = (c: VoiceCall) => (c.channel === 'web' ? 'Test call from this website' : c.direction === 'outbound' ? `Call to ${c.to ?? 'a customer'}` : c.from ? `Call from ${c.from}` : 'Call');

function CallRow({ c, onOpen }: { c: VoiceCall; onOpen: () => void }) {
  const s = STATUS[c.status];
  return (
    <li>
      <button type="button" onClick={onOpen} className="row-hover flex w-full items-start gap-3.5 px-4 py-3.5 text-left transition-colors">
        <Direction c={c} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[14.5px] font-medium">{who(c)}</span>
            <Pill tone={s.tone} dot={c.live}>
              {s.label}
            </Pill>
            {c.messages > 0 && (
              <Pill tone="brand">
                <MessageSquareText size={12} aria-hidden /> {c.messages} {c.messages === 1 ? 'message' : 'messages'}
              </Pill>
            )}
          </div>
          <p className="mt-0.5 truncate text-[13px] text-muted">{c.summary ?? (c.status === 'missed' || c.status === 'failed' ? c.endReason : c.live ? 'In conversation right now…' : 'No summary yet')}</p>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-faint">
            <span>{c.agentName ?? 'AI employee'}</span>
            <span>{CHANNEL_NAME[c.channel]}</span>
            {c.durationSec > 0 && (
              <span className="inline-flex items-center gap-1">
                <Clock size={11} aria-hidden /> {clock(c.durationSec)}
              </span>
            )}
          </p>
        </div>
        <time className="shrink-0 pt-0.5 text-[12px] text-faint" dateTime={c.startedAt} title={dateTime(c.startedAt)}>
          {timeAgo(c.startedAt)}
        </time>
      </button>
    </li>
  );
}

function CallSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { api, can } = useWs();
  const q = useWQuery<{ call: VoiceCall }>(`/voice/calls/${id}`, { poll: 3000 });
  const hang = useAction(() => api.post(`/voice/calls/${id}/hangup`), { invalidate: ['/voice'], success: 'Hung up.' });
  const c = q.data?.call;
  return (
    <Sheet open onClose={onClose} title={c ? who(c) : 'Call'} width="max-w-lg">
      {q.isLoading || !c ? (
        <div className="space-y-4 p-5" aria-busy>
          <Skeleton className="h-6 w-1/2" />
          <Skeleton className="h-20" />
          <Skeleton className="h-40" />
        </div>
      ) : (
        <div className="space-y-6 p-5">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone={STATUS[c.status].tone} dot={c.live}>
              {STATUS[c.status].label}
            </Pill>
            <Pill>{CHANNEL_NAME[c.channel]}</Pill>
            <span className="text-[13px] text-muted">
              {dateTime(c.startedAt)}
              {c.durationSec > 0 && ` · ${clock(c.durationSec)}`} · {c.agentName ?? 'AI employee'}
            </span>
            {c.live && can('admin') && (
              <Button size="sm" variant="danger" className="ml-auto" icon={<PhoneOff size={14} />} loading={hang.isPending} onClick={() => hang.mutate()}>
                Hang up
              </Button>
            )}
          </div>
          {c.summary && (
            <section>
              <h3 className="mb-1.5 text-[13px] font-semibold uppercase tracking-wide text-faint">Summary</h3>
              <p className="text-[14.5px] leading-relaxed">{c.summary}</p>
            </section>
          )}
          {c.endReason && c.status !== 'completed' && (
            <Notice tone={c.status === 'failed' ? 'danger' : 'signal'} title={c.status === 'missed' ? 'Not answered' : 'The call did not work'}>
              {c.endReason}
            </Notice>
          )}
          {c.handoff && (
            <Notice
              tone={c.handoff.result === 'answered' ? 'ok' : c.handoff.result === 'ringing' ? 'info' : 'signal'}
              title={c.handoff.result === 'answered' ? `Passed to ${c.transferredTo ?? 'your team'}` : c.handoff.result === 'ringing' ? 'Being passed to a person' : c.handoff.result === 'no_numbers' ? 'Nobody to pass the call to' : c.handoff.result === 'failed' ? 'The call could not be passed on' : 'Nobody picked up'}
            >
              {c.handoff.summary || c.handoff.reason || 'The caller asked for a person.'}
              {c.handoff.result === 'nobody_answered' || c.handoff.result === 'failed' || c.handoff.result === 'no_numbers' ? ' Please call them back.' : ''}
            </Notice>
          )}
          {(c.notes ?? []).filter((n) => n.kind === 'purpose').map((n, i) => (
            <Notice key={i} tone="info" title="Reason for the call">
              {n.kind === 'purpose' && n.text}
            </Notice>
          ))}
          {(c.notes ?? []).filter((n) => n.kind === 'message').map((n, i) =>
            n.kind === 'message' ? (
              <div key={i} className={clsx('rounded-lg border p-3.5', n.urgency === 'urgent' ? 'border-signal bg-signal-tint' : 'border-line bg-panel2')}>
                <p className="text-[12px] font-semibold uppercase tracking-wide text-faint">{n.urgency === 'urgent' ? 'Urgent message' : 'Message for the team'}</p>
                <p className="mt-1 text-[14.5px]">{n.message}</p>
                <p className="mt-1.5 text-[13px] text-muted">
                  {n.callerName} · call back {n.callbackNumber}
                </p>
              </div>
            ) : null,
          )}
          <section>
            <h3 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-faint">Transcript</h3>
            {(c.transcript ?? []).length === 0 ? (
              <p className="text-[13.5px] text-muted">{c.live ? 'The transcript appears when the call ends.' : 'Nothing was said on this call.'}</p>
            ) : (
              <div className="space-y-2">
                {c.transcript!.map((t, i) => (
                  <div key={i} className={clsx('flex', t.role === 'caller' ? 'justify-end' : 'justify-start')}>
                    <p className={clsx('max-w-[88%] rounded-2xl px-3.5 py-2 text-[14px] leading-snug', t.role === 'caller' ? 'bg-brand text-white' : 'bg-panel2')}>
                      <span className="mb-0.5 block text-[11px] font-medium opacity-70">{t.role === 'caller' ? 'Caller' : c.agentName ?? 'AI'}</span>
                      {t.text}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>
          {c.recap && (c.recap.email || c.recap.whatsapp) && (
            <p className="text-[13px] text-muted">
              Summary sent to you:
              {c.recap.whatsapp && <> WhatsApp {c.recap.whatsapp === 'sent' ? 'sent' : `not sent (${c.recap.whatsapp})`}.</>}
              {c.recap.email && <> Email {c.recap.email === 'sent' ? 'sent' : `not sent (${c.recap.email})`}.</>}
            </p>
          )}
          <p className="text-[12px] text-faint">
            AI cost {money(c.costUsd)}
            {c.endReason && c.status === 'completed' ? ` · Ended: ${c.endReason}` : ''}
          </p>
        </div>
      )}
    </Sheet>
  );
}

function DialModal({ ov, onClose }: { ov: VoiceOverview; onClose: () => void }) {
  const { api } = useWs();
  const lines = ov.lines.filter((l) => l.canDial);
  const [lineId, setLineId] = useState(lines[0]?.id ?? '');
  const line = lines.find((l) => l.id === lineId);
  const [agentId, setAgentId] = useState(line?.agentId ?? ov.agents.find((a) => a.enabled)?.id ?? '');
  const [to, setTo] = useState('');
  const [purpose, setPurpose] = useState('');
  const call = useAction(() => api.post(`/voice/lines/${lineId}/call`, { to, agentId: agentId || undefined, purpose: purpose || undefined }), {
    invalidate: ['/voice'],
    success: 'Calling now. The call appears below when it connects.',
    onSuccess: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="Call someone"
      description="An AI employee phones the number and talks with them. Only call people who expect to hear from you."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<PhoneCall size={16} />} loading={call.isPending} disabled={!lineId || !agentId || to.replace(/\D/g, '').length < 8} onClick={() => call.mutate()}>
            Place the call
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Call from">
          <Select value={lineId} onChange={(e) => setLineId(e.target.value)}>
            {lines.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
                {l.number ? ` (${l.number})` : ''}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Who calls">
          <Select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">Choose an AI employee</option>
            {ov.agents.filter((a) => a.status !== 'paused').map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.title}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Phone number" hint="With the country code, like +919876543210.">
          <Input value={to} onChange={(e) => setTo(e.target.value)} inputMode="tel" placeholder="+91 98765 43210" autoFocus />
        </Field>
        <Field label="Why are they calling?" optional hint="Tell the employee what the call is about.">
          <Textarea rows={3} value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={500} placeholder="Let Ravi know his order shipped today and ask if he needs anything else." />
        </Field>
      </div>
    </Modal>
  );
}

export default function Calls() {
  const { can, to } = useWs();
  const [sp, setSp] = useSearchParams();
  const [filter, setFilter] = useState<'all' | 'answered' | 'attention'>('all');
  const [dial, setDial] = useState(false);
  const q = useWQuery<{ calls: VoiceCall[] }>('/voice/calls?limit=100', { poll: 5000 });
  const ov = useWQuery<VoiceOverview>('/voice/overview');
  const open = sp.get('open');
  useEffect(() => {
    document.title = 'Calls · AgentHive';
  }, []);
  const calls = q.data?.calls ?? [];
  const shown = useMemo(() => calls.filter((c) => (filter === 'all' ? true : filter === 'answered' ? c.status === 'completed' || c.status === 'in_progress' : c.status === 'missed' || c.status === 'failed' || c.messages > 0)), [calls, filter]);
  const canDial = can('admin') && (ov.data?.lines.some((l) => l.canDial) ?? false);
  const setOpen = (id: string | null) => {
    const n = new URLSearchParams(sp);
    if (id) n.set('open', id);
    else n.delete('open');
    setSp(n, { replace: true });
  };

  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  return (
    <Page narrow>
      <PageHeader
        title="Calls"
        subtitle="Every call your AI team took or made, with a transcript, a summary and any message left for you."
        actions={
          canDial ? (
            <Button variant="primary" icon={<PhoneCall size={16} />} onClick={() => setDial(true)}>
              Call someone
            </Button>
          ) : undefined
        }
      />
      <Segmented<'all' | 'answered' | 'attention'>
        label="Filter calls"
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: 'All' },
          { value: 'answered', label: 'Answered' },
          { value: 'attention', label: 'Needs a look' },
        ]}
      />
      <div className="mt-4 overflow-hidden rounded-xl border border-line bg-panel">
        {q.isLoading ? (
          <ul className="divide-y divide-line" aria-busy>
            {[0, 1, 2, 3].map((i) => (
              <li key={i} className="flex gap-3.5 px-4 py-4">
                <Skeleton className="size-9 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-1/3" />
                  <Skeleton className="h-3.5 w-2/3" />
                </div>
              </li>
            ))}
          </ul>
        ) : shown.length === 0 ? (
          <Empty art={<ArtCall />} title={calls.length === 0 ? 'No calls yet' : 'Nothing here'}>
            {calls.length === 0 ? (
              <>
                Open a team member’s <a className="font-medium text-brand hover:underline" href={to('team')}>Voice tab</a> and press “Start a call” to talk to them from this browser, or connect a phone line in Apps so customers can ring them.
              </>
            ) : (
              'No call matches this filter.'
            )}
          </Empty>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map((c) => (
              <CallRow key={c.id} c={c} onOpen={() => setOpen(c.id)} />
            ))}
          </ul>
        )}
      </div>
      {open && <CallSheet id={open} onClose={() => setOpen(null)} />}
      {dial && ov.data && <DialModal ov={ov.data} onClose={() => setDial(false)} />}
    </Page>
  );
}
