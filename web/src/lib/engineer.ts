// The AI Engineer chat, as the website sees it. Pure functions only (no React, no network) so they can be tested.
// The contract is docs/ENGINEER_API.md.

export type EngStatus = 'running' | 'awaiting_answer' | 'done' | 'failed' | 'cancelled';
export type EngStage = 'manager' | 'clarify' | 'plan' | 'code' | 'review' | 'fix' | 'done';
export type WorkflowRole = 'Manager' | 'Analyst' | 'Architect' | 'Developer' | 'Tester' | 'Reviewer';

export interface EngWorkflowStep {
  id: string;
  name: string;
  role: WorkflowRole;
  enabled: boolean;
  specialty: string;
  instructions: string;
  profileId: string | null;
  aiProvider: string | null;
  aiModel: string | null;
}

export interface EngWorkflow {
  name: string;
  steps: EngWorkflowStep[];
  isDefault: boolean;
  updatedAt?: string;
}

export interface EngWorkflowPreset {
  id: string;
  name: string;
  description: string;
  audience: string;
  steps: Omit<EngWorkflowStep, 'profileId' | 'aiProvider' | 'aiModel'>[];
}

export interface EngSessionStepRef {
  id: string;
  name: string;
  role: WorkflowRole;
}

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
  profileId?: string | null;
  profileName?: string | null;
  workflowSteps?: EngSessionStepRef[];
  activeStepIndex?: number | null;
  activeStepName?: string | null;
  error: string | null;
  llmCalls: number;
  questions?: EngQuestion[];
  mine: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EngProfile {
  id: string;
  name: string;
  specialty: string;
  description: string;
  stack: string;
  instructions: string;
  avatarColor: string;
  aiProvider: string | null;
  aiModel: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EngProfileTemplate {
  id: string;
  name: string;
  specialty: string;
  description: string;
  stack: string;
  instructions: string;
  avatarColor: string;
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
        { manager: 'Manager replying', clarify: 'Understanding the request', plan: 'Planning', code: 'Writing code', review: 'Reviewing', fix: 'Fixing issues', done: 'Finishing' }[s.stage] ?? 'Working'
      );
  }
}

/** The role names in the order the work moves through them, for the progress strip. */
export const ROLES = ['Manager', 'Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer'] as const;

