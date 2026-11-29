import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Plus, Trash2 } from 'lucide-react';
import { useWs } from '../../lib/session';
import { DAYS, useFeatures, type Day, type FeatureSettings } from '../../lib/features';
import { useWQuery } from '../../lib/query';
import type { Connection } from '../../lib/types';
import { Button, ErrorState, Field, IconButton, Input, Loading, Notice, Select, Switch, ToggleRow } from '../../ui/kit';
import { Card, ReadOnlyNotice } from './shared';

function FollowupsCard({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { save } = useFeatures();
  const f = settings.followups;
  const agents = useWQuery<{ agents: { id: string; name: string; isManager: boolean }[] }>('/agents');
  const sum = useWQuery<{ sent: number; replied: number; waitingForApproval: number }>('/followups/summary');
  const set = (patch: Partial<FeatureSettings['followups']>) => save.mutate({ followups: patch });
  return (
    <Card
      id="followups"
      title="Sales follow-ups"
      hint="When a customer showed interest and then went quiet, your employee sends one friendly nudge. Never to anyone who said stop, who is marked do not contact, or who was only saying thanks."
    >
      <div className="space-y-4">
        <ToggleRow checked={f.enabled} disabled={!admin || save.isPending} onChange={(v) => set({ enabled: v })} title="Follow up with customers who go quiet" hint="Only for chats your AI is handling." />
        {f.enabled && (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Wait">
                <Select value={String(f.afterHours)} disabled={!admin} onChange={(e) => set({ afterHours: Number(e.target.value) })}>
                  {[2, 4, 8, 12, 20].map((h) => (
                    <option key={h} value={h}>
                      {h} hours
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="At most">
                <Select value={String(f.max)} disabled={!admin} onChange={(e) => set({ max: Number(e.target.value) })}>
                  {[1, 2, 3].map((n) => (
                    <option key={n} value={n}>
                      {n} {n === 1 ? 'nudge' : 'nudges'} per customer
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Written by">
                <Select value={f.agentId ?? ''} disabled={!admin} onChange={(e) => set({ agentId: e.target.value || null })}>
                  <option value="">Whoever was chatting</option>
                  {(agents.data?.agents ?? []).filter((a) => !a.isManager).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Notice tone="info">
              Instagram and WhatsApp only allow a message within 24 hours of the customer’s last one, so nudges stop after that. If your employee needs approval for actions, each nudge waits on the Approvals page first.
            </Notice>
            {sum.data && (sum.data.sent > 0 || sum.data.waitingForApproval > 0) && (
              <p className="text-sm text-muted" aria-live="polite">
                Last 7 days: {sum.data.sent} sent, {sum.data.replied} {sum.data.replied === 1 ? 'customer' : 'customers'} wrote back{sum.data.waitingForApproval ? `, ${sum.data.waitingForApproval} waiting for your approval` : ''}.
              </p>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

type Booking = FeatureSettings['booking'];

function BookingCard({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { to } = useWs();
  const { save } = useFeatures();
  const b = settings.booking;
  const apps = useWQuery<{ connections: Connection[] }>('/apps');
  const calendars = (apps.data?.connections ?? []).filter((c) => c.provider === 'calendar' && c.status === 'connected');
  const [draft, setDraft] = useState<Booking>(b);
  const key = JSON.stringify(b);
  useEffect(() => setDraft(JSON.parse(key)), [key]);
  const changed = JSON.stringify(draft) !== key;
  const set = (patch: Partial<Booking>) => setDraft((d) => ({ ...d, ...patch }));
  const setDay = (day: Day, v: { open: string; close: string } | null) => set({ hours: { ...draft.hours, [day]: v } });
  const servicesOk = draft.services.length > 0 && draft.services.every((s) => s.name.trim() && Number.isInteger(s.minutes) && s.minutes >= 10 && s.minutes <= 480);
  const hoursOk = DAYS.every(({ key: d }) => {
    const h = draft.hours[d];
    return !h || (h.open && h.close && h.close > h.open);
  });
  return (
    <Card
      id="booking"
      title="Booking"
      hint="Customers can ask for an appointment in any chat. Your employee only offers times that are inside your opening hours and not already taken, and books them for you."
      footer={
        admin &&
        b.enabled && (
          <Button variant="primary" loading={save.isPending} disabled={!changed || !servicesOk || !hoursOk} onClick={() => save.mutate({ booking: { ...draft, services: draft.services.map((s) => ({ name: s.name.trim(), minutes: s.minutes })) } })}>
            Save
          </Button>
        )
      }
    >
      <ToggleRow checked={b.enabled} disabled={!admin || save.isPending} onChange={(v) => save.mutate({ booking: { enabled: v } })} title="Let my AI team book appointments" hint="You get a notification for every booking. You can see and cancel them on the Bookings page." />
      {b.enabled && (
        <>
          <div>
            <h3 className="mb-2 text-[15px] font-semibold">What you offer</h3>
            <ul className="space-y-2">
              {draft.services.map((s, i) => (
                <li key={i} className="flex flex-wrap items-end gap-2">
                  <Field label={i === 0 ? 'Service' : undefined} className="min-w-[10rem] flex-1">
                    <Input aria-label={`Service ${i + 1} name`} value={s.name} disabled={!admin} maxLength={60} onChange={(e) => set({ services: draft.services.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
                  </Field>
                  <Field label={i === 0 ? 'Minutes' : undefined}>
                    <Input aria-label={`Service ${i + 1} minutes`} className="w-24" inputMode="numeric" value={String(s.minutes)} disabled={!admin} onChange={(e) => set({ services: draft.services.map((x, j) => (j === i ? { ...x, minutes: Number(e.target.value.replace(/[^\d]/g, '')) || 0 } : x)) })} />
                  </Field>
                  {admin && draft.services.length > 1 && (
                    <IconButton label={`Remove ${s.name || 'service'}`} onClick={() => set({ services: draft.services.filter((_, j) => j !== i) })}>
                      <Trash2 size={16} />
                    </IconButton>
                  )}
                </li>
              ))}
            </ul>
            {admin && draft.services.length < 20 && (
              <Button size="sm" className="mt-2" icon={<Plus size={14} />} onClick={() => set({ services: [...draft.services, { name: '', minutes: 30 }] })}>
                Add a service
              </Button>
            )}
            {!servicesOk && <p className="mt-1.5 text-sm text-danger">Give every service a name and a length from 10 to 480 minutes.</p>}
          </div>

          <div>
            <h3 className="mb-2 text-[15px] font-semibold">Opening hours</h3>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {DAYS.map(({ key: d, label }) => {
                const h = draft.hours[d];
                return (
                  <li key={d} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                    <span className="w-24 text-sm font-medium">{label}</span>
                    <Switch checked={Boolean(h)} disabled={!admin} label={`${label} open`} onChange={(v) => setDay(d, v ? { open: '09:00', close: '18:00' } : null)} />
                    {h ? (
                      <span className="flex items-center gap-2">
                        <Input type="time" aria-label={`${label} opens`} className="w-36" value={h.open} disabled={!admin} onChange={(e) => setDay(d, { ...h, open: e.target.value })} />
                        <span className="text-muted">to</span>
                        <Input type="time" aria-label={`${label} closes`} className="w-36" value={h.close} disabled={!admin} onChange={(e) => setDay(d, { ...h, close: e.target.value })} />
                      </span>
                    ) : (
                      <span className="text-sm text-muted">Closed</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {!hoursOk && <p className="mt-1.5 text-sm text-danger">Closing time must be after opening time.</p>}
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Start times every">
              <Select value={String(draft.slotMinutes)} disabled={!admin} onChange={(e) => set({ slotMinutes: Number(e.target.value) })}>
                {[15, 20, 30, 45, 60, 90, 120].map((m) => (
                  <option key={m} value={m}>
                    {m} minutes
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Gap between appointments">
              <Select value={String(draft.bufferMinutes)} disabled={!admin} onChange={(e) => set({ bufferMinutes: Number(e.target.value) })}>
                {[0, 5, 10, 15, 30, 60].map((m) => (
                  <option key={m} value={m}>
                    {m === 0 ? 'No gap' : `${m} minutes`}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Remind the customer">
              <Select value={String(draft.reminderHours)} disabled={!admin} onChange={(e) => set({ reminderHours: Number(e.target.value) })}>
                <option value="0">Do not remind</option>
                {[2, 4, 12, 24, 48].map((m) => (
                  <option key={m} value={m}>
                    {m} hours before
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <Field label="Google Calendar" hint="Optional. Busy times in your calendar are never offered, and each booking is added to it.">
            <Select value={draft.calendarConnectionId ?? ''} disabled={!admin} onChange={(e) => set({ calendarConnectionId: e.target.value || null })}>
              <option value="">Not connected</option>
              {calendars.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.accountName || c.label}
                </option>
              ))}
            </Select>
            {calendars.length === 0 && (
              <p className="mt-1.5 text-sm text-muted">
                <Link className="underline" to={to('apps')}>
                  Connect Google Calendar
                </Link>{' '}
                in Apps to use this.
              </p>
            )}
          </Field>

          <Notice tone="info">
            Reminders go in the customer’s own chat. Instagram and WhatsApp only allow that within 24 hours of their last message; when they cannot be sent you get a notification instead, so you can call. Reminders also respect your quiet hours and anyone who asked to stop.
          </Notice>
        </>
      )}
    </Card>
  );
}


function QuietCard({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { save } = useFeatures();
  const [start, setStart] = useState(settings.calls.quietStart);
  const [end, setEnd] = useState(settings.calls.quietEnd);
  useEffect(() => {
    setStart(settings.calls.quietStart);
    setEnd(settings.calls.quietEnd);
  }, [settings.calls.quietStart, settings.calls.quietEnd]);
  const changed = start !== settings.calls.quietStart || end !== settings.calls.quietEnd;
  return (
    <Card
      id="quiet"
      title="Quiet hours"
      hint="Your AI team will not send follow-ups, reminders or place calls between these times (in your business time zone). Replies to customers who write to you are never held back."
      footer={
        admin && (
          <Button variant="primary" loading={save.isPending} disabled={!changed || !start || !end} onClick={() => save.mutate({ calls: { quietStart: start, quietEnd: end } })}>
            Save
          </Button>
        )
      }
    >
      <div className="flex flex-wrap items-end gap-4">
        <Field label="From">
          <Input type="time" value={start} disabled={!admin} onChange={(e) => setStart(e.target.value)} className="w-36" />
        </Field>
        <Field label="Until">
          <Input type="time" value={end} disabled={!admin} onChange={(e) => setEnd(e.target.value)} className="w-36" />
        </Field>
      </div>
    </Card>
  );
}

const PHONE_OK = (v: string) => /^\+[1-9]\d{7,14}$/.test(v.replace(/[\s()-]/g, ''));

function HandoffCard({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { to } = useWs();
  const { save } = useFeatures();
  const apps = useWQuery<{ connections: Connection[] }>('/apps');
  const hasPhoneLine = (apps.data?.connections ?? []).some((c) => c.provider === 'twilio' && c.status === 'connected');
  const saved = settings.handoff.phones;
  const [rows, setRows] = useState(saved);
  const key = JSON.stringify(saved);
  useEffect(() => setRows(JSON.parse(key)), [key]);
  const changed = JSON.stringify(rows) !== key;
  const ok = rows.every((r) => r.name.trim() && PHONE_OK(r.number));
  return (
    <Card
      id="handoff"
      title="Hand a caller to a person"
      hint="When a caller asks for a person, or your AI employee cannot help, it says so and rings the people below. They hear who is calling and press 1 to take the call. If nobody picks up, the AI says sorry and you get a notification."
      footer={
        admin && (
          <Button variant="primary" loading={save.isPending} disabled={!changed || !ok} onClick={() => save.mutate({ handoff: { phones: rows.map((r) => ({ name: r.name.trim(), number: r.number.replace(/[\s()-]/g, '') })) } })}>
            Save
          </Button>
        )
      }
    >
      {rows.length === 0 ? <p className="text-sm text-muted">No one added yet, so callers are never passed on. Your AI takes a message instead.</p> : null}
      <ul className="space-y-2">
        {rows.map((r, i) => (
          <li key={i} className="flex flex-wrap items-end gap-2">
            <Field label={i === 0 ? 'Name' : undefined} className="min-w-[8rem] flex-1">
              <Input aria-label={`Person ${i + 1} name`} value={r.name} disabled={!admin} maxLength={60} placeholder="Asha" onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            </Field>
            <Field label={i === 0 ? 'Phone number' : undefined} className="min-w-[11rem] flex-1" error={r.number && !PHONE_OK(r.number) ? 'Start with the country code, like +919876543210.' : undefined}>
              <Input aria-label={`Person ${i + 1} phone number`} inputMode="tel" value={r.number} disabled={!admin} maxLength={30} placeholder="+91 98765 43210" onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, number: e.target.value } : x)))} />
            </Field>
            {admin && (
              <IconButton label={`Remove ${r.name || 'person'}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                <Trash2 size={16} />
              </IconButton>
            )}
          </li>
        ))}
      </ul>
      {admin && rows.length < 5 && (
        <Button size="sm" icon={<Plus size={14} />} onClick={() => setRows([...rows, { name: '', number: '' }])}>
          Add a person
        </Button>
      )}
      {apps.data && !hasPhoneLine && (
        <Notice tone="info">
          This works on a Twilio phone line.{' '}
          <Link className="underline" to={to('apps')}>
            Connect one in Apps
          </Link>{' '}
          first.
        </Notice>
      )}
    </Card>
  );
}

function RecapCard({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { to } = useWs();
  const { save } = useFeatures();
  const apps = useWQuery<{ connections: Connection[] }>('/apps');
  const connected = (p: string) => (apps.data?.connections ?? []).some((c) => c.provider === p && c.status === 'connected');
  const [email, setEmail] = useState(settings.recap.email);
  const [wa, setWa] = useState(settings.recap.whatsapp ? `+${settings.recap.whatsapp}` : '');
  useEffect(() => {
    setEmail(settings.recap.email);
    setWa(settings.recap.whatsapp ? `+${settings.recap.whatsapp}` : '');
  }, [settings.recap.email, settings.recap.whatsapp]);
  const emailOk = email === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const waOk = wa === '' || PHONE_OK(wa.startsWith('+') ? wa : `+${wa}`);
  const changed = email.trim() !== settings.recap.email || wa.replace(/[\s()+-]/g, '') !== settings.recap.whatsapp;
  return (
    <Card
      id="recap"
      title="Call summaries"
      hint="After every phone call you get a short summary: who called, what it was about, any message left for you, and a link to the full call. Leave a box empty to skip it."
      footer={
        admin && (
          <Button variant="primary" loading={save.isPending} disabled={!changed || !emailOk || !waOk} onClick={() => save.mutate({ recap: { email: email.trim(), whatsapp: wa.replace(/[\s()+-]/g, '') } })}>
            Save
          </Button>
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Send to my WhatsApp" hint="Your own number, with the country code." error={waOk ? undefined : 'Write it like +919876543210.'}>
          <Input inputMode="tel" value={wa} disabled={!admin} maxLength={30} placeholder="+91 98765 43210" onChange={(e) => setWa(e.target.value)} />
        </Field>
        <Field label="Send to my email" error={emailOk ? undefined : 'That does not look like an email address.'}>
          <Input type="email" value={email} disabled={!admin} maxLength={200} placeholder="you@yourshop.com" onChange={(e) => setEmail(e.target.value)} />
        </Field>
      </div>
      {apps.data && wa && !connected('whatsapp') && (
        <Notice tone="signal">
          WhatsApp is not connected yet.{' '}
          <Link className="underline" to={to('apps')}>
            Connect it in Apps
          </Link>{' '}
          to get summaries there.
        </Notice>
      )}
      {apps.data && email && !connected('gmail') && (
        <Notice tone="signal">
          Gmail is not connected yet.{' '}
          <Link className="underline" to={to('apps')}>
            Connect it in Apps
          </Link>{' '}
          to get summaries by email.
        </Notice>
      )}
      <Notice tone="info">WhatsApp only delivers to a number that has written to your business number in the last 24 hours. Send your business number a quick “hi” from your phone now and then, or use email as well.</Notice>
    </Card>
  );
}

/** The small "how should my team behave" switches. Each card saves on its own. */
/** Phone settings only make sense with a phone line, so without one they are replaced by a single line of explanation. */
function PhoneCards({ settings, admin }: { settings: FeatureSettings; admin: boolean }) {
  const { to } = useWs();
  const apps = useWQuery<{ connections: Connection[] }>('/apps');
  if (!apps.data) return null;
  const hasPhoneLine = apps.data.connections.some((c) => c.provider === 'twilio' && c.status === 'connected');
  if (!hasPhoneLine) {
    return (
      <p className="px-1 text-sm text-muted">
        Settings for phone calls (passing a caller to a person, call summaries) appear here once you{' '}
        <Link className="underline" to={to('apps')}>
          connect a phone line
        </Link>
        .
      </p>
    );
  }
  return (
    <>
      <HandoffCard settings={settings} admin={admin} />
      <RecapCard settings={settings} admin={admin} />
    </>
  );
}

export function FeaturesTab() {
  const { can } = useWs();
  const { q, settings, save } = useFeatures();
  const admin = can('admin');
  const [slaDraft, setSlaDraft] = useState<string | null>(null);
  const [resumeDraft, setResumeDraft] = useState<string | null>(null);
  useEffect(() => {
    if (settings) {
      setSlaDraft(null);
      setResumeDraft(null);
    }
  }, [settings?.routing.slaMinutes, settings?.routing.aiResumeHours]); // eslint-disable-line react-hooks/exhaustive-deps
  const { hash } = useLocation();
  const ready = Boolean(settings);
  useEffect(() => {
    if (hash && ready) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [hash, ready]);
  if (q.isLoading) return <Loading />;
  if (q.isError || !settings) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const sla = slaDraft ?? String(settings.routing.slaMinutes);
  const slaNum = Number(sla);
  const slaValid = Number.isInteger(slaNum) && slaNum >= 1 && slaNum <= 1440;
  const resume = resumeDraft ?? String(settings.routing.aiResumeHours);
  const resumeNum = Number(resume);
  const resumeValid = resume !== '' && Number.isInteger(resumeNum) && resumeNum >= 0 && resumeNum <= 720;
  const routingChanged = slaNum !== settings.routing.slaMinutes || resumeNum !== settings.routing.aiResumeHours;
  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      <Card
        id="priority"
        title="When a person is needed"
        hint="Chats that need a person are sorted by how urgent they sound, VIPs first."
        footer={
          admin && (
            <Button variant="primary" loading={save.isPending} disabled={!slaValid || !resumeValid || !routingChanged} onClick={() => save.mutate({ routing: { slaMinutes: slaNum, aiResumeHours: resumeNum } })}>
              Save
            </Button>
          )
        }
      >
        <Field label="Remind me after (minutes)" hint="If a customer is still unanswered after this long, you get a reminder. Urgent chats are reminded in half the time." error={slaValid ? undefined : 'Use a whole number from 1 to 1440.'}>
          <Input className="max-w-[10rem]" inputMode="numeric" value={sla} disabled={!admin} onChange={(e) => setSlaDraft(e.target.value.replace(/[^\d]/g, ''))} />
        </Field>
        <Field label="AI takes a chat back after (hours)" hint="After a person answers a chat, the AI stays quiet in it. If the customer writes again after this many quiet hours, the AI answers again. Chats the AI passed to a person stay with them. 0 means never." error={resumeValid ? undefined : 'Use a whole number from 0 to 720.'}>
          <Input className="max-w-[10rem]" inputMode="numeric" value={resume} disabled={!admin} onChange={(e) => setResumeDraft(e.target.value.replace(/[^\d]/g, ''))} />
        </Field>
      </Card>

      <BookingCard settings={settings} admin={admin} />

      <FollowupsCard settings={settings} admin={admin} />

      <Card id="copilot" title="Copilot" hint="When you open a chat that is yours to answer, a drafted reply is waiting. Edit it or send it as it is. Nothing is sent until you do.">
        <ToggleRow checked={settings.copilot.autoSuggest} disabled={!admin || save.isPending} onChange={(v) => save.mutate({ copilot: { autoSuggest: v } })} title="Draft a reply when I open a chat" hint="Uses your knowledge and what your team has learned. You can always ask for a draft by hand." />
      </Card>

      <QuietCard settings={settings} admin={admin} />

      <PhoneCards settings={settings} admin={admin} />
    </div>
  );
}
