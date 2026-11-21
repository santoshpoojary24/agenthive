import type { ChatEvent, EventsPage, FileMeta, Question, Session, SessionStatus } from './types.ts';

export type ItemKind = 'user' | 'status' | 'thinking' | 'message' | 'question' | 'plan' | 'file' | 'review' | 'done' | 'error';
const KINDS = new Set<string>(['user', 'status', 'thinking', 'message', 'question', 'plan', 'file', 'review', 'done', 'error']);

export interface Item {
  id: number;
  turn: number;
  kind: ItemKind;
  agent: string;
  text: string;
  data: Record<string, any> | null;
}

/** Everything the chat page needs to draw itself. The server's events are the only source of truth. */
export interface ChatView {
  sessionId: string | null;
  title: string;
  status: SessionStatus | 'idle';
  stage: string;
  lastId: number;
  items: Item[];
  /** What the team is doing right now ("Architect: Designing the solution…"), or null. */
  activity: { agent: string; text: string } | null;
  questions: Question[];
  files: Record<string, FileMeta & { action?: string }>;
  error: string | null;
  connection: 'ok' | 'offline';
}

export const emptyView = (): ChatView => ({ sessionId: null, title: 'New chat', status: 'idle', stage: '', lastId: 0, items: [], activity: null, questions: [], files: {}, error: null, connection: 'ok' });

export function viewFromSession(s: Session): ChatView {
  return { ...emptyView(), sessionId: s.id, title: s.title, status: s.status, stage: s.stage, questions: s.questions, error: s.error };
}

/** Adds one event. Repeats and old events are ignored, and kinds this version does not know are skipped quietly. */
export function applyEvent(v: ChatView, e: ChatEvent): ChatView {
  if (e.id <= v.lastId) return v;
  const next: ChatView = { ...v, lastId: e.id };
  if (!KINDS.has(e.kind)) return next;
  const kind = e.kind as ItemKind;
  if (kind === 'status') {
    if (e.agent === 'System') next.items = [...v.items, toItem(e, kind)];
    else next.activity = { agent: e.agent, text: e.text };
    return next;
  }
  next.activity = null; // any real result means the previous "now doing…" line is finished
  next.items = [...v.items, toItem(e, kind)];
  if (kind === 'file' && e.data?.path) next.files = { ...v.files, [String(e.data.path)]: { ...(v.files[String(e.data.path)] ?? ({} as any)), path: String(e.data.path), purpose: String(e.data.purpose ?? ''), bytes: Number(e.data.bytes ?? 0), action: String(e.data.action ?? '') } };
  return next;
}

export function applyPage(v: ChatView, page: EventsPage): ChatView {
  let next = v;
  for (const e of page.events) next = applyEvent(next, e);
  const live = page.status === 'running';
  return { ...next, status: page.status, stage: page.stage, questions: page.questions, activity: live ? next.activity : null, lastId: Math.max(next.lastId, page.lastId), connection: 'ok', error: page.status === 'failed' ? next.items.filter((i) => i.kind === 'error').at(-1)?.text ?? next.error : null };
}

const toItem = (e: ChatEvent, kind: ItemKind): Item => ({ id: e.id, turn: e.turn, kind, agent: e.agent, text: e.text, data: e.data });

export const isLive = (v: ChatView) => v.status === 'running' || v.status === 'awaiting_answer';