/** Which role is working for a given stage (the Tester runs alongside the Developer in the code stage). */
export function activeRole(stage: EngStage, status: EngStatus, activityBy?: string | null): (typeof ROLES)[number] | null {
  if (status !== 'running') return null;
  if (stage === 'code' && activityBy === 'Tester') return 'Tester';
  const map: Record<EngStage, (typeof ROLES)[number] | null> = { manager: 'Manager', clarify: 'Analyst', plan: 'Architect', code: 'Developer', review: 'Reviewer', fix: 'Developer', done: null };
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

/**
 * Bundles the session's generated HTML, CSS, and JS files into a standalone HTML document
 * so static websites can be previewed safely inside a sandboxed iframe.
 */
export function buildWebsitePreviewHtml(
  files: Pick<EngFile, 'path' | 'content'>[],
  preferredEntryPath?: string,
): { entryPath: string; html: string; htmlPaths: string[] } | null {
  if (!files.length) return null;
  const norm = (p: string) => p.replace(/^\.?\//, '').replace(/\\/g, '/').toLowerCase();
  const byNorm = new Map(files.map((f) => [norm(f.path), f]));
  const htmlFiles = files.filter((f) => /\.html?$/i.test(f.path));
  const entry =
    (preferredEntryPath ? byNorm.get(norm(preferredEntryPath)) : undefined) ??
    byNorm.get('index.html') ??
    byNorm.get('public/index.html') ??
    htmlFiles[0];
  if (!entry) return null;

  const entryDir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
  const resolveAsset = (ref: string) => {
    const clean = ref.trim().split('#')[0]!.split('?')[0]!;
    if (!clean || /^(?:https?:|data:|mailto:|tel:|\/\/)/i.test(clean)) return null;
    const stripped = clean.replace(/^\.?\//, '');
    return (
      byNorm.get(norm(entryDir + stripped)) ??
      byNorm.get(norm(stripped)) ??
      null
    );
  };

  let html = entry.content;
  const inlinedCss = new Set<string>();
  const inlinedJs = new Set<string>();

  // Replace relative <link rel="stylesheet" href="..."> tags with inline <style>
  html = html.replace(/<link\b([^>]*?)\bhref=(["'])([^"']+)\2([^>]*)>/gi, (full, before, _q, href, after) => {
    const attrs = `${before} ${after}`.toLowerCase();
    if (attrs.includes('rel=') && !attrs.includes('stylesheet')) return full;
    const asset = resolveAsset(href);
    if (!asset || !/\.css$/i.test(asset.path)) return full;
    inlinedCss.add(norm(asset.path));
    return `<style data-file="${asset.path}">\n${asset.content}\n</style>`;
  });

  // Replace relative <script src="..."></script> tags with inline <script>
  html = html.replace(/<script\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>\s*<\/script>/gi, (full, _before, _q, src) => {
    const asset = resolveAsset(src);
    if (!asset || !/\.[cm]?js$/i.test(asset.path)) return full;
    inlinedJs.add(norm(asset.path));
    const safeJs = asset.content.replace(/<\/script/gi, '<\\/script');
    return `<script data-file="${asset.path}">\n${safeJs}\n</script>`;
  });

  // If no explicit CSS/JS matched (e.g. partial snippet), attach root sibling styles/scripts
  const extraCss = files.filter((f) => /\.css$/i.test(f.path) && !inlinedCss.has(norm(f.path)));
  const extraJs = files.filter((f) => /\.[cm]?js$/i.test(f.path) && !/\.(test|spec)\./i.test(f.path) && !inlinedJs.has(norm(f.path)));
  if (extraCss.length && !inlinedCss.size) {
    const block = extraCss.map((f) => `<style data-file="${f.path}">\n${f.content}\n</style>`).join('\n');
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${block}\n</head>`) : `${block}\n${html}`;
  }
  if (extraJs.length && !inlinedJs.size) {
    const block = extraJs.map((f) => `<script data-file="${f.path}">\n${f.content.replace(/<\/script/gi, '<\\/script')}\n</script>`).join('\n');
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${block}\n</body>`) : `${html}\n${block}`;
  }

  return { entryPath: entry.path, html, htmlPaths: htmlFiles.map((f) => f.path) };
}

/* ------------------------------ workflow editing helpers (pure) ------------------------------ */

export const WORKFLOW_ROLE_LIST: WorkflowRole[] = ['Manager', 'Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer'];

export const WORKFLOW_ROLE_DETAILS: Record<WorkflowRole, { description: string; defaultSpecialty: string; color: string }> = {
  Manager: {
    description: 'Chats directly on greetings & questions; hands real build requests to the team.',
    defaultSpecialty: 'Triage, direct conversation & build handoff',
    color: '#1A7F64',
  },
  Analyst: {
    description: 'Reviews requirements, lists smart assumptions, and asks clarifying questions.',
    defaultSpecialty: 'Requirements analysis & clarifying questions',
    color: '#2F6FED',
  },
  Architect: {
    description: 'Selects stack & plans every project file in dependency order.',
    defaultSpecialty: 'System architecture & file planning',
    color: '#7A4FD0',
  },
  Developer: {
    description: 'Writes application code, styles, UI, config, and docs.',
    defaultSpecialty: 'Full application code implementation',
    color: '#0E8A6B',
  },
  Tester: {
    description: 'Authors automated test suites for normal, edge, and failure cases.',
    defaultSpecialty: 'Automated test authoring & verification cases',
    color: '#C26A00',
  },
  Reviewer: {
    description: 'Audits all files for bugs, mismatched imports, and security issues.',
    defaultSpecialty: 'Code review, bug audit & security checks',
    color: '#B83A5B',
  },
};

export function createWorkflowStep(
  role: WorkflowRole,
  overrides: Partial<EngWorkflowStep> = {},
): EngWorkflowStep {
  return {
    id: overrides.id ?? `wf_${role.toLowerCase()}_${Math.random().toString(36).slice(2, 8)}`,
    name: overrides.name ?? role,
    role,
    enabled: overrides.enabled ?? true,
    specialty: overrides.specialty ?? WORKFLOW_ROLE_DETAILS[role].defaultSpecialty,
    instructions: overrides.instructions ?? '',
    profileId: overrides.profileId ?? null,
    aiProvider: overrides.aiProvider ?? null,
    aiModel: overrides.aiModel ?? null,
  };
}

export function moveWorkflowStep(steps: EngWorkflowStep[], index: number, delta: -1 | 1): EngWorkflowStep[] {
  const nextIdx = index + delta;
  if (index < 0 || index >= steps.length || nextIdx < 0 || nextIdx >= steps.length) return steps;
  const copy = [...steps];
  const [item] = copy.splice(index, 1);
  copy.splice(nextIdx, 0, item!);
  return copy;
}

export function insertWorkflowStep(steps: EngWorkflowStep[], step: EngWorkflowStep, afterIndex?: number): EngWorkflowStep[] {
  if (steps.length >= 15) return steps;
  if (afterIndex === undefined || afterIndex < 0 || afterIndex >= steps.length) return [...steps, step];
  const copy = [...steps];
  copy.splice(afterIndex + 1, 0, step);
  return copy;
}

export function removeWorkflowStep(steps: EngWorkflowStep[], id: string): EngWorkflowStep[] {
  const remaining = steps.filter((s) => s.id !== id);
  if (!remaining.some((s) => s.enabled)) return steps;
  return remaining;
}

export function toggleWorkflowStep(steps: EngWorkflowStep[], id: string): EngWorkflowStep[] {
  const next = steps.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s));
  if (!next.some((s) => s.enabled)) return steps;
  return next;
}
