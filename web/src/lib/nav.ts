import { useSyncExternalStore } from 'react';
import { Activity, BookOpen, CalendarCheck, Contact, Inbox, Phone, ShieldCheck, Users, type LucideIcon } from 'lucide-react';
import { store } from './storage';

/** Everything that is about running your own business (as opposed to building automations or connecting apps). */
export interface CompanyItem {
  key: string;
  /** The page, relative to the workspace. */
  to: string;
  label: string;
  blurb: string;
  icon: LucideIcon;
  count?: 'inboxUnread' | 'approvalsPending';
  signal?: boolean;
}

export const COMPANY_ITEMS: CompanyItem[] = [
  { key: 'inbox', to: 'inbox', label: 'Inbox', blurb: 'Customer chats your team is handling, and the ones that need you.', icon: Inbox, count: 'inboxUnread' },
  { key: 'approvals', to: 'approvals', label: 'Approvals', blurb: 'Things your AI team wants your OK for before it does them.', icon: ShieldCheck, count: 'approvalsPending', signal: true },
  { key: 'people', to: 'people', label: 'Customers', blurb: 'Everyone who wrote or called, as one profile each.', icon: Contact },
  { key: 'bookings', to: 'bookings', label: 'Bookings', blurb: 'Appointments, your opening hours, and your booking page.', icon: CalendarCheck },
  { key: 'team', to: 'team', label: 'Your team', blurb: 'Your AI employees: what they do, and how they are doing.', icon: Users },
  { key: 'calls', to: 'calls', label: 'Calls', blurb: 'Phone and voice calls, with summaries and messages left.', icon: Phone },
  { key: 'knowledge', to: 'knowledge', label: 'Knowledge', blurb: 'What your team knows about your business, and what it still lacks.', icon: BookOpen },
  { key: 'activity', to: 'activity', label: 'Activity', blurb: 'A record of what happened and who did it.', icon: Activity },
];

const FIRST_SEGMENTS = new Set(COMPANY_ITEMS.map((i) => i.to));
/** Is this workspace-relative path one of the company areas? ("inbox", "people/abc", "team/xyz") */
export const isCompanyPath = (rel: string) => FIRST_SEGMENTS.has(rel.split('/')[0] ?? '');

/* ---------------------- what the person chose to keep in the sidebar ---------------------- */
export interface SidebarPrefs {
  /** Company areas shown directly in the sidebar, in the order pinned. */
  pins: string[];
  /** Show the AI employees (with what they are doing) under the menu. */
  roster: boolean;
}
const DEFAULT: SidebarPrefs = { pins: [], roster: false };
const keyOf = (wid: string) => `ah.nav.${wid}`;
const cache = new Map<string, SidebarPrefs>();
const listeners = new Set<() => void>();

function read(wid: string): SidebarPrefs {
  const hit = cache.get(wid);
  if (hit) return hit;
  const raw = store.json<Partial<SidebarPrefs>>(keyOf(wid), {});
  const pins = Array.isArray(raw.pins) ? [...new Set(raw.pins.filter((k): k is string => typeof k === 'string' && COMPANY_ITEMS.some((i) => i.key === k)))] : [];
  const v = { pins, roster: raw.roster === true };
  cache.set(wid, v);
  return v;
}
function write(wid: string, v: SidebarPrefs) {
  cache.set(wid, v);
  store.setJson(keyOf(wid), v);
  listeners.forEach((l) => l());
}

export const togglePin = (wid: string, key: string) => {
  const cur = read(wid);
  write(wid, { ...cur, pins: cur.pins.includes(key) ? cur.pins.filter((k) => k !== key) : [...cur.pins, key] });
};
export const setRoster = (wid: string, on: boolean) => write(wid, { ...read(wid), roster: on });
export const resetSidebar = (wid: string) => write(wid, { ...DEFAULT });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export function useSidebarPrefs(wid: string): SidebarPrefs {
  return useSyncExternalStore(subscribe, () => read(wid), () => DEFAULT);
}

/** For tests. */
export const forgetSidebarCache = () => cache.clear();
