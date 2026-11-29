import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { notFound } from '../lib/errors.ts';

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const DAYS: Day[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export interface Hours {
  open: string;
  close: string;
}

/** Every "how should this workspace behave" switch added with the team-productivity features, with safe defaults. */
export interface FeatureSettings {
  routing: { slaMinutes: number; aiResumeHours: number };
  copilot: { autoSuggest: boolean };
  followups: { enabled: boolean; afterHours: number; max: number; agentId: string | null };
  booking: {
    enabled: boolean;
    hours: Record<Day, Hours | null>;
    slotMinutes: number;
    bufferMinutes: number;
    services: { name: string; minutes: number }[];
    reminderHours: number;
    calendarConnectionId: string | null;
  };
  handoff: { phones: { name: string; number: string }[] };
  recap: { email: string; whatsapp: string };
  calls: { quietStart: string; quietEnd: string };
  brand: { name: string; color: string };
}

const weekday: Hours = { open: '09:00', close: '18:00' };
export const DEFAULTS: FeatureSettings = {
  routing: { slaMinutes: 30, aiResumeHours: 12 },
  copilot: { autoSuggest: true },
  followups: { enabled: false, afterHours: 4, max: 1, agentId: null },
  booking: {
    enabled: false,
    hours: { mon: weekday, tue: weekday, wed: weekday, thu: weekday, fri: weekday, sat: { open: '10:00', close: '14:00' }, sun: null },
    slotMinutes: 30,
    bufferMinutes: 0,
    services: [{ name: 'Appointment', minutes: 30 }],
    reminderHours: 24,
    calendarConnectionId: null,
  },
  handoff: { phones: [] },
  recap: { email: '', whatsapp: '' },
  calls: { quietStart: '21:00', quietEnd: '09:00' },
  brand: { name: '', color: '' },
};

type Section = keyof FeatureSettings;

export class WsSettings {
  constructor(private readonly db: Db) {}

  private raw(workspaceId: string): Record<string, any> {
    const r = this.db.get<{ settings_json: string }>('SELECT settings_json FROM workspaces WHERE id = ?', workspaceId);
    if (!r) throw notFound('Workspace');
    return parseJson(r.settings_json, {});
  }

  /** All feature settings, with defaults filled in for anything not saved yet. */
  get(workspaceId: string): FeatureSettings {
    const raw = this.raw(workspaceId);
    const out: any = {};
    for (const k of Object.keys(DEFAULTS) as Section[]) out[k] = { ...(DEFAULTS[k] as object), ...(raw[k] ?? {}) };
    return out as FeatureSettings;
  }

  section<K extends Section>(workspaceId: string, key: K): FeatureSettings[K] {
    return this.get(workspaceId)[key];
  }

  /** Replace one or more sections (each already validated by the route). */
  patch(workspaceId: string, patch: Partial<FeatureSettings>): FeatureSettings {
    const raw = this.raw(workspaceId);
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && k in DEFAULTS) raw[k] = { ...(raw[k] ?? {}), ...(v as object) };
    this.db.run('UPDATE workspaces SET settings_json = ?, updated_at = ? WHERE id = ?', toJson(raw), nowIso(), workspaceId);
    return this.get(workspaceId);
  }
}

/** "HH:MM" -> minutes since midnight (NaN when malformed). */
export function hm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

/** The local weekday + minutes since midnight in a time zone. */
export function localParts(date: Date, tz: string): { day: Day; minutes: number; ymd: string } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  }
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = g('weekday').slice(0, 3).toLowerCase() as Day;
  return { day, minutes: Number(g('hour')) * 60 + Number(g('minute')), ymd: `${g('year')}-${g('month')}-${g('day')}` };
}
