import { formatMoney } from './currency';
const rtf = typeof Intl !== 'undefined' && 'RelativeTimeFormat' in Intl ? new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' }) : null;

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const s = Math.round((t - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return 'just now';
  const units: [number, Intl.RelativeTimeFormatUnit][] = [
    [60, 'second'],
    [3600, 'minute'],
    [86400, 'hour'],
    [86400 * 7, 'day'],
    [86400 * 30, 'week'],
    [86400 * 365, 'month'],
  ];
  const div = [1, 60, 3600, 86400, 86400 * 7, 86400 * 30];
  for (let i = 0; i < units.length; i++) {
    if (abs < units[i][0]) return rtf ? rtf.format(Math.round(s / div[i]), units[i][1]) : `${Math.round(abs / div[i])} ${units[i][1]}s ${s < 0 ? 'ago' : 'from now'}`;
  }
  return rtf ? rtf.format(Math.round(s / (86400 * 365)), 'year') : new Date(iso).toLocaleDateString();
}

export const dateTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
export const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
};
export const timeOfDay = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** Money is stored in US dollars and shown in the currency the person picked (rupees by default). See lib/currency.ts. */
export const money = (usd: number | null | undefined): string => formatMoney(usd);
export const count = (n: number) => n.toLocaleString();
export const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('') || '?';

export const greeting = (d = new Date()) => {
  const h = d.getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

/** Readable contrast color for text on a hex background. */
export function onColor(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.62 ? '#15181f' : '#ffffff';
}

export const CHANNEL_LABEL: Record<string, string> = { instagram: 'Instagram', whatsapp: 'WhatsApp', telegram: 'Telegram', gmail: 'Gmail' };
export const labelize = (s: string) => s.replace(/[_.-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const ACTION_LABEL: Record<string, string> = {
  'task.completed': 'finished a task',
  'task.failed': 'could not finish a task',
  'task.created': 'started a task',
  'task.test_started': 'ran a practice task',
  'knowledge.added': 'added to the knowledge base',
  'knowledge.removed': 'removed a document',
  'agent.created': 'hired an employee',
  'agent.updated': 'updated an employee',
  'agent.removed': 'removed an employee',
  'connection.created': 'connected an app',
  'connection.removed': 'disconnected an app',
  'approval.approved': 'approved a request',
  'approval.rejected': 'declined a request',
};
export const describeAction = (a: string) => ACTION_LABEL[a] ?? labelize(a).toLowerCase();

/** "@name" for an Instagram-style handle, whether or not it already starts with @. */
export const atHandle = (h: string | null | undefined): string => (h ? (h.startsWith('@') ? h : `@${h}`) : '');

/** A readable one-line result for a finished task. Reply tasks return JSON; show what was actually said. */
export function taskResultText(t: { resultText: string | null; resultJson?: any }): string {
  const j = t.resultJson;
  if (j && typeof j === 'object' && typeof j.reply === 'string') return j.escalate ? `${j.reply}\n\n(Handed over to your team${j.reason ? `: ${j.reason}` : ''}.)` : j.reply;
  return t.resultText ?? '';
}
