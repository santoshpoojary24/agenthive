import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CalendarCheck, CheckCircle2, ChevronLeft, ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import { api, errorText } from '../lib/api';
import { applyBrandColor } from '../lib/brand';
import { Button, Field, Input, Loading, Notice, Textarea } from '../ui/kit';

interface Info {
  business: string;
  color: string | null;
  services: { name: string; minutes: number }[];
}
interface Slot {
  start: string;
  end: string;
  label: string;
  date: string;
}
interface Done {
  service: string;
  when: string;
}

const dayLabel = (ymd: string) => new Date(`${ymd}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * The page behind "Use on your website". It needs no sign-in: a visitor picks a service, a day and a time, leaves a name and a way
 * to reach them, and that is all. It is meant to be shown inside the owner's own website, so it tells the page around it how tall it is.
 */
export default function PublicBooking() {
  const { token = '' } = useParams();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [service, setService] = useState('');
  const [from, setFrom] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState<(string | undefined)[]>([]);
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [day, setDay] = useState('');
  const [slot, setSlot] = useState<Slot | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [notes, setNotes] = useState('');
  const [trap, setTrap] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.title = 'Book an appointment';
    api
      .get<Info>(`/public/booking/${token}`)
      .then((i) => {
        setInfo(i);
        setService(i.services[0]?.name ?? '');
        applyBrandColor(i.color);
      })
      .catch((e) => setError(errorText(e)));
    return () => applyBrandColor(null);
  }, [token]);

  useEffect(() => {
    if (!info || !service) return;
    setSlots(null);
    setSlot(null);
    api
      .get<{ slots: Slot[] }>(`/public/booking/${token}/slots?days=7&service=${encodeURIComponent(service)}${from ? `&date=${from}` : ''}`)
      .then((r) => {
        setSlots(r.slots);
        setDay((d) => (r.slots.some((s) => s.date === d) ? d : (r.slots[0]?.date ?? '')));
      })
      .catch((e) => setError(errorText(e)));
  }, [info, service, from, token]);

  // Tell the website this page sits in how tall it is, so there is no inner scrollbar.
  useEffect(() => {
    if (window.parent === window || !root.current) return;
    const send = () => window.parent.postMessage({ type: 'agenthive:height', height: document.documentElement.scrollHeight }, '*');
    const ro = new ResizeObserver(send);
    ro.observe(root.current);
    send();
    return () => ro.disconnect();
  }, [info, slots, done]);

  const days = useMemo(() => [...new Set((slots ?? []).map((s) => s.date))], [slots]);
  const times = useMemo(() => (slots ?? []).filter((s) => s.date === day), [slots, day]);
  const lastDay = days.at(-1);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!slot) return;
    setBusy(true);
    setFormError(null);
    try {
      const r = await api.post<{ booking: Done }>(`/public/booking/${token}/book`, {
        name,
        phone: phone.trim() || null,
        email: email.trim() || null,
        service,
        startAt: slot.start,
        notes: notes.trim() || undefined,
        website: trap,
      });
      setDone({ service: r.booking.service || service, when: r.booking.when || slot.label });
    } catch (err) {
      setFormError(errorText(err));
      // the time may have just been taken: show the current free times again
      setFrom((f) => f);
      api.get<{ slots: Slot[] }>(`/public/booking/${token}/slots?days=7&service=${encodeURIComponent(service)}${from ? `&date=${from}` : ''}`).then((r) => setSlots(r.slots)).catch(() => undefined);
      setSlot(null);
    } finally {
      setBusy(false);
    }
  };

  if (error && !info) {
    return (
      <div ref={root} className="mx-auto max-w-xl p-4">
        <Notice tone="info" title="This booking page is not available">
          The link may have been replaced, or online booking is switched off. Please contact the business directly.
        </Notice>
      </div>
    );
  }
  if (!info) return <Loading />;

  return (
    <div ref={root} className="mx-auto max-w-xl bg-panel p-4 sm:p-5">
      <h1 className="flex items-center gap-2 text-lg font-semibold">
        <CalendarCheck size={20} className="text-brand" />
        Book an appointment with {info.business}
      </h1>

      {done ? (
        <div className="mt-6 text-center" role="status">
          <CheckCircle2 size={40} className="mx-auto text-ok" />
          <p className="mt-3 text-lg font-semibold">You are booked</p>
          <p className="mt-1 text-muted">
            {done.service} · {done.when}
          </p>
          <p className="mt-3 text-sm text-muted">We have your details and will contact you if anything changes. To change or cancel, please contact {info.business}.</p>
        </div>
      ) : (
        <form onSubmit={submit} className="mt-4 space-y-5">
          {info.services.length > 1 && (
            <fieldset>
              <legend className="mb-1.5 text-[13px] font-medium">What would you like?</legend>
              <div className="flex flex-wrap gap-2">
                {info.services.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    aria-pressed={service === s.name}
                    onClick={() => {
                      setService(s.name);
                      setFrom(undefined);
                      setHistory([]);
                    }}
                    className={clsx('rounded-lg border px-3 py-2 text-sm font-medium transition-colors', service === s.name ? 'border-brand bg-brand-tint text-brand' : 'border-line bg-panel hover:bg-panel2')}
                  >
                    {s.name} <span className="font-normal text-muted">· {s.minutes} min</span>
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          <fieldset>
            <legend className="mb-1.5 flex items-center justify-between text-[13px] font-medium">
              <span>Pick a day</span>
              <span className="flex gap-1">
                <Button type="button" size="sm" variant="ghost" aria-label="Earlier days" disabled={!history.length} onClick={() => { setFrom(history.at(-1)); setHistory((h) => h.slice(0, -1)); }} icon={<ChevronLeft size={16} />} />
                <Button type="button" size="sm" variant="ghost" aria-label="Later days" disabled={!lastDay} onClick={() => { setHistory((h) => [...h, from]); setFrom(addDays(lastDay!, 1)); }} icon={<ChevronRight size={16} />} />
              </span>
            </legend>
            {slots === null ? (
              <p className="text-sm text-muted">Looking for free times…</p>
            ) : !days.length ? (
              <p className="text-sm text-muted">No free times in this period. Try later days.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {days.map((d) => (
                  <button key={d} type="button" aria-pressed={day === d} onClick={() => { setDay(d); setSlot(null); }} className={clsx('rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors', day === d ? 'border-brand bg-brand-tint text-brand' : 'border-line bg-panel hover:bg-panel2')}>
                    {dayLabel(d)}
                  </button>
                ))}
              </div>
            )}
          </fieldset>

          {times.length > 0 && (
            <fieldset>
              <legend className="mb-1.5 text-[13px] font-medium">Pick a time</legend>
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                {times.map((t) => (
                  <button key={t.start} type="button" aria-pressed={slot?.start === t.start} onClick={() => setSlot(t)} className={clsx('rounded-lg border px-2 py-1.5 text-sm font-medium tabular-nums transition-colors', slot?.start === t.start ? 'border-brand bg-brand text-white' : 'border-line bg-panel hover:bg-panel2')}>
                    {t.label.split(', ').at(-1)}
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          {slot && (
            <div className="space-y-3 border-t border-line pt-4">
              <p className="text-sm">
                <span className="font-medium">{service}</span> · {slot.label}
              </p>
              <Field label="Your name">
                <Input required maxLength={120} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Phone" optional hint="Include your country code, like +91.">
                  <Input type="tel" inputMode="tel" autoComplete="tel" maxLength={30} value={phone} onChange={(e) => setPhone(e.target.value)} />
                </Field>
                <Field label="Email" optional hint="Give at least a phone or an email.">
                  <Input type="email" autoComplete="email" maxLength={200} value={email} onChange={(e) => setEmail(e.target.value)} />
                </Field>
              </div>
              <Field label="Anything we should know?" optional>
                <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </Field>
              {/* Real people never see this box; bots fill every box they find. */}
              <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
                <label>
                  Leave this empty
                  <input tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} />
                </label>
              </div>
              {formError && <Notice tone="danger">{formError}</Notice>}
              <Button type="submit" variant="primary" loading={busy} disabled={!name.trim() || (!phone.trim() && !email.trim())} className="w-full justify-center">
                Book this time
              </Button>
              <p className="text-xs text-faint">
                We collect your contact details solely on behalf of this business to schedule and remind you about this appointment.{' '}
                <Link to="/privacy" className="text-brand hover:underline">Privacy Policy</Link>
                {' · '}
                <Link to="/terms" className="text-brand hover:underline">Terms</Link>
              </p>
            </div>
          )}
          {!slot && error && <Notice tone="danger">{error}</Notice>}
        </form>
      )}
    </div>
  );
}
