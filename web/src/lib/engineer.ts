// The AI Engineer chat, as the website sees it. Pure functions only (no React, no network) so they can be tested.
// The contract is docs/ENGINEER_API.md.

export type EngStatus = 'running' | 'awaiting_answer' | 'done' | 'failed' | 'cancelled';
export type EngStage = 'clarify' | 'plan' | 'code' | 'review' | 'fix' | 'done';

export interface EngQuestion {
  id: string;
  question: string;
  why?: string;
  options?: string[];
}
export interface EngSession {
  id: string;
  title: string;
  status: EngStatus;
  stage: EngStage;
  turn: number;
  source: 'web' | 'vscode';
  aiProvider?: string | null;
  aiModel?: string | null;
  error: string | null;
  llmCalls: number;
  questions?: EngQuestion[];
  mine: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface EngFileMeta {
  path: string;
  purpose: string;
  kind: string;
  version: number;
  bytes: number;
  updatedAt: string;
}
export interface EngFile extends EngFileMeta {
  content: string;
}
export interface EngEvent {
  id: number;
  turn: number;
  agent: string;
  kind: 'user' | 'status' | 'thinking' | 'message' | 'question' | 'plan' | 'file' | 'review' | 'done' | 'error' | string;
  text: string;
  data: any;
  createdAt: string;
}

/** Still being worked on (so the page keeps asking the server what happened). */
export const isLive = (s: EngStatus | undefined) => s === 'running' || s === 'awaiting_answer';

/** Adds new events to what is already shown. Ids only go up; an event that arrives twice is shown once. */
export function mergeEvents(have: EngEvent[], incoming: EngEvent[]): EngEvent[] {
  if (!incoming.length) return have;
  const seen = new Set(have.map((e) => e.id));
  const fresh = incoming.filter((e) => !seen.has(e.id));
  if (!fresh.length) return have;
  return [...have, ...fresh].sort((a, b) => a.id - b.id);
}

/** What the team is doing this second, if a model call is running: the last event, when it is a "now doing" line. */
export function liveActivity(events: EngEvent[], status: EngStatus | undefined): string | null {
  if (status !== 'running') return null;
  const last = events[events.length - 1];
  return last && last.kind === 'status' ? last.text : null;
}

/** One block of the conversation: what the developer wrote, or one role's run of consecutive events. */
export interface Block {
  key: string;
  who: 'you' | 'team' | 'system';
  agent: string;
  turn: number;
  events: EngEvent[];
}

/**
 * Turns the event list into blocks for the page. "Now doing" lines are not part of the record (they are shown live), and
 * consecutive events from the same role are put together so each role speaks once, with its notes and files beneath.
 */
export function buildBlocks(events: EngEvent[]): Block[] {
  const blocks: Block[] = [];
  for (const e of events) {
    if (e.kind === 'status') continue;
    const who: Block['who'] = e.kind === 'user' ? 'you' : e.agent === 'System' || e.kind === 'error' ? 'system' : 'team';
    const last = blocks[blocks.length - 1];
    const agent = who === 'you' ? 'You' : e.agent;
    if (last && last.who === who && last.agent === agent && last.turn === e.turn && who === 'team') {
      last.events.push(e);
      continue;
    }
    blocks.push({ key: `b${e.id}`, who, agent, turn: e.turn, events: [e] });
  }
  return blocks;
}

/** The paths of the files the team wrote in this chat, in the order they first appeared, and how many times each was touched. */
export function filesTouched(events: EngEvent[]): { path: string; times: number }[] {
  const order: string[] = [];
  const times = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== 'file') continue;
    const p = typeof e.data?.path === 'string' ? e.data.path : null;
    if (!p) continue;
    if (!times.has(p)) order.push(p);
    times.set(p, (times.get(p) ?? 0) + 1);
  }
  return order.map((path) => ({ path, times: times.get(path) ?? 1 }));
}

/** The words for the badge on a chat. Plain language, no internal names. */
export function statusLabel(s: Pick<EngSession, 'status' | 'stage'>): string {
  switch (s.status) {
    case 'awaiting_answer':
      return 'Needs your answers';
    case 'done':
      return 'Finished';
    case 'failed':
      return 'Stopped';
    case 'cancelled':
      return 'Cancelled';
    default:
      return (
        { clarify: 'Understanding the request', plan: 'Planning', code: 'Writing code', review: 'Reviewing', fix: 'Fixing issues', done: 'Finishing' }[s.stage] ?? 'Working'
      );
  }
}

/** The role names in the order the work moves through them, for the progress strip. */
export const ROLES = ['Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer'] as const;

/** Which role is working for a given stage (the Tester runs alongside the Developer in the code stage). */
export function activeRole(stage: EngStage, status: EngStatus): (typeof ROLES)[number] | null {
  if (status !== 'running') return null;
  const map: Record<EngStage, (typeof ROLES)[number] | null> = { clarify: 'Analyst', plan: 'Architect', code: 'Developer', review: 'Reviewer', fix: 'Developer', done: null };
  return map[stage] ?? null;
}

/** A file name that is safe to hand to the browser as a download name (no folders, nothing odd). */
export function downloadName(path: string): string {
  const base = path.split('/').filter(Boolean).pop() ?? 'file.txt';
  const clean = base.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return clean || 'file.txt';
}

/** "12 lines" / "1.4 KB" for a file row. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The answers to send: only the questions the person actually answered. A question left out means "you decide". */
export function answersToSend(questions: EngQuestion[], picked: Record<string, string>): { id: string; answer: string }[] {
  const out: { id: string; answer: string }[] = [];
  for (const q of questions) {
    const a = (picked[q.id] ?? '').trim();
    if (a) out.push({ id: q.id, answer: a.slice(0, 1000) });
  }
  return out;
}

/** How long to wait before asking the server again, so a stuck connection never turns into a flood of requests. */
export function backoffMs(failures: number, gotEvents: boolean): number {
  if (failures > 0) return Math.min(15_000, 1500 * 2 ** (failures - 1));
  return gotEvents ? 0 : 400;
}

/** The code shown for a pairing request, as the editor displays it (letters and digits, one dash). */
export const normalizeCode = (raw: string | null | undefined): string | null => {
  const s = (raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
};
