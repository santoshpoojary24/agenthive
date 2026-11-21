import { type Db, nowIso, parseJson } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import { camel } from '../lib/rows.ts';
import type { AgentRow, AgentService, ExtraTool, TaskRow } from './agents.ts';
import type { Actor, AuditService } from './audit.ts';
import type { ConnectionService } from './connections.ts';
import { inQuietHours } from './followups.ts';
import type { InboxService } from './inbox.ts';
import type { NotificationService } from './notifications.ts';
import { normalizePhone, type PeopleService } from './people.ts';
import { DAYS, hm, localParts, type Day, type WsSettings } from './ws-settings.ts';

const MIN = 60_000;
/** Nobody can book a time that starts in less than this from now. */
const LEAD_MIN = 30;
/** An AI employee will not hold more than this many upcoming appointments for one customer (stops a chat from blocking the whole diary). */
const MAX_UPCOMING_PER_PERSON = 3;
/** Instagram and WhatsApp only deliver free-form messages for 24 hours after the customer last wrote. We stop an hour short. */
const WINDOW_MS = 23 * 3_600_000;

export type BookingStatus = 'booked' | 'cancelled' | 'completed' | 'no_show';

export interface BookingView {
  id: string;
  workspaceId: string;
  personId: string | null;
  conversationId: string | null;
  personName?: string | null;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  service: string;
  startAt: string;
  endAt: string;
  status: BookingStatus;
  notes: string | null;
  bookedBy: 'ai' | 'team' | 'website';
  agentId: string | null;
  /** "Mon 16 Nov, 10:30 am" in the business's time zone. */
  when: string;
  reminder: string | null;
  [k: string]: unknown;
}

export interface Slot {
  /** Local time with offset, e.g. 2026-11-16T10:30:00+05:30. Pass this back unchanged to book. */
  start: string;
  end: string;
  label: string;
  date: string;
}

/* ------------------------------ time helpers ------------------------------ */

const pad = (n: number) => String(n).padStart(2, '0');

