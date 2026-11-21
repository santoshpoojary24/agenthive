import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Ban, CalendarClock, Merge, MessageSquare, Phone, Search, Star, Users } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import type { Person } from '../lib/types';
import { CHANNEL_LABEL, dateTime, timeAgo } from '../lib/format';
import { Button, Empty, ErrorState, Field, Input, Loading, Notice, Page, PageHeader, Panel, Pill, SectionTitle, Segmented, Select, Textarea, ToggleRow } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { ChannelIcon, PersonBadge } from '../ui/badge';
import { ArtTeam } from '../ui/art';

type Filter = 'all' | 'vip' | 'blocked';

function PersonRow({ p }: { p: Person }) {
  const { to } = useWs();
  return (
    <li>
      <Link to={to(`people/${p.id}`)} className="row-hover flex items-center gap-3 px-4 py-3">
        <PersonBadge name={p.name} size={36} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[14.5px] font-medium">{p.name}</span>
            {p.vip && (
              <Pill tone="signal">
                <Star size={11} aria-hidden /> VIP
              </Pill>
            )}
            {p.doNotContact && (
              <Pill tone="danger">
                <Ban size={11} aria-hidden /> Do not contact
              </Pill>
            )}
            {p.tags.slice(0, 3).map((t) => (
              <Pill key={t}>{t}</Pill>
            ))}
          </span>
          <span className="mt-0.5 flex items-center gap-2 text-[13px] text-muted">
            <span className="flex items-center gap-1">
              {(p.channels ?? []).map((c) => (
                <ChannelIcon key={c} channel={c} size={13} />
              ))}
            </span>
            <span className="truncate">{p.phone ? `+${p.phone}` : p.email ?? 'No phone or email yet'}</span>
          </span>
        </span>
        <span className="shrink-0 text-xs text-faint">{p.lastActivity ? timeAgo(p.lastActivity) : ''}</span>
      </Link>
    </li>
  );
}

