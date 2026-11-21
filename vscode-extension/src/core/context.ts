import { cleanRelPath } from './paths.ts';
import type { ChatContext } from './types.ts';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage', 'target', '.idea', '.vscode']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|tar|7z|rar|exe|dll|so|dylib|bin|mp[34]|mov|avi|wav|woff2?|ttf|otf|eot|class|jar|pyc|sqlite|db|lock)$/i;

export const MAX_NAMES = 400;
export const MAX_ACTIVE_CHARS = 12_000;

/** Turns the lines of a .gitignore into a simple test. Handles the common cases (names, `*.ext`, `/folder`), not every rule. */
export function gitignoreMatcher(text: string): (rel: string) => boolean {
  const rules: RegExp[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const anchored = line.startsWith('/') || line.slice(0, -1).includes('/');
    const body = line.replace(/^\//, '').replace(/\/$/, '');
    const re = body
      .split('*')
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*');
    rules.push(new RegExp(anchored ? `^${re}(/|$)` : `(^|/)${re}(/|$)`));
  }
  return (rel) => rules.some((r) => r.test(rel));
}

/**
 * What the editor shares with the AI, and nothing more: file *names* (if allowed) and the text of the active file
 * (if allowed). Secrets, dependency folders, binary files and anything in .gitignore never leave the machine.
 */
export function buildContext(input: { names?: string[]; active?: { path: string; content: string } | null; ignored?: (rel: string) => boolean }, allow: { names: boolean; active: boolean }): ChatContext {
  const ctx: ChatContext = { note: 'Opened from VS Code' };
  const keep = (rel: string): string | null => {
    const c = cleanRelPath(rel);
    if (!c.ok) return null;
    const segs = c.rel.split('/');
    if (segs.slice(0, -1).some((s) => SKIP_DIRS.has(s.toLowerCase()))) return null;
    if (BINARY.test(c.rel) || input.ignored?.(c.rel)) return null;
    return c.rel;
  };
  if (allow.names && input.names?.length) {
    const seen = new Set<string>();
    for (const n of input.names) {
      const k = keep(n);
      if (k && !seen.has(k)) seen.add(k);
      if (seen.size >= MAX_NAMES) break;
    }
    ctx.tree = [...seen].sort();
  }
  if (allow.active && input.active) {
    const k = keep(input.active.path);
    if (k) ctx.files = [{ path: k, content: input.active.content.slice(0, MAX_ACTIVE_CHARS) }];
  }
  return ctx;
}