function ymdAdd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function dayOfYmd(ymd: string): Day {
  const [y, m, d] = ymd.split('-').map(Number);
  return DAYS[(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7];
}

/** The instant at which the wall clock in `tz` shows `ymd` + `minutes`. */
export function zonedToUtc(ymd: string, minutes: number, tz: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  const wanted = Date.UTC(y, m - 1, d, 0, minutes);
  let utc = wanted;
  for (let i = 0; i < 3; i++) {
    const lp = localParts(new Date(utc), tz);
    const [ly, lm, ld] = lp.ymd.split('-').map(Number);
    const diff = Date.UTC(ly, lm - 1, ld, 0, lp.minutes) - wanted;
    if (diff === 0) break;
    utc -= diff;
  }
  return new Date(utc);
}

/** 2026-11-16T10:30:00+05:30 for an instant, as seen in `tz`. */
export function toLocalIso(date: Date, tz: string): string {
  const lp = localParts(date, tz);
  const [y, m, d] = lp.ymd.split('-').map(Number);
  const offset = Math.round((Date.UTC(y, m - 1, d, 0, lp.minutes) - Math.floor(date.getTime() / MIN) * MIN) / MIN);
  const sign = offset < 0 ? '-' : '+';
  const a = Math.abs(offset);
  return `${lp.ymd}T${pad(Math.floor(lp.minutes / 60))}:${pad(lp.minutes % 60)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** "Mon 16 Nov, 10:30 am" */
export function whenLabel(date: Date, tz: string): string {
  try {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(date);
    const g = (t: string) => f.find((p) => p.type === t)?.value ?? '';
    return `${g('weekday')} ${g('day')} ${g('month')}, ${g('hour')}:${g('minute')} ${g('dayPeriod').toLowerCase()}`;
  } catch {
    return date.toISOString();
  }
}

/** Accepts a full ISO time, or one without an offset (taken as the business's own time). */
export function parseWhen(input: unknown, tz: string): Date {
  const s = String(input ?? '').trim();
  const bare = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(s);
  const d = bare ? zonedToUtc(bare[1], Number(bare[2]) * 60 + Number(bare[3]), tz) : new Date(s);
  if (!s || Number.isNaN(d.getTime())) throw badRequest('That is not a valid date and time. Use a time from the list of free slots.');
  return d;
}

/* --------------------------------- service --------------------------------- */

export interface BookingInput {
  name: string;
  phone?: string | null;
  email?: string | null;
  service?: string;
  startAt: string;
  notes?: string;
  personId?: string | null;
  conversationId?: string | null;
  bookedBy: 'team' | 'ai' | 'website';
  agentId?: string | null;
}

/**
 * Appointments. The business sets its opening hours and services once; AI employees (and the team) can then only
 * book times that are genuinely free: inside opening hours, not overlapping another booking (or a Google Calendar event).
 */
export class BookingService {
  constructor(
    private readonly db: Db,
    private readonly settings: WsSettings,
    private readonly people: PeopleService,
    private readonly inbox: InboxService,
    private readonly connections: ConnectionService,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
    private readonly log: Logger,
  ) {}

  private tz(ws: string): string {
    return this.db.get<{ timezone: string }>('SELECT timezone FROM workspaces WHERE id = ?', ws)?.timezone || 'UTC';
  }

  private businessName(ws: string): string {
    const brand = this.settings.section(ws, 'brand').name;
    return brand || this.db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', ws)?.name || 'us';
  }

  private resolveService(ws: string, name?: string | null) {
    const cfg = this.settings.section(ws, 'booking');
    const list = cfg.services.length ? cfg.services : [{ name: 'Appointment', minutes: 30 }];
    if (!name || !String(name).trim()) {
      if (list.length === 1) return list[0];
      throw badRequest(`Which service? Choose one of: ${list.map((s) => s.name).join(', ')}.`);
    }
    const hit = list.find((s) => s.name.toLowerCase() === String(name).trim().toLowerCase());
    if (!hit) throw badRequest(`We do not offer “${String(name).slice(0, 60)}”. Choose one of: ${list.map((s) => s.name).join(', ')}.`);
    return hit;
  }

  private ensureEnabled(ws: string) {
    const cfg = this.settings.section(ws, 'booking');
    if (!cfg.enabled) throw badRequest('Booking is switched off. Turn it on in Settings → Features.');
    return cfg;
  }

  /** Busy times from the connected Google Calendar. Never blocks booking: when it cannot be read we just skip it. */
  private async calendarBusy(ws: string, fromIso: string, toIso: string): Promise<{ intervals: [number, number][]; error?: string }> {
    const id = this.settings.section(ws, 'booking').calendarConnectionId;
    if (!id) return { intervals: [] };
    const conn = this.connections.rowById(id);
    if (!conn || conn.workspace_id !== ws || conn.provider !== 'calendar' || conn.status === 'expired') return { intervals: [], error: 'Google Calendar is not connected right now.' };
    try {
      const r: any = await this.connections.runAction(id, 'list_events', { time_min: fromIso, time_max: toIso, limit: 50 });
      const intervals: [number, number][] = [];
      for (const e of r?.events ?? []) {
        // all-day entries (holidays, birthdays) are reminders, not busy time
        if (typeof e.start !== 'string' || !e.start.includes('T')) continue;
        const a = new Date(e.start).getTime();
        const b = new Date(e.end).getTime();
        if (!Number.isNaN(a) && !Number.isNaN(b) && b > a) intervals.push([a, b]);
      }
      return { intervals };
    } catch (e) {
      this.log.warn('calendar busy lookup failed', { error: String((e as Error)?.message || e) });
      return { intervals: [], error: 'Could not read Google Calendar.' };
    }
  }

  /** Free slots for a service, day by day, in the business's own time zone. */
  async slots(ws: string, opts: { service?: string | null; fromDate?: string; days?: number; limit?: number; excludeBookingId?: string; now?: Date } = {}) {
    const cfg = this.settings.section(ws, 'booking');
    const tz = this.tz(ws);
    const service = this.resolveService(ws, opts.service);
    const now = opts.now ?? new Date();
    const today = localParts(now, tz).ymd;
    const from = opts.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.fromDate) ? (opts.fromDate < today ? today : opts.fromDate) : today;
    const days = Math.min(Math.max(opts.days ?? 7, 1), 21);
    const windowStart = zonedToUtc(from, 0, tz).getTime();
    const windowEnd = zonedToUtc(ymdAdd(from, days), 0, tz).getTime();
    const earliest = now.getTime() + LEAD_MIN * MIN;
    const buffer = cfg.bufferMinutes * MIN;

    const existing = this.db
      .all<{ id: string; start_at: string; end_at: string }>(
        `SELECT id, start_at, end_at FROM bookings WHERE workspace_id = ? AND status = 'booked' AND end_at > ? AND start_at < ?`,
        ws,
        new Date(windowStart - 86_400_000).toISOString(),
        new Date(windowEnd + 86_400_000).toISOString(),
      )
      .filter((b) => b.id !== opts.excludeBookingId)
      .map((b) => [new Date(b.start_at).getTime(), new Date(b.end_at).getTime()] as [number, number]);
    const cal = await this.calendarBusy(ws, new Date(windowStart).toISOString(), new Date(windowEnd).toISOString());
    const busy = [...existing, ...cal.intervals];

    const out: Slot[] = [];
    const limit = opts.limit ?? 400;
    for (let i = 0; i < days && out.length < limit; i++) {
      const ymd = ymdAdd(from, i);
      const hours = cfg.hours[dayOfYmd(ymd)];
      if (!hours) continue;
      const open = hm(hours.open);
      const close = hm(hours.close);
      if (Number.isNaN(open) || Number.isNaN(close) || close <= open) continue;
      for (let t = open; t + service.minutes <= close && out.length < limit; t += cfg.slotMinutes) {
        const start = zonedToUtc(ymd, t, tz);
        const s = start.getTime();
        const e = s + service.minutes * MIN;
        if (s < earliest) continue;
        if (busy.some(([bs, be]) => s < be + buffer && e + buffer > bs)) continue;
        out.push({ start: toLocalIso(start, tz), end: toLocalIso(new Date(e), tz), label: whenLabel(start, tz), date: ymd });
      }
    }
    return { timezone: tz, service, slots: out, calendarError: cal.error };
  }

  /** The stored time of day for this instant must be one of the free slots for that day. */
  private async assertFree(ws: string, service: string, start: Date, excludeBookingId?: string): Promise<{ service: { name: string; minutes: number } }> {
    const tz = this.tz(ws);
    if (start.getTime() < Date.now() + LEAD_MIN * MIN) throw badRequest('That time is too soon or already past. Please choose a later time.');
    const day = localParts(start, tz).ymd;
    const r = await this.slots(ws, { service, fromDate: day, days: 1, excludeBookingId });
    if (!r.slots.some((s) => new Date(s.start).getTime() === start.getTime())) {
      throw conflict('That time is not available (it is outside opening hours or already taken). Ask for the free times and pick one of them.');
    }
    return { service: r.service };
  }

  private overlapsNow(ws: string, start: Date, end: Date, excludeBookingId?: string): boolean {
    const buffer = this.settings.section(ws, 'booking').bufferMinutes * MIN;
    const rows = this.db.all<{ id: string; start_at: string; end_at: string }>(
      `SELECT id, start_at, end_at FROM bookings WHERE workspace_id = ? AND status = 'booked' AND end_at > ? AND start_at < ?`,
      ws,
      new Date(start.getTime() - buffer).toISOString(),
      new Date(end.getTime() + buffer).toISOString(),
    );
    return rows.some((b) => b.id !== excludeBookingId);
  }

  private personFor(ws: string, input: { personId?: string | null; conversationId?: string | null; phone?: string | null; name: string }): { personId: string | null; conversationId: string | null } {
    if (input.personId) {
      this.people.row(ws, input.personId);
      return { personId: input.personId, conversationId: input.conversationId ?? null };
    }
    if (input.conversationId) {
      const c = this.db.get<{ id: string; contact_id: string }>('SELECT id, contact_id FROM conversations WHERE id = ? AND workspace_id = ?', input.conversationId, ws);
      if (c) return { personId: this.people.ensureForContact(ws, c.contact_id), conversationId: c.id };
    }
    if (input.phone && normalizePhone(input.phone)) return { personId: this.people.forPhone(ws, input.phone, input.name), conversationId: null };
    return { personId: null, conversationId: null };
  }

  private view(r: any): BookingView {
    const tz = this.tz(r.workspace_id);
    const { reminder_result, ...rest } = r;
    return {
      ...camel(rest),
      when: whenLabel(new Date(r.start_at), tz),
      reminder: reminder_result ?? (r.reminder_sent_at ? 'sent' : null),
    } as BookingView;
  }

  get(ws: string, id: string) {
    const r = this.db.get<any>(
      `SELECT b.*, p.name AS person_name FROM bookings b LEFT JOIN people p ON p.id = b.person_id WHERE b.id = ? AND b.workspace_id = ?`,
      id,
      ws,
    );
    if (!r) throw notFound('Booking');
    return this.view(r);
  }

  list(ws: string, opts: { range?: 'upcoming' | 'past'; limit?: number; personId?: string } = {}) {
    const now = nowIso();
    const where = opts.range === 'past' ? `(b.end_at < ? OR b.status != 'booked')` : `(b.end_at >= ? AND b.status = 'booked')`;
    const rows = this.db.all<any>(
      `SELECT b.*, p.name AS person_name FROM bookings b LEFT JOIN people p ON p.id = b.person_id
        WHERE b.workspace_id = ? AND ${where} AND (? IS NULL OR b.person_id = ?)
        ORDER BY b.start_at ${opts.range === 'past' ? 'DESC' : 'ASC'} LIMIT ?`,
      ws,
      now,
      opts.personId ?? null,
      opts.personId ?? null,
      Math.min(opts.limit ?? 100, 300),
    );
    return rows.map((r) => this.view(r));
  }

  /** Counts for the page header. */
  summary(ws: string) {
    const tz = this.tz(ws);
    const now = new Date();
    const today = localParts(now, tz).ymd;
    const start = zonedToUtc(today, 0, tz).toISOString();
    const end = zonedToUtc(ymdAdd(today, 1), 0, tz).toISOString();
    const count = (sql: string, ...p: (string | number)[]) => this.db.get<{ c: number }>(sql, ...p)?.c ?? 0;
    return {
      today: count(`SELECT COUNT(*) AS c FROM bookings WHERE workspace_id = ? AND status = 'booked' AND start_at >= ? AND start_at < ?`, ws, start, end),
      upcoming: count(`SELECT COUNT(*) AS c FROM bookings WHERE workspace_id = ? AND status = 'booked' AND end_at >= ?`, ws, now.toISOString()),
    };
  }

  async book(ws: string, input: BookingInput, actor: Actor) {
    this.ensureEnabled(ws);
    const name = String(input.name ?? '').trim().slice(0, 120);
    if (!name) throw badRequest('We need the customer’s name to book.');
    const service = this.resolveService(ws, input.service);
    const tz = this.tz(ws);
    const start = parseWhen(input.startAt, tz);
    await this.assertFree(ws, service.name, start);
    const end = new Date(start.getTime() + service.minutes * MIN);
    const { personId, conversationId } = this.personFor(ws, { ...input, name });
    const person = personId ? this.db.get<any>('SELECT phone, email FROM people WHERE id = ?', personId) : undefined;
    const phone = (input.phone && normalizePhone(input.phone)) || person?.phone || null;
    const email = input.email ? String(input.email).trim().slice(0, 200) : person?.email || null;

    if (input.bookedBy !== 'team' && personId) {
      const held = this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM bookings WHERE person_id = ? AND status = 'booked' AND end_at >= ?`, personId, nowIso())?.c ?? 0;
      if (held >= MAX_UPCOMING_PER_PERSON) throw conflict(`This customer already has ${held} upcoming bookings. Ask them to cancel or change one first.`);
    }

    const id = newId('bkg');
    const now = nowIso();
    // The slot check above may have waited on Google Calendar, so look once more, right before saving.
    this.db.tx(() => {
      if (this.overlapsNow(ws, start, end)) throw conflict('Someone just took that time. Ask for the free times again.');
      this.db.run(
        `INSERT INTO bookings (id, workspace_id, person_id, conversation_id, customer_name, customer_phone, customer_email, service, start_at, end_at, status, notes, booked_by, agent_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,'booked',?,?,?,?,?)`,
        id,
        ws,
        personId,
        conversationId,
        name,
        phone,
        email,
        service.name,
        start.toISOString(),
        end.toISOString(),
        String(input.notes ?? '').slice(0, 1000) || null,
        input.bookedBy,
        input.agentId ?? null,
        now,
        now,
      );
    });
    this.audit.log({ workspaceId: ws, actor, action: 'booking.created', target: { type: 'booking', id }, detail: { service: service.name, at: start.toISOString(), by: input.bookedBy } });
    if (input.bookedBy === 'ai' || input.bookedBy === 'website') {
      this.notifications.create({ workspaceId: ws, kind: 'booking', title: `New booking: ${name}`, body: `${service.name} · ${whenLabel(start, tz)}${input.bookedBy === 'website' ? ' · from your website' : ''}`, link: '/bookings' });
    }
    await this.syncCalendarCreate(ws, id, { service: service.name, name, phone, email, notes: input.notes, start, end });
    return this.get(ws, id);
  }

  private async syncCalendarCreate(ws: string, id: string, b: { service: string; name: string; phone: string | null; email: string | null; notes?: string; start: Date; end: Date }) {
    const connId = this.settings.section(ws, 'booking').calendarConnectionId;
    if (!connId) return;
    const conn = this.connections.rowById(connId);
    if (!conn || conn.workspace_id !== ws || conn.provider !== 'calendar' || conn.status === 'expired') return;
    try {
      // No attendees on purpose: we never send invitations to addresses typed into a chat.
      const r: any = await this.connections.runAction(connId, 'create_event', {
        summary: `${b.service} — ${b.name}`,
        start: b.start.toISOString(),
        end: b.end.toISOString(),
        description: [b.phone ? `Phone: +${b.phone}` : '', b.email ? `Email: ${b.email}` : '', b.notes ?? '', 'Booked through AgentHive'].filter(Boolean).join('\n'),
      });
      if (r?.id) this.db.run('UPDATE bookings SET calendar_event_id = ? WHERE id = ?', String(r.id), id);
    } catch (e) {
      this.log.warn('calendar event not created', { bookingId: id, error: String((e as Error)?.message || e) });
    }
  }

  private async syncCalendarRemove(ws: string, eventId: string | null) {
    const connId = this.settings.section(ws, 'booking').calendarConnectionId;
    if (!connId || !eventId) return;
    const conn = this.connections.rowById(connId);
    if (!conn || conn.workspace_id !== ws || conn.status === 'expired') return;
    try {
      await this.connections.runAction(connId, 'cancel_event', { event_id: eventId });
    } catch (e) {
      this.log.warn('calendar event not removed', { eventId, error: String((e as Error)?.message || e) });
    }
  }

  private row(ws: string, id: string, onlyPersonId?: string | null): any {
    const r = this.db.get<any>('SELECT * FROM bookings WHERE id = ? AND workspace_id = ?', id, ws);
    if (!r || (onlyPersonId !== undefined && onlyPersonId !== null && r.person_id !== onlyPersonId)) throw notFound('Booking');
    return r;
  }

  async cancel(ws: string, id: string, actor: Actor, opts: { onlyPersonId?: string | null } = {}) {
    const r = this.row(ws, id, opts.onlyPersonId);
    if (r.status !== 'booked') throw badRequest(`This booking is already ${r.status.replace('_', ' ')}.`);
    this.db.run(`UPDATE bookings SET status = 'cancelled', updated_at = ? WHERE id = ?`, nowIso(), id);
    this.audit.log({ workspaceId: ws, actor, action: 'booking.cancelled', target: { type: 'booking', id }, detail: { service: r.service } });
    if (actor.type === 'agent') {
      this.notifications.create({ workspaceId: ws, kind: 'booking', title: `Booking cancelled: ${r.customer_name}`, body: `${r.service} · ${whenLabel(new Date(r.start_at), this.tz(ws))}`, link: '/bookings' });
    }
    await this.syncCalendarRemove(ws, r.calendar_event_id);
    return this.get(ws, id);
  }

  async reschedule(ws: string, id: string, startAt: string, actor: Actor, opts: { onlyPersonId?: string | null } = {}) {
    this.ensureEnabled(ws);
    const r = this.row(ws, id, opts.onlyPersonId);
    if (r.status !== 'booked') throw badRequest(`This booking is already ${r.status.replace('_', ' ')}, so it cannot be moved.`);
    const tz = this.tz(ws);
    const start = parseWhen(startAt, tz);
    const { service } = await this.assertFree(ws, r.service, start, id).catch((e) => {
      // a service that was renamed or removed since the booking was made keeps its original length
      if (String(e?.message).startsWith('We do not offer')) return this.assertFreeLegacy(ws, r, start, id);
      throw e;
    });
    const end = new Date(start.getTime() + service.minutes * MIN);
    this.db.tx(() => {
      if (this.overlapsNow(ws, start, end, id)) throw conflict('Someone just took that time. Ask for the free times again.');
      this.db.run(`UPDATE bookings SET start_at = ?, end_at = ?, reminder_sent_at = NULL, reminder_result = NULL, updated_at = ? WHERE id = ?`, start.toISOString(), end.toISOString(), nowIso(), id);
    });
    this.audit.log({ workspaceId: ws, actor, action: 'booking.rescheduled', target: { type: 'booking', id }, detail: { from: r.start_at, to: start.toISOString() } });
    if (actor.type === 'agent') {
      this.notifications.create({ workspaceId: ws, kind: 'booking', title: `Booking moved: ${r.customer_name}`, body: `${r.service} · now ${whenLabel(start, tz)}`, link: '/bookings' });
    }
    await this.syncCalendarRemove(ws, r.calendar_event_id);
    this.db.run('UPDATE bookings SET calendar_event_id = NULL WHERE id = ?', id);
    await this.syncCalendarCreate(ws, id, { service: r.service, name: r.customer_name, phone: r.customer_phone, email: r.customer_email, notes: r.notes ?? undefined, start, end });
    return this.get(ws, id);
  }

  private async assertFreeLegacy(ws: string, r: any, start: Date, id: string) {
    const minutes = Math.round((new Date(r.end_at).getTime() - new Date(r.start_at).getTime()) / MIN);
    const tz = this.tz(ws);
    if (start.getTime() < Date.now() + LEAD_MIN * MIN) throw badRequest('That time is too soon or already past. Please choose a later time.');
    const cfg = this.settings.section(ws, 'booking');
    const lp = localParts(start, tz);
    const hours = cfg.hours[dayOfYmd(lp.ymd)];
    if (!hours || lp.minutes < hm(hours.open) || lp.minutes + minutes > hm(hours.close)) throw conflict('That time is outside opening hours. Ask for the free times and pick one of them.');
    return { service: { name: r.service as string, minutes } };
  }

  setStatus(ws: string, id: string, status: 'completed' | 'no_show' | 'booked', actor: Actor) {
    const r = this.row(ws, id);
    if (r.status === 'cancelled') throw badRequest('This booking was cancelled.');
    this.db.run('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?', status, nowIso(), id);
    this.audit.log({ workspaceId: ws, actor, action: 'booking.marked', target: { type: 'booking', id }, detail: { status } });
    return this.get(ws, id);
  }

  /* --------------------------------- reminders --------------------------------- */

  /** One pass: remind customers whose appointment is coming up. Runs every few minutes. */
  async remind(now = new Date()): Promise<{ sent: number; flagged: number }> {
    const totals = { sent: 0, flagged: 0 };
    const workspaces = this.db.all<{ id: string; timezone: string }>('SELECT id, timezone FROM workspaces WHERE paused = 0');
    for (const w of workspaces) {
      const cfg = this.settings.section(w.id, 'booking');
      if (!cfg.enabled || !cfg.reminderHours || cfg.reminderHours <= 0) continue;
      const calls = this.settings.section(w.id, 'calls');
      if (inQuietHours(now, w.timezone, calls.quietStart, calls.quietEnd)) continue;
      const rows = this.db.all<any>(
        `SELECT * FROM bookings WHERE workspace_id = ? AND status = 'booked' AND reminder_sent_at IS NULL AND start_at > ? AND start_at <= ? ORDER BY start_at LIMIT 50`,
        w.id,
        now.toISOString(),
        new Date(now.getTime() + cfg.reminderHours * 3_600_000).toISOString(),
      );
      for (const b of rows) {
        try {
          const r = await this.remindOne(w.id, w.timezone, b, now);
          if (r === 'sent') totals.sent++;
          else if (r === 'flagged') totals.flagged++;
        } catch (e) {
          this.log.warn('reminder failed', { bookingId: b.id, error: String((e as Error)?.message || e) });
        }
      }
    }
    return totals;
  }

  private async remindOne(ws: string, tz: string, b: any, now: Date): Promise<'sent' | 'flagged' | 'wait'> {
    const finish = (result: string) => this.db.run('UPDATE bookings SET reminder_sent_at = ?, reminder_result = ? WHERE id = ?', now.toISOString(), result, b.id);
    const tellTeam = (why: string) =>
      this.notifications.create({
        workspaceId: ws,
        kind: 'booking',
        title: `Reminder not sent to ${b.customer_name}`,
        body: `${b.service} · ${whenLabel(new Date(b.start_at), tz)}. ${why}`,
        link: '/bookings',
      });

    if (b.person_id) {
      const p = this.db.get<{ do_not_contact: number }>('SELECT do_not_contact FROM people WHERE id = ?', b.person_id);
      if (p?.do_not_contact) {
        finish('opted_out');
        return 'flagged';
      }
    }
    const conv =
      (b.conversation_id ? this.db.get<any>('SELECT * FROM conversations WHERE id = ? AND workspace_id = ? AND connection_id IS NOT NULL', b.conversation_id, ws) : undefined) ??
      (b.person_id
        ? this.db.get<any>(
            `SELECT cv.* FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.person_id = ? AND cv.workspace_id = ? AND cv.connection_id IS NOT NULL ORDER BY cv.last_message_at DESC LIMIT 1`,
            b.person_id,
            ws,
          )
        : undefined);
    const soon = new Date(b.start_at).getTime() - now.getTime() <= 3 * 3_600_000;
    if (!conv) {
      finish('no_chat');
      tellTeam('There is no chat with this customer to send it in. Please remind them yourself.');
      return 'flagged';
    }
    const limited = conv.channel === 'instagram' || conv.channel === 'whatsapp';
    const windowOpen = !limited || (conv.last_inbound_at && now.getTime() - new Date(conv.last_inbound_at).getTime() <= WINDOW_MS);
    // A message from us would hide that the customer is waiting for a person, so leave those chats alone.
    const customerWaiting = conv.waiting_since && conv.handler !== 'ai';
    if (!windowOpen || customerWaiting) {
      if (!soon) return 'wait';
      finish(windowOpen ? 'waiting' : 'window');
      tellTeam(windowOpen ? 'They are waiting for a reply in the inbox. Please remind them yourself.' : 'It has been over 24 hours since they last wrote, and Instagram/WhatsApp do not allow a message now. Please call or message them yourself.');
      return 'flagged';
    }
    const first = String(b.customer_name).split(/\s+/)[0] || 'there';
    const text = `Hi ${first}, a quick reminder of your ${b.service} with ${this.businessName(ws)} on ${whenLabel(new Date(b.start_at), tz)}. Reply here if you need to change or cancel it.`;
    const agent = b.agent_id ? this.db.get<{ id: string; name: string }>('SELECT id, name FROM agents WHERE id = ?', b.agent_id) : undefined;
    try {
      await this.inbox.sendReply(ws, conv.id, text, { type: 'agent', id: agent?.id, name: agent?.name ?? 'Reminder' }, null);
    } catch (e) {
      finish('failed');
      tellTeam(`Sending failed: ${String((e as Error)?.message || e).slice(0, 160)}`);
      return 'flagged';
    }
    finish('sent');
    return 'sent';
  }

  /* ------------------------------- employee tools ------------------------------- */

  private hoursText(ws: string): string {
    const cfg = this.settings.section(ws, 'booking');
    const names: Record<Day, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
    return DAYS.map((d) => `${names[d]} ${cfg.hours[d] ? `${cfg.hours[d]!.open}–${cfg.hours[d]!.close}` : 'closed'}`).join(', ');
  }

  /** What an employee should know about appointments, added to their briefing when booking is on. */
  promptText(agent: AgentRow, task: TaskRow): string {
    const ws = agent.workspace_id;
    const cfg = this.settings.section(ws, 'booking');
    if (!cfg.enabled) return '';
    const ctx = parseJson<any>(task.context_json, {});
    if (!ctx?.conversationId) return '';
    return [
      'Appointments: you can book, move and cancel appointments for this customer.',
      `Opening hours (${this.tz(ws)}): ${this.hoursText(ws)}. Services: ${cfg.services.map((s) => `${s.name} (${s.minutes} min)`).join(', ')}.`,
      '- Never promise a time before calling check_availability, and only offer times it returns.',
      '- Confirm the service and the exact time with the customer before calling book_appointment. Ask for their name if you do not have it.',
      '- After booking, repeat the time exactly as given in `when`. If a booking fails, say so and offer other times.',
    ].join('\n');
  }

  tools(agent: AgentRow, task: TaskRow): ExtraTool[] {
    const ws = agent.workspace_id;
    const cfg = this.settings.section(ws, 'booking');
    if (!cfg.enabled) return [];
    const ctx = parseJson<any>(task.context_json, {});
    const conversationId: string | null = ctx?.conversationId ? String(ctx.conversationId) : null;
    const dryRun = Boolean(ctx?.dryRun);
    const actor: Actor = { type: 'agent', id: agent.id, name: agent.name };
    const serviceNames = cfg.services.map((s) => s.name);
    const serviceProp = { type: 'string', description: `One of: ${serviceNames.join(', ')}` };
    const personId = () => {
      const c = conversationId ? this.db.get<{ contact_id: string }>('SELECT contact_id FROM conversations WHERE id = ? AND workspace_id = ?', conversationId, ws) : undefined;
      return c ? this.people.ensureForContact(ws, c.contact_id) : null;
    };
    const brief = (b: any) => ({ id: b.id, service: b.service, when: b.when, start: toLocalIso(new Date(b.startAt), this.tz(ws)), status: b.status });

    const tools: ExtraTool[] = [
      {
        decl: {
          name: 'check_availability',
          description: 'Look up free appointment times. Give a date (YYYY-MM-DD) when the customer asked for a particular day; otherwise it returns the next free times. Times are in the business’s own time zone.',
          parameters: { type: 'object', properties: { date: { type: 'string', description: 'Day the customer asked about, YYYY-MM-DD (optional)' }, service: serviceProp } },
        },
        run: async (args) => {
          const date = typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : undefined;
          let r = await this.slots(ws, { service: args.service, fromDate: date, days: date ? 1 : 7 });
          let note: string | undefined;
          if (date && !r.slots.length) {
            r = await this.slots(ws, { service: args.service, fromDate: date, days: 14 });
            note = 'Nothing free on that day. These are the next free times.';
          }
          const perDay = new Map<string, number>();
          const picked = r.slots.filter((s) => {
            const n = (perDay.get(s.date) ?? 0) + 1;
            perDay.set(s.date, n);
            return n <= 6;
          }).slice(0, 18);
          return {
            timezone: r.timezone,
            service: r.service,
            slots: picked.map((s) => ({ start: s.start, when: s.label })),
            note: note ?? (picked.length ? undefined : 'No free times in the next week. Tell the customer, and offer to have the team follow up.'),
          };
        },
      },
      {
        decl: {
          name: 'book_appointment',
          description: 'Book an appointment at one of the free times from check_availability. Only after the customer has confirmed the service and time.',
          parameters: {
            type: 'object',
            properties: {
              start: { type: 'string', description: 'The exact `start` value from check_availability' },
              customer_name: { type: 'string', description: 'The customer’s name' },
              service: serviceProp,
              phone: { type: 'string', description: 'Phone number with country code, if the customer gave one' },
              email: { type: 'string', description: 'Email, if the customer gave one' },
              notes: { type: 'string', description: 'Anything the team should know (short)' },
            },
            required: ['start', 'customer_name'],
          },
        },
        run: async (args) => {
          if (dryRun) return { simulated: true, note: 'Test mode: nothing was booked.' };
          const b = await this.book(ws, { name: String(args.customer_name ?? ''), phone: args.phone ?? null, email: args.email ?? null, service: args.service, startAt: String(args.start ?? ''), notes: args.notes, conversationId, bookedBy: 'ai', agentId: agent.id }, actor);
          return { booked: true, booking: brief(b) };
        },
      },
    ];

    // Looking up, moving or cancelling only exists inside a customer chat, and only ever touches that customer's own bookings.
    if (conversationId) {
      tools.push(
        {
          decl: { name: 'my_bookings', description: 'List this customer’s upcoming appointments.', parameters: { type: 'object', properties: {} } },
          run: async () => {
            const pid = personId();
            return { bookings: pid ? this.list(ws, { range: 'upcoming', personId: pid, limit: 10 }).map(brief) : [] };
          },
        },
        {
          decl: {
            name: 'cancel_booking',
            description: 'Cancel one of this customer’s upcoming appointments, after they asked you to.',
            parameters: { type: 'object', properties: { booking_id: { type: 'string', description: 'id from my_bookings' } }, required: ['booking_id'] },
          },
          run: async (args) => {
            if (dryRun) return { simulated: true, note: 'Test mode: nothing was cancelled.' };
            const pid = personId();
            if (!pid) return { error: 'I could not find this customer’s bookings.' };
            return { cancelled: true, booking: brief(await this.cancel(ws, String(args.booking_id ?? ''), actor, { onlyPersonId: pid })) };
          },
        },
        {
          decl: {
            name: 'reschedule_booking',
            description: 'Move one of this customer’s appointments to another free time from check_availability.',
            parameters: {
              type: 'object',
              properties: { booking_id: { type: 'string', description: 'id from my_bookings' }, new_start: { type: 'string', description: 'The exact `start` value from check_availability' } },
              required: ['booking_id', 'new_start'],
            },
          },
          run: async (args) => {
            if (dryRun) return { simulated: true, note: 'Test mode: nothing was moved.' };
            const pid = personId();
            if (!pid) return { error: 'I could not find this customer’s bookings.' };
            return { moved: true, booking: brief(await this.reschedule(ws, String(args.booking_id ?? ''), String(args.new_start ?? ''), actor, { onlyPersonId: pid })) };
          },
        },
      );
    }
    return tools;
  }

  /** Wires the employee tools and briefing into the agent service. */
  attach(agents: AgentService): void {
    agents.addTools((agent, task) => this.tools(agent, task));
    agents.addPromptExtras((agent, task) => this.promptText(agent, task));
  }
}
