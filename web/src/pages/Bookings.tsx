import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarCheck, CalendarPlus, Check, Globe, UserX, X } from 'lucide-react';
import { ShareDialog } from './bookings/ShareDialog';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import { Button, Empty, ErrorState, Field, Input, Loading, Notice, Page, PageHeader, Panel, Pill, SectionTitle, Select, Tabs, Textarea } from '../ui/kit';
import { Modal, useConfirm } from '../ui/overlay';
import { ArtTeam } from '../ui/art';

interface Booking {
  id: string;
  personId: string | null;
  personName: string | null;
  customerName: string;
  customerPhone: string | null;
  service: string;
  startAt: string;
  when: string;
  status: 'booked' | 'cancelled' | 'completed' | 'no_show';
  bookedBy: 'ai' | 'team' | 'website';
  reminder: string | null;
  notes: string | null;
}
interface Resp {
  bookings: Booking[];
  summary: { today: number; upcoming: number };
  enabled: boolean;
  services: { name: string; minutes: number }[];
}
interface Slot {
  start: string;
  label: string;
}

const dayPart = (when: string) => when.split(', ')[0] ?? when;
const timePart = (when: string) => when.split(', ').slice(1).join(', ') || when;
const todayInput = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const STATUS: Record<Booking['status'], { label: string; tone: 'ok' | 'neutral' | 'danger' | 'signal' }> = {
  booked: { label: 'Booked', tone: 'ok' },
  completed: { label: 'Done', tone: 'neutral' },
  cancelled: { label: 'Cancelled', tone: 'danger' },
  no_show: { label: 'No-show', tone: 'signal' },
};