function Suggestions() {
  const { api, can } = useWs();
  const q = useWQuery<{ suggestions: { name: string; people: { id: string; channels: string[] }[] }[] }>('/people/suggestions');
  const merge = useAction((v: { into: string; from: string }) => api.post(`/people/${v.into}/merge`, { fromId: v.from }), { invalidate: ['/people'], success: 'Merged into one profile.' });
  const list = q.data?.suggestions ?? [];
  if (!list.length || !can('admin')) return null;
  return (
    <Notice tone="info" title="These might be the same person">
      <ul className="mt-1 space-y-2">
        {list.slice(0, 3).map((s) => (
          <li key={s.people.map((p) => p.id).join('-')} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">{s.name}</span>
            <span className="text-muted">is on {s.people.map((p) => p.channels.map((c) => CHANNEL_LABEL[c] ?? c).join('/') || 'one app').join(' and ')}</span>
            {s.people.length === 2 && (
              <Button size="sm" icon={<Merge size={14} />} loading={merge.isPending} onClick={() => merge.mutate({ into: s.people[0]!.id, from: s.people[1]!.id })}>
                They are the same, merge
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

export default function People() {
  const { personId } = useParams();
  if (personId) return <PersonPage id={personId} />;
  return <PeopleList />;
}

function PeopleList() {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const res = useWQuery<{ people: Person[] }>(`/people?limit=300${debounced ? `&q=${encodeURIComponent(debounced)}` : ''}`);
  const shown = useMemo(() => (res.data?.people ?? []).filter((p) => (filter === 'vip' ? p.vip : filter === 'blocked' ? p.doNotContact : true)), [res.data, filter]);
  return (
    <Page narrow>
      <PageHeader title="Customers" subtitle="One profile per customer, even when they message you on Instagram, WhatsApp and Telegram, or call." />
      <div className="space-y-4">
        <Suggestions />
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[14rem] flex-1">
            <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
            <Input className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, phone or note" aria-label="Search customers" />
          </div>
          <Segmented
            label="Show"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'Everyone' },
              { value: 'vip', label: 'VIP' },
              { value: 'blocked', label: 'Do not contact' },
            ]}
          />
        </div>
        {res.isLoading ? (
          <Loading />
        ) : res.isError ? (
          <ErrorState error={res.error} retry={() => res.refetch()} />
        ) : shown.length === 0 ? (
          <Panel pad={false}>
            <Empty art={<ArtTeam />} icon={<Users size={20} />} title={debounced || filter !== 'all' ? 'No one matches' : 'No customers yet'}>
              {debounced || filter !== 'all' ? 'Try a different search.' : 'The first time someone messages or calls, their profile appears here.'}
            </Empty>
          </Panel>
        ) : (
          <Panel pad={false}>
            <ul className="divide-y divide-line">
              {shown.map((p) => (
                <PersonRow key={p.id} p={p} />
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </Page>
  );
}

interface Detail {
  person: Person;
  contacts: { id: string; channel: string; externalId: string; handle: string | null; name: string | null }[];
  conversations: { id: string; channel: string; status: string; handler: string; lastMessageAt: string; lastPreview: string; priority: number }[];
  calls: { id: string; channel: string; direction: string; status: string; startedAt: string; durationSec: number; summary: string | null }[];
  bookings: { id: string; service: string; startAt: string; endAt: string; status: string }[];
}

function PersonPage({ id }: { id: string }) {
  const { api, can, to } = useWs();
  const q = useWQuery<Detail>(`/people/${id}`);
  const member = can('member');
  const [form, setForm] = useState({ name: '', phone: '', email: '', notes: '', tags: '' });
  const [merging, setMerging] = useState(false);
  const p = q.data?.person;
  useEffect(() => {
    if (p) setForm({ name: p.name, phone: p.phone ? `+${p.phone}` : '', email: p.email ?? '', notes: p.notes, tags: p.tags.join(', ') });
  }, [p?.id, p?.name, p?.phone, p?.email, p?.notes, p?.tags.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useAction(
    (extra: Record<string, unknown> = {}) =>
      api.patch(`/people/${id}`, { name: form.name, phone: form.phone.trim() || null, email: form.email.trim() || null, notes: form.notes, tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean), ...extra }),
    { invalidate: ['/people', '/inbox'], success: 'Saved.' },
  );
  if (q.isLoading) return <Page narrow><Loading variant="detail" /></Page>;
  if (q.isError || !q.data || !p) return <Page narrow><ErrorState error={q.error} retry={() => q.refetch()} /></Page>;
  const d = q.data;
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  return (
    <Page narrow>
      <PageHeader
        back={
          <Link to={to('people')} className="mb-2 inline-flex items-center gap-1 text-sm text-muted hover:text-text">
            <ArrowLeft size={14} aria-hidden /> All customers
          </Link>
        }
        title={
          <span className="flex flex-wrap items-center gap-3">
            {p.name}
            {p.vip && <Pill tone="signal"><Star size={11} aria-hidden /> VIP</Pill>}
            {p.doNotContact && <Pill tone="danger"><Ban size={11} aria-hidden /> Do not contact</Pill>}
          </span>
        }
        subtitle={d.contacts.length ? `Reaches you on ${[...new Set(d.contacts.map((c) => CHANNEL_LABEL[c.channel] ?? c.channel))].join(', ')}.` : undefined}
        actions={can('admin') && <Button icon={<Merge size={15} />} onClick={() => setMerging(true)}>Merge with another</Button>}
      />
      <div className="space-y-6">
        <Panel>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (member) save.mutate({});
            }}
          >
            <fieldset disabled={!member} className="m-0 min-w-0 space-y-4 border-0 p-0">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  <Input value={form.name} onChange={set('name')} maxLength={120} required />
                </Field>
                <Field label="Phone" hint="With country code. Used to join WhatsApp, calls and bookings.">
                  <Input value={form.phone} onChange={set('phone')} inputMode="tel" placeholder="+91 98111 22233" />
                </Field>
                <Field label="Email" optional>
                  <Input type="email" value={form.email} onChange={set('email')} maxLength={200} />
                </Field>
                <Field label="Tags" hint="Separate with commas, for example regular, wholesale." optional>
                  <Input value={form.tags} onChange={set('tags')} maxLength={300} />
                </Field>
              </div>
              <Field label="Notes" hint="Your AI employees read these before they answer this customer." optional>
                <Textarea rows={4} value={form.notes} onChange={set('notes')} maxLength={4000} placeholder="Allergic to nuts. Prefers messages in the evening." />
              </Field>
              <div className="space-y-4 border-t border-line pt-4">
                <ToggleRow checked={p.vip} onChange={(v) => save.mutate({ vip: v })} title="VIP customer" hint="Their chats move to the top of your inbox." />
                <ToggleRow checked={p.doNotContact} onChange={(v) => save.mutate({ doNotContact: v })} title="Do not contact" hint="No follow-ups, reminders or calls from your AI team. They can still write to you." />
              </div>
            </fieldset>
            {member && (
              <div className="flex justify-end">
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save
                </Button>
              </div>
            )}
          </form>
        </Panel>

        <section>
          <SectionTitle count={d.conversations.length}>Conversations</SectionTitle>
          {d.conversations.length === 0 ? (
            <p className="text-sm text-muted">No messages yet.</p>
          ) : (
            <Panel pad={false}>
              <ul className="divide-y divide-line">
                {d.conversations.map((c) => (
                  <li key={c.id}>
                    <Link to={to(`inbox?c=${c.id}`)} className="row-hover flex items-center gap-3 px-4 py-3">
                      <ChannelIcon channel={c.channel} size={18} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px]">{c.lastPreview || 'No messages yet'}</span>
                        <span className="text-xs text-faint">
                          {c.status === 'resolved' ? 'Resolved' : c.handler === 'human' ? 'With you' : 'AI handling'} · {timeAgo(c.lastMessageAt)}
                        </span>
                      </span>
                      <MessageSquare size={15} className="text-faint" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </section>

        {d.calls.length > 0 && (
          <section>
            <SectionTitle count={d.calls.length}>Calls</SectionTitle>
            <Panel pad={false}>
              <ul className="divide-y divide-line">
                {d.calls.map((c) => (
                  <li key={c.id}>
                    <Link to={to(`calls?open=${c.id}`)} className="row-hover flex items-center gap-3 px-4 py-3">
                      <Phone size={16} className="text-muted" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px]">{c.summary ?? (c.direction === 'outbound' ? 'Call we made' : 'Call from them')}</span>
                        <span className="text-xs text-faint">{dateTime(c.startedAt)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          </section>
        )}

        {d.bookings.length > 0 && (
          <section>
            <SectionTitle count={d.bookings.length}>Bookings</SectionTitle>
            <Panel pad={false}>
              <ul className="divide-y divide-line">
                {d.bookings.map((b) => (
                  <li key={b.id} className="flex items-center gap-3 px-4 py-3">
                    <CalendarClock size={16} className="text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 text-[14px]">
                      {b.service} · {dateTime(b.startAt)}
                    </span>
                    <Pill tone={b.status === 'booked' ? 'ok' : 'neutral'}>{b.status}</Pill>
                  </li>
                ))}
              </ul>
            </Panel>
          </section>
        )}
      </div>
      {merging && <MergeModal id={id} onClose={() => setMerging(false)} onDone={() => setMerging(false)} />}
    </Page>
  );
}

function MergeModal({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const { api } = useWs();
  const all = useWQuery<{ people: Person[] }>('/people?limit=300');
  const [from, setFrom] = useState('');
  const merge = useAction(() => api.post(`/people/${id}/merge`, { fromId: from }), { invalidate: ['/people', '/inbox'], success: 'Merged into one profile.', onSuccess: onDone });
  const others = (all.data?.people ?? []).filter((p) => p.id !== id);
  return (
    <Modal
      open
      onClose={onClose}
      title="Merge with another profile"
      description="Everything from the other profile (chats, calls, notes, tags) moves onto this one, and the other profile is removed."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!from} loading={merge.isPending} onClick={() => merge.mutate()}>
            Merge
          </Button>
        </>
      }
    >
      <Field label="The same customer, under another profile">
        <Select value={from} onChange={(e) => setFrom(e.target.value)}>
          <option value="">Choose…</option>
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.phone ? ` (+${p.phone})` : ''}
            </option>
          ))}
        </Select>
      </Field>
    </Modal>
  );
}
