import fs from 'node:fs';
import path from 'node:path';
import { cleanRelPath, resolveInside } from './paths.ts';

/** Turns a session title into a safe single-level project subfolder name. */
export function defaultProjectFolder(title: string | null | undefined, fallback = 'agenthive-project'): string {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const checked = cleanRelPath(slug);
  return checked.ok ? checked.rel : fallback;
}

export interface PlanItem {
  path: string;
  abs: string;
  action: 'create' | 'update' | 'same' | 'refused';
  reason?: string;
  content: string;
  /** What is on disk now (for updates), so a difference can be shown. */
  existing: string | null;
}

/** Decides, file by file, what applying would do. Writes nothing. */
export function planApply(root: string, files: { path: string; content: string }[]): PlanItem[] {
  return files.map((f) => {
    const r = resolveInside(root, f.path);
    if (!r.ok) return { path: f.path, abs: '', action: 'refused', reason: r.reason, content: f.content, existing: null };
    let existing: string | null = null;
    try {
      existing = fs.readFileSync(r.abs, 'utf8');
    } catch {
      existing = null;
    }
    const action = existing === null ? 'create' : existing === f.content ? 'same' : 'update';
    return { path: f.path, abs: r.abs, action, content: f.content, existing };
  });
}

export interface ApplyResult {
  written: string[];
  failed: { path: string; reason: string }[];
}

/**
 * Writes the chosen items. The location is checked again right before each write (the folder could have changed since
 * the plan was made). Nothing is ever executed.
 */
export function applyItems(root: string, items: PlanItem[]): ApplyResult {
  const out: ApplyResult = { written: [], failed: [] };
  for (const it of items) {
    if (it.action === 'refused' || it.action === 'same') continue;
    const again = resolveInside(root, it.path);
    if (!again.ok) {
      out.failed.push({ path: it.path, reason: again.reason });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(again.abs), { recursive: true });
      fs.writeFileSync(again.abs, it.content, 'utf8');
      out.written.push(it.path);
    } catch (e) {
      out.failed.push({ path: it.path, reason: e instanceof Error ? e.message : 'could not write the file' });
    }
  }
  return out;
}
