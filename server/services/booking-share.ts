import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { randomToken } from '../lib/crypto.ts';
import { badRequest, conflict, notFound, tooMany } from '../lib/errors.ts';
import type { Actor, AuditService } from './audit.ts';
import { normalizePhone } from './people.ts';
import type { BookingService } from './booking.ts';
import type { WsSettings } from './ws-settings.ts';

interface Row {
  workspace_id: string;
  enabled: number;
  page_token: string;
  feed_key: string;
  embed_origins_json: string;
  created_at: string;
  updated_at: string;
}

/** Online bookings per workspace per day. A form on a public website can be flooded by a script; this caps the damage. */
export const MAX_WEBSITE_BOOKINGS_PER_DAY = 60;
/** How many upcoming appointments one phone number or email may hold through the website. */
export const MAX_WEBSITE_UPCOMING_PER_CONTACT = 3;

/** An origin a website may be embedded from: https://example.com, https://*.example.com, or localhost for testing. Nothing else gets near a header. */
const ORIGIN = /^(https:\/\/(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?|http:\/\/localhost(:\d{1,5})?)$/;
export function cleanOrigins(list: unknown): string[] {
  if (!Array.isArray(list)) throw badRequest('Give the websites as a list.');
  const out = new Set<string>();
  for (const raw of list) {
    const v = String(raw ?? '').trim().toLowerCase().replace(/\/+$/, '');
    if (!v) continue;
    if (!ORIGIN.test(v)) throw badRequest(`"${String(raw).slice(0, 80)}" is not a website address. Use the form https://www.example.com (no path).`);
    out.add(v);
  }
  if (out.size > 10) throw badRequest('Up to 10 websites.');
  return [...out];
}

/**
 * The public side of Bookings: a booking page and a feed of busy times that the owner can put on their own website.
 * Everything here is reachable by anyone who has the link, so it only ever shows opening times, services and which
 * times are taken. Never a customer's name, phone, email or notes.
 */
export class BookingShare {
  constructor(
    private readonly db: Db,
    private readonly settings: WsSettings,
    private readonly booking: BookingService,
    private readonly audit: AuditService,
    private readonly workspaceName: (ws: string) => string,
  ) {}

  private row(ws: string): Row | undefined {
    return this.db.get<Row>('SELECT * FROM booking_share WHERE workspace_id = ?', ws);
  }

  /** What the owner sees (including the links to copy). */
  describe(ws: string) {
    const r = this.row(ws);
    return {
      configured: !!r,
      enabled: !!r?.enabled,
      pageToken: r?.page_token ?? null,
      feedKey: r?.feed_key ?? null,
      origins: r ? parseJson<string[]>(r.embed_origins_json, []) : [],
      // The page only works while Bookings itself is switched on (Settings → Features → Booking).
      bookingEnabled: this.settings.section(ws, 'booking').enabled,
    };
  }

  configure(ws: string, patch: { enabled?: boolean; origins?: string[] }, actor: Actor) {
    const origins = patch.origins === undefined ? undefined : cleanOrigins(patch.origins);
    const now = nowIso();
    const cur = this.row(ws);
    if (!cur) {
      this.db.run(
        `INSERT INTO booking_share (workspace_id, enabled, page_token, feed_key, embed_origins_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
        ws,
        patch.enabled ? 1 : 0,
        randomToken(24),
        randomToken(24),
        toJson(origins ?? []),
        now,
        now,
      );
    } else {
      this.db.run(
        'UPDATE booking_share SET enabled = ?, embed_origins_json = ?, updated_at = ? WHERE workspace_id = ?',
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        origins ? toJson(origins) : cur.embed_origins_json,
        now,
        ws,
      );
    }
    this.audit.log({ workspaceId: ws, actor, action: 'booking.share_configured', detail: { enabled: patch.enabled, origins: origins?.length } });
    return this.describe(ws);
  }

  /** Replace a link. The old one stops working at once. */
  rotate(ws: string, which: 'page' | 'feed', actor: Actor) {
    if (!this.row(ws)) throw notFound('Online booking');
    this.db.run(`UPDATE booking_share SET ${which === 'page' ? 'page_token' : 'feed_key'} = ?, updated_at = ? WHERE workspace_id = ?`, randomToken(24), nowIso(), ws);
    this.audit.log({ workspaceId: ws, actor, action: 'booking.share_link_replaced', detail: { which } });
    return this.describe(ws);
  }

  /* ------------------------------- public side ------------------------------- */

  private byPage(token: string): Row | undefined {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined;
    const r = this.db.get<Row>('SELECT * FROM booking_share WHERE page_token = ?', token);
    return r && r.enabled && this.settings.section(r.workspace_id, 'booking').enabled ? r : undefined;
  }

  private pageOr404(token: string): Row {
    const r = this.byPage(token);
    if (!r) throw notFound('This booking page');
    return r;
  }

  /** The sites allowed to show this page in a frame, for the Content-Security-Policy header. null = the link is not valid. */
  frameAncestors(token: string): string[] | null {
    const r = this.byPage(token);
    if (!r) return null;
    const list = parseJson<string[]>(r.embed_origins_json, []).filter((o) => ORIGIN.test(o));
    return list.length ? list : ['*'];
  }

  pageInfo(token: string) {
    const r = this.pageOr404(token);
    const cfg = this.settings.section(r.workspace_id, 'booking');
    const brand = this.settings.section(r.workspace_id, 'brand');
    return {
      business: brand.name?.trim() || this.workspaceName(r.workspace_id),
      color: /^#[0-9a-fA-F]{6}$/.test(brand.color ?? '') ? brand.color : null,
      services: cfg.services.map((s) => ({ name: s.name, minutes: s.minutes })),
    };
  }

  async slots(token: string, q: { date?: string; days?: number; service?: string }) {
    const r = this.pageOr404(token);
    const out = await this.booking.slots(r.workspace_id, { service: q.service, fromDate: q.date, days: q.days ?? 7, limit: 200 });
    return { timezone: out.timezone, service: out.service, slots: out.slots.map((s) => ({ start: s.start, end: s.end, label: s.label, date: s.date })) };
  }

  async book(token: string, b: { name: string; phone?: string | null; email?: string | null; service?: string; startAt: string; notes?: string }) {
    const r = this.pageOr404(token);
    const ws = r.workspace_id;
    const phone = b.phone ? normalizePhone(b.phone) : null;
    const email = b.email ? b.email.trim().toLowerCase() : null;
    if (b.phone && !phone) throw badRequest('That phone number does not look right. Include the country code, like +91 98765 43210.');
    if (email && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email)) throw badRequest('That email address does not look right.');
    if (!phone && !email) throw badRequest('Please give a phone number or an email so we can reach you about your appointment.');

    const today = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const todays = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM bookings WHERE workspace_id = ? AND booked_by = 'website' AND created_at >= ?`, ws, today)?.n ?? 0;
    if (todays >= MAX_WEBSITE_BOOKINGS_PER_DAY) throw tooMany('Online booking is full for today. Please contact us directly.');
    const held = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM bookings WHERE workspace_id = ? AND booked_by = 'website' AND status = 'booked' AND end_at >= ? AND ((? IS NOT NULL AND customer_phone = ?) OR (? IS NOT NULL AND lower(customer_email) = ?))`,
      ws,
      nowIso(),
      phone,
      phone,
      email,
      email,
    )?.n ?? 0;
    if (held >= MAX_WEBSITE_UPCOMING_PER_CONTACT) throw conflict('You already have several upcoming appointments with us. Please contact us to change one.');

    try {
      const booking = await this.booking.book(
        ws,
        { name: b.name, phone, email, service: b.service, startAt: b.startAt, notes: b.notes?.slice(0, 500), bookedBy: 'website' },
        { type: 'system', id: 'website', name: 'Website booking' } as Actor,
      );
      return { booking: { service: booking.service, startAt: booking.startAt, endAt: booking.endAt, when: booking.when } };
    } catch (e) {
      if (e instanceof Error && /not available|just took that time/i.test(e.message)) throw conflict('Sorry, that time is not available any more. Please pick another.');
      throw e;
    }
  }

  /** Busy times only, for the owner's own website. No names, no contact details. */
  feed(key: string) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(key)) throw notFound('This feed');
    const r = this.db.get<Row>('SELECT * FROM booking_share WHERE feed_key = ?', key);
    if (!r || !r.enabled) throw notFound('This feed');
    const ws = r.workspace_id;
    const cfg = this.settings.section(ws, 'booking');
    const rows = this.db.all<{ service: string; start_at: string; end_at: string }>(
      `SELECT service, start_at, end_at FROM bookings WHERE workspace_id = ? AND status = 'booked' AND end_at >= ? AND start_at < ? ORDER BY start_at LIMIT 500`,
      ws,
      nowIso(),
      new Date(Date.now() + 60 * 24 * 3_600_000).toISOString(),
    );
    return {
      business: this.settings.section(ws, 'brand').name?.trim() || this.workspaceName(ws),
      generatedAt: nowIso(),
      bookingEnabled: cfg.enabled,
      bookings: rows.map((x) => ({ service: x.service, start: x.start_at, end: x.end_at })),
    };
  }
}
