import { useWs } from './session';
import { useAction, useWQuery } from './query';

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const DAYS: { key: Day; label: string }[] = [
  { key: 'mon', label: 'Monday' },
  { key: 'tue', label: 'Tuesday' },
  { key: 'wed', label: 'Wednesday' },
  { key: 'thu', label: 'Thursday' },
  { key: 'fri', label: 'Friday' },
  { key: 'sat', label: 'Saturday' },
  { key: 'sun', label: 'Sunday' },
];

export interface FeatureSettings {
  routing: { slaMinutes: number; aiResumeHours: number };
  copilot: { autoSuggest: boolean };
  followups: { enabled: boolean; afterHours: number; max: number; agentId: string | null };
  booking: {
    enabled: boolean;
    hours: Record<Day, { open: string; close: string } | null>;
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

/** The workspace's feature switches, and a way to save part of them. */
export function useFeatures() {
  const { api } = useWs();
  const q = useWQuery<FeatureSettings>('/settings/features');
  const save = useAction((patch: Partial<{ [K in keyof FeatureSettings]: Partial<FeatureSettings[K]> }>) => api.put<FeatureSettings>('/settings/features', patch), { invalidate: ['/settings/features'], success: 'Saved.' });
  return { q, settings: q.data, save };
}