function NewBooking({ services, onClose }: { services: Resp['services']; onClose: () => void }) {
  const { api } = useWs();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [service, setService] = useState(services[0]?.name ?? '');
  const [date, setDate] = useState(todayInput());
  const [slot, setSlot] = useState('');
  const [notes, setNotes] = useState('');
  const slots = useWQuery<{ slots: Slot[]; timezone: string }>(`/bookings/slots?date=${date}&days=1&service=${encodeURIComponent(service)}`, { enabled: Boolean(date && service) });
  const create = useAction(() => api.post('/bookings', { name, phone: phone || null, service, startAt: slot, notes: notes || undefined }), {
    invalidate: ['/bookings', '/people'],
    success: 'Booked.',
    onSuccess: onClose,
  });
  const free = slots.data?.slots ?? [];
  return (
    <Modal
      open
      onClose={onClose}
      title="New booking"
      description="Only times that are free and inside your opening hours are shown."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!name.trim() || !slot} loading={create.isPending} onClick={() => create.mutate()}>
            Book
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Customer name">
            <Input data-autofocus value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </Field>
          <Field label="Phone" optional hint="With country code. Joins their chats and reminders.">
            <Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="+91 98111 22233" maxLength={30} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {services.length > 1 && (
            <Field label="Service">
              <Select
                value={service}
                onChange={(e) => {
                  setService(e.target.value);
                  setSlot('');
                }}
              >
                {services.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name} · {s.minutes} min
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Day">
            <Input
              type="date"
              value={date}
              min={todayInput()}
              onChange={(e) => {
                setDate(e.target.value);
                setSlot('');
              }}
            />
          </Field>
        </div>
        <Field label="Free times">
          {slots.isLoading ? (
            <Loading inline label="Looking at the diary…" />
          ) : free.length === 0 ? (
            <p className="text-sm text-muted">Nothing free on this day. Try another day.</p>
          ) : (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Free times">
              {free.map((s) => (
                <button
                  key={s.start}
                  type="button"
                  aria-pressed={slot === s.start}
                  onClick={() => setSlot(s.start)}
                  className={`min-h-9 rounded-lg border px-3 text-sm transition-colors ${slot === s.start ? 'border-brand bg-brand-tint font-medium text-brand' : 'border-line2 hover:border-brand'}`}
                >
                  {timePart(s.label)}
                </button>
              ))}
            </div>
          )}
          {slots.data?.timezone && <p className="mt-1.5 text-xs text-faint">Times are in {slots.data.timezone.replace('_', ' ')}.</p>}
        </Field>
        <Field label="Note" optional>
          <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
        </Field>
      </div>
    </Modal>
  );
}

function Row({ b, past }: { b: Booking; past: boolean }) {
  const { to, can } = useWs();
  const { api } = useWs();
  const confirm = useConfirm();
  const mark = useAction((status: 'completed' | 'no_show') => api.patch(`/bookings/${b.id}`, { status }), { invalidate: ['/bookings', '/people'], success: 'Updated.' });
  const cancel = useAction(() => api.post(`/bookings/${b.id}/cancel`, {}), { invalidate: ['/bookings', '/people'], success: 'Booking cancelled.' });
  const st = STATUS[b.status];
  const canAct = can('member') && b.status === 'booked';
  const name = b.customerName;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <div className="w-24 shrink-0">
        <div className="text-[15px] font-semibold tabular-nums">{past ? dayPart(b.when) : timePart(b.when)}</div>
        {past && <div className="text-xs text-muted">{timePart(b.when)}</div>}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {b.personId ? (
            <Link to={to(`people/${b.personId}`)} className="truncate text-[14.5px] font-medium hover:underline">
              {name}
            </Link>
          ) : (
            <span className="truncate text-[14.5px] font-medium">{name}</span>
          )}
          <Pill tone={st.tone}>{st.label}</Pill>
          {b.bookedBy === 'ai' && <Pill tone="brand">Booked by AI</Pill>}
          {b.bookedBy === 'website' && <Pill tone="neutral">From your website</Pill>}
        </div>
        <div className="mt-0.5 text-[13px] text-muted">
          {b.service}
          {b.customerPhone ? ` · +${b.customerPhone}` : ''}
          {b.notes ? ` · ${b.notes}` : ''}
        </div>
      </div>
      {canAct && (
        <div className="flex flex-wrap items-center gap-2">
          {past && (
            <>
              <Button size="sm" icon={<Check size={14} />} loading={mark.isPending} onClick={() => mark.mutate('completed')}>
                Came
              </Button>
              <Button size="sm" icon={<UserX size={14} />} loading={mark.isPending} onClick={() => mark.mutate('no_show')}>
                No-show
              </Button>
            </>
          )}
          {!past && (
            <Button
              size="sm"
              icon={<X size={14} />}
              loading={cancel.isPending}
              onClick={async () => {
                if (await confirm({ title: `Cancel ${name}’s booking?`, body: `${b.service} on ${b.when}. The time becomes free again. We do not message the customer, so let them know yourself if needed.`, confirm: 'Cancel booking', danger: true })) cancel.mutate();
              }}
            >
              Cancel
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

export default function Bookings() {
  const { to, can } = useWs();
  const [tab, setTab] = useState<'upcoming' | 'past'>('upcoming');
  const [adding, setAdding] = useState(false);
  const [sharing, setSharing] = useState(false);
  const q = useWQuery<Resp>(`/bookings?range=${tab}`);
  const days = useMemo(() => {
    const out: { day: string; items: Booking[] }[] = [];
    for (const b of q.data?.bookings ?? []) {
      const d = dayPart(b.when);
      const last = out[out.length - 1];
      if (last && last.day === d) last.items.push(b);
      else out.push({ day: d, items: [b] });
    }
    return out;
  }, [q.data]);

  if (q.isLoading) return <Page><Loading /></Page>;
  if (q.isError || !q.data) return <Page><ErrorState error={q.error} retry={() => q.refetch()} /></Page>;
  const d = q.data;

  if (!d.enabled && d.bookings.length === 0) {
    return (
      <Page>
        <PageHeader title="Bookings" subtitle="Let your AI team book appointments in the chat, only at times that are really free." />
        <Panel>
          <Empty
            art={<ArtTeam />}
            title="Booking is switched off"
            action={
              can('admin') && (
                <Link to={to('settings/features#booking')}>
                  <Button variant="primary">Turn on booking</Button>
                </Link>
              )
            }
          >
            Set your opening hours and services once. Then customers can ask for an appointment on Instagram, WhatsApp or Telegram and your employee books it, moves it or cancels it.
          </Empty>
        </Panel>
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        title="Bookings"
        subtitle={d.summary.upcoming ? `${d.summary.today} today · ${d.summary.upcoming} coming up` : 'Nothing booked yet.'}
        actions={
          <>
            {can('admin') && (
              <Button variant="secondary" icon={<Globe size={16} />} onClick={() => setSharing(true)}>
                Use on your website
              </Button>
            )}
            {can('member') && d.enabled && (
              <Button variant="primary" icon={<CalendarPlus size={16} />} onClick={() => setAdding(true)}>
                New booking
              </Button>
            )}
          </>
        }
      />
      {!d.enabled && (
        <Notice tone="info" title="Booking is switched off" className="mb-4">
          Your AI team will not book new appointments until you turn it back on in Settings → Features.
        </Notice>
      )}
      <div className="mb-4">
        <Tabs<'upcoming' | 'past'>
          label="Bookings"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'upcoming', label: 'Coming up' },
            { value: 'past', label: 'Past and cancelled' },
          ]}
        />
      </div>
      {d.bookings.length === 0 ? (
        <Panel>
          <Empty icon={<CalendarCheck size={20} />} title={tab === 'upcoming' ? 'No appointments coming up' : 'Nothing here yet'}>
            {tab === 'upcoming' ? 'When a customer books, it shows up here and you get a notification.' : 'Finished, cancelled and missed appointments are kept here.'}
          </Empty>
        </Panel>
      ) : tab === 'upcoming' ? (
        <div className="space-y-5">
          {days.map((g) => (
            <section key={g.day}>
              <SectionTitle count={g.items.length}>{g.day}</SectionTitle>
              <Panel pad={false}>
                <ul className="divide-y divide-line">
                  {g.items.map((b) => (
                    <Row key={b.id} b={b} past={false} />
                  ))}
                </ul>
              </Panel>
            </section>
          ))}
        </div>
      ) : (
        <Panel pad={false}>
          <ul className="divide-y divide-line">
            {d.bookings.map((b) => (
              <Row key={b.id} b={b} past />
            ))}
          </ul>
        </Panel>
      )}
      {adding && <NewBooking services={d.services} onClose={() => setAdding(false)} />}
      {sharing && <ShareDialog onClose={() => setSharing(false)} />}
    </Page>
  );
}
