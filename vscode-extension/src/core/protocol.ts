import type { ChatView } from './reducer.ts';

/** Messages the chat page may send to the extension. Anything else is ignored. */
export type FromWebview =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'answer'; answers: { id: string; answer: string }[] }
  | { type: 'stop' }
  | { type: 'retry' }
  | { type: 'newChat' }
  | { type: 'review'; path: string }
  | { type: 'apply'; paths: string[] | 'all' }
  | { type: 'copy'; text: string }
  | { type: 'terminal'; command: string }
  | { type: 'openChat'; id: string }
  | { type: 'setContext'; which: 'names' | 'active'; value: boolean };

/** Messages the extension sends to the chat page. */
export type ToWebview =
  | { type: 'view'; view: ChatView; sessions: { id: string; title: string; status: string }[]; context: { names: boolean; active: boolean } }
  | { type: 'toast'; level: 'info' | 'error'; text: string };

const str = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;

/** Checks a message from the chat page by hand. The page is trusted less than the extension, so nothing is assumed. */
export function parseFromWebview(raw: unknown): FromWebview | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case 'ready':
    case 'stop':
    case 'retry':
    case 'newChat':
      return { type: m.type };
    case 'send':
      return str(m.text, 8000) && m.text.trim().length > 0 ? { type: 'send', text: m.text } : null;
    case 'answer': {
      if (!Array.isArray(m.answers) || m.answers.length > 8) return null;
      const answers: { id: string; answer: string }[] = [];
      for (const a of m.answers) {
        if (!a || typeof a !== 'object' || !str((a as any).id, 40) || !str((a as any).answer, 1000)) return null;
        answers.push({ id: (a as any).id, answer: (a as any).answer });
      }
      return { type: 'answer', answers };
    }
    case 'review':
      return str(m.path, 200) ? { type: 'review', path: m.path } : null;
    case 'apply': {
      if (m.paths === 'all') return { type: 'apply', paths: 'all' };
      if (!Array.isArray(m.paths) || m.paths.length > 60 || !m.paths.every((p) => str(p, 200))) return null;
      return { type: 'apply', paths: m.paths as string[] };
    }
    case 'copy':
      return str(m.text, 4000) ? { type: 'copy', text: m.text } : null;
    case 'terminal':
      return str(m.command, 1000) && !/[\r\n]/.test(m.command) ? { type: 'terminal', command: m.command } : null;
    case 'openChat':
      return str(m.id, 60) ? { type: 'openChat', id: m.id } : null;
    case 'setContext':
      return (m.which === 'names' || m.which === 'active') && typeof m.value === 'boolean' ? { type: 'setContext', which: m.which, value: m.value } : null;
    default:
      return null;
  }
}
