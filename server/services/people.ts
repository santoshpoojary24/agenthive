import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import { camel } from '../lib/rows.ts';
import type { Actor, AuditService } from './audit.ts';

/** Digits only (country code included), so "+91 98111 22233" and WhatsApp's "919811122233" are the same number. */
export function normalizePhone(input: string | null | undefined): string | null {
  const d = String(input ?? '').replace(/[^\d]/g, '');
  return d.length >= 8 && d.length <= 15 ? d : null;
}

export interface PersonPatch {
  name?: string;
  phone?: string | null;
  email?: string | null;
  notes?: string;
  tags?: string[];
  vip?: boolean;
  doNotContact?: boolean;
}

const cleanTags = (tags: string[]) => [...new Set(tags.map((t) => t.trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 20);

/**
 * "One customer, one profile": the same person writing on Instagram, WhatsApp and Telegram, or calling, is one
 * person with one timeline. Contacts are linked automatically when they share a phone number, and by hand otherwise.
 */
export class PeopleService {
  constructor(private readonly db: Db, private readonly audit: AuditService) {}

  private view(p: any) {
    const { tags_json, ...rest } = p;
    return { ...camel(rest), tags: parseJson<string[]>(tags_json, []), vip: Boolean(p.vip), doNotContact: Boolean(p.do_not_contact) };
  }

  row(workspaceId: string, id: string): any {
    const p = this.db.get<any>('SELECT * FROM people WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!p) throw notFound('Customer');
    return p;
  }

  /** Find the person for a phone number, or create one. */
  forPhone(workspaceId: string, phone: string, name?: string | null): string {
    const n = normalizePhone(phone);
    if (!n) throw badRequest('That does not look like a phone number.');
    const found = this.db.get<{ id: string }>('SELECT id FROM people WHERE workspace_id = ? AND phone = ? ORDER BY created_at LIMIT 1', workspaceId, n);
    if (found) return found.id;
    const id = newId('per');
    const now = nowIso();
    this.db.run('INSERT INTO people (id, workspace_id, name, phone, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, workspaceId, (name ?? '').slice(0, 120) || `+${n}`, n, now, now);
    return id;
  }

  /** Make sure a contact belongs to a person (called for every inbound message). WhatsApp numbers merge people automatically. */
  ensureForContact(workspaceId: string, contactId: string): string {
    const c = this.db.get<any>('SELECT * FROM contacts WHERE id = ? AND workspace_id = ?', contactId, workspaceId);
    if (!c) throw notFound('Contact');
    const phone = c.channel === 'whatsapp' ? normalizePhone(c.external_id) : null;
    if (c.person_id) {
      const p = this.db.get<any>('SELECT * FROM people WHERE id = ?', c.person_id);
      if (p) {
        // fill in what we have learned since the first message
        if ((!p.name || p.name === p.phone || p.name === `+${p.phone}` || p.name === c.external_id) && c.name) this.db.run('UPDATE people SET name = ?, updated_at = ? WHERE id = ?', String(c.name).slice(0, 120), nowIso(), p.id);
        if (!p.phone && phone) this.db.run('UPDATE people SET phone = ? WHERE id = ?', phone, p.id);
        return p.id;
      }
    }
    let personId: string | undefined;
    if (phone) personId = this.db.get<{ id: string }>('SELECT id FROM people WHERE workspace_id = ? AND phone = ? ORDER BY created_at LIMIT 1', workspaceId, phone)?.id;
    if (!personId) {
      personId = newId('per');
      const now = nowIso();
      this.db.run('INSERT INTO people (id, workspace_id, name, phone, created_at, updated_at) VALUES (?,?,?,?,?,?)', personId, workspaceId, String(c.name || c.handle || c.external_id).slice(0, 120), phone, now, now);
    }
    this.db.run('UPDATE contacts SET person_id = ? WHERE id = ?', personId, contactId);
    return personId;
  }

  list(workspaceId: string, opts: { q?: string; tag?: string; limit?: number } = {}) {
    const q = opts.q ? `%${opts.q.replace(/[%_]/g, '')}%` : null;
    const rows = this.db.all<any>(
      `SELECT p.*,
         (SELECT GROUP_CONCAT(DISTINCT c.channel) FROM contacts c WHERE c.person_id = p.id) AS channels,
         (SELECT MAX(cv.last_message_at) FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.person_id = p.id) AS last_activity,
         (SELECT COUNT(*) FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.person_id = p.id) AS conversation_count
       FROM people p WHERE p.workspace_id = ?
         AND (? IS NULL OR p.name LIKE ? OR p.phone LIKE ? OR p.email LIKE ? OR p.notes LIKE ?)
       ORDER BY COALESCE(last_activity, p.updated_at) DESC LIMIT ?`,
      workspaceId,
      q,
      q,
      q,
      q,
      q,
      Math.min(opts.limit ?? 100, 300),
    );
    const out = rows.map((r) => ({ ...this.view(r), channels: r.channels ? String(r.channels).split(',') : [], lastActivity: r.last_activity as string | null, conversationCount: r.conversation_count as number }));
    return opts.tag ? out.filter((p) => p.tags.includes(opts.tag!.toLowerCase())) : out;
  }

  get(workspaceId: string, id: string) {
    const p = this.row(workspaceId, id);
    const contacts = this.db.all<any>('SELECT id, channel, external_id, handle, name FROM contacts WHERE person_id = ? ORDER BY created_at', id).map(camel);
    const conversations = this.db
      .all<any>(
        `SELECT cv.id, cv.channel, cv.status, cv.handler, cv.last_message_at, cv.last_preview, cv.priority FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.person_id = ? ORDER BY cv.last_message_at DESC LIMIT 30`,
        id,
      )
      .map(camel);
    const calls = this.db.all<any>(`SELECT id, channel, direction, status, started_at, duration_sec, summary FROM voice_calls WHERE person_id = ? ORDER BY started_at DESC LIMIT 20`, id).map(camel);
    let bookings: any[] = [];
    try {
      bookings = this.db.all<any>(`SELECT id, service, start_at, end_at, status FROM bookings WHERE person_id = ? ORDER BY start_at DESC LIMIT 20`, id).map(camel);
    } catch {
      /* bookings table arrives with a later migration */
    }
    return { person: this.view(p), contacts, conversations, calls, bookings };
  }

  /** The customer asked us to stop ("STOP"). Follow-ups, reminders and calls respect this from now on. */
  optOut(workspaceId: string, id: string): void {
    const r = this.db.run('UPDATE people SET do_not_contact = 1, updated_at = ? WHERE id = ? AND workspace_id = ? AND do_not_contact = 0', nowIso(), id, workspaceId);
    if (r.changes) this.audit.log({ workspaceId, actor: { type: 'system', name: 'Customer asked to stop' }, action: 'people.opted_out', target: { type: 'person', id } });
  }

  update(workspaceId: string, id: string, patch: PersonPatch, actor: Actor) {
    const p = this.row(workspaceId, id);
    const phone = patch.phone === undefined ? p.phone : patch.phone ? normalizePhone(patch.phone) : null;
    if (patch.phone && !phone) throw badRequest('That does not look like a phone number. Include the country code.');
    this.db.run(
      `UPDATE people SET name = ?, phone = ?, email = ?, notes = ?, tags_json = ?, vip = ?, do_not_contact = ?, updated_at = ? WHERE id = ?`,
      (patch.name ?? p.name).trim().slice(0, 120) || p.name,
      phone,
      patch.email === undefined ? p.email : patch.email ? patch.email.trim().slice(0, 200) : null,
      (patch.notes ?? p.notes).slice(0, 4000),
      toJson(patch.tags ? cleanTags(patch.tags) : parseJson(p.tags_json, [])),
      patch.vip === undefined ? p.vip : patch.vip ? 1 : 0,
      patch.doNotContact === undefined ? p.do_not_contact : patch.doNotContact ? 1 : 0,
      nowIso(),
      id,
    );
    // a VIP flag changes how urgent the open chats are
    if (patch.vip !== undefined && Boolean(p.vip) !== patch.vip) {
      this.db.run(
        `UPDATE conversations SET priority = MIN(3, MAX(priority, 1) + ?) WHERE id IN (SELECT cv.id FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.person_id = ? AND cv.status = 'open' AND cv.waiting_since IS NOT NULL)`,
        patch.vip ? 1 : 0,
        id,
      );
    }
    this.audit.log({ workspaceId, actor, action: 'person.updated', target: { type: 'person', id }, detail: { fields: Object.keys(patch) } });
    return this.get(workspaceId, id);
  }

  /** Move everything from `fromId` onto `intoId` (two profiles that turned out to be the same customer). */
  merge(workspaceId: string, intoId: string, fromId: string, actor: Actor) {
    if (intoId === fromId) throw badRequest('Pick two different customers to merge.');
    const into = this.row(workspaceId, intoId);
    const from = this.row(workspaceId, fromId);
    this.db.tx(() => {
      this.db.run('UPDATE contacts SET person_id = ? WHERE person_id = ?', intoId, fromId);
      this.db.run('UPDATE voice_calls SET person_id = ? WHERE person_id = ?', intoId, fromId);
      try {
        this.db.run('UPDATE bookings SET person_id = ? WHERE person_id = ?', intoId, fromId);
      } catch {
        /* no bookings table yet */
      }
      const tags = cleanTags([...parseJson<string[]>(into.tags_json, []), ...parseJson<string[]>(from.tags_json, [])]);
      const notes = [into.notes, from.notes].filter((x) => x && x.trim()).join('\n\n').slice(0, 4000);
      this.db.run(
        `UPDATE people SET phone = COALESCE(phone, ?), email = COALESCE(email, ?), notes = ?, tags_json = ?, vip = MAX(vip, ?), do_not_contact = MAX(do_not_contact, ?), updated_at = ? WHERE id = ?`,
        from.phone,
        from.email,
        notes,
        toJson(tags),
        from.vip,
        from.do_not_contact,
        nowIso(),
        intoId,
      );
      this.db.run('DELETE FROM people WHERE id = ?', fromId);
    });
    this.audit.log({ workspaceId, actor, action: 'person.merged', target: { type: 'person', id: intoId }, detail: { absorbed: from.name } });
    return this.get(workspaceId, intoId);
  }

  /** Profiles that probably belong together: the same name on different apps. Never merged without a person's say-so. */
  suggestMerges(workspaceId: string) {
    const rows = this.db.all<any>(
      `SELECT p.id, p.name, (SELECT GROUP_CONCAT(DISTINCT c.channel) FROM contacts c WHERE c.person_id = p.id) AS channels
       FROM people p WHERE p.workspace_id = ? AND length(trim(p.name)) >= 3 AND p.name NOT GLOB '+[0-9]*' AND p.name NOT GLOB '[0-9][0-9][0-9][0-9][0-9]*'`,
      workspaceId,
    );
    const groups = new Map<string, any[]>();
    for (const r of rows) {
      const k = String(r.name).trim().toLowerCase().replace(/^@/, '');
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    return [...groups.values()]
      .filter((g) => g.length > 1)
      .map((g) => ({ name: g[0].name as string, people: g.map((x) => ({ id: x.id as string, channels: x.channels ? String(x.channels).split(',') : [] })) }))
      .slice(0, 20);
  }

  /** Plain-text summary an AI employee reads before answering this customer. */
  profileText(workspaceId: string, conversationId: string): string {
    const row = this.db.get<{ person_id: string | null }>(
      `SELECT ct.person_id FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id WHERE cv.id = ? AND cv.workspace_id = ?`,
      conversationId,
      workspaceId,
    );
    return row?.person_id ? this.profileTextForPerson(workspaceId, row.person_id, conversationId) : '';
  }

  profileTextForPerson(workspaceId: string, personId: string, exceptConversationId?: string): string {
    const p = this.db.get<any>('SELECT * FROM people WHERE id = ? AND workspace_id = ?', personId, workspaceId);
    if (!p) return '';
    const lines: string[] = [];
    const tags = parseJson<string[]>(p.tags_json, []);
    lines.push(`Name: ${p.name}${p.vip ? ' (VIP customer: be extra attentive)' : ''}`);
    if (tags.length) lines.push(`Tags: ${tags.join(', ')}`);
    if (p.notes?.trim()) lines.push(`Team notes: ${p.notes.trim().slice(0, 600)}`);
    const channels = this.db.all<{ channel: string }>('SELECT DISTINCT channel FROM contacts WHERE person_id = ?', personId).map((c) => c.channel);
    if (channels.length > 1) lines.push(`Also talks to us on: ${channels.join(', ')}`);
    const earlier = this.db.all<{ channel: string; last_message_at: string; last_preview: string | null }>(
      `SELECT cv.channel, cv.last_message_at, cv.last_preview FROM conversations cv JOIN contacts c ON c.id = cv.contact_id
       WHERE c.person_id = ? AND cv.id != ? ORDER BY cv.last_message_at DESC LIMIT 3`,
      personId,
      exceptConversationId ?? '',
    );
    for (const e of earlier) lines.push(`Earlier (${e.channel}, ${e.last_message_at.slice(0, 10)}): ${(e.last_preview ?? '').slice(0, 140)}`);
    const calls = this.db.all<{ started_at: string; summary: string | null }>(`SELECT started_at, summary FROM voice_calls WHERE person_id = ? AND summary IS NOT NULL ORDER BY started_at DESC LIMIT 2`, personId);
    for (const c of calls) lines.push(`Phone call (${c.started_at.slice(0, 10)}): ${String(c.summary).slice(0, 200)}`);
    try {
      const b = this.db.all<{ service: string; start_at: string; status: string }>(`SELECT service, start_at, status FROM bookings WHERE person_id = ? ORDER BY start_at DESC LIMIT 2`, personId);
      for (const x of b) lines.push(`Booking: ${x.service} at ${x.start_at} (${x.status})`);
    } catch {
      /* optional */
    }
    return lines.join('\n');
  }
}
