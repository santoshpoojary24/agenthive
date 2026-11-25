import { EventEmitter } from 'node:events';
import { type Db, nowIso, parseJson, toJson } from '../../db/index.ts';
import { newId } from '../../lib/crypto.ts';
import { AppError, badRequest, conflict, forbidden, notFound, tooMany } from '../../lib/errors.ts';
import { redactString, type Logger } from '../../lib/logger.ts';
import { parseJsonLoose, untrusted } from '../../lib/rows.ts';
import { buildZipArchive, safeZipSlug } from '../../lib/zip.ts';
import type { AuditService } from '../audit.ts';
import type { LlmGateway } from '../llm/index.ts';
import { LlmError, type Tier } from '../llm/types.ts';
import { isRetryable, type JobQueue } from '../queue.ts';
import { MAX_FILE_BYTES, MAX_SESSION_BYTES, MAX_SESSION_FILES, safeRelPath } from './paths.ts';
import { ANALYST, ARCHITECT, DEVELOPER, ENGINEER_PROFILE_TEMPLATES, FIXER, MANAGER, REVIEWER, SCHEMAS, TESTER, type EngineerProfileTemplate, type Role } from './prompts.ts';

export type Status = 'running' | 'awaiting_answer' | 'done' | 'failed' | 'cancelled';
export type Stage = 'manager' | 'clarify' | 'plan' | 'code' | 'review' | 'fix' | 'done';
type Speaker = Role | 'You' | 'System';
type EventKind = 'user' | 'status' | 'thinking' | 'message' | 'question' | 'plan' | 'file' | 'review' | 'done' | 'error';

export interface EngineerLimits {
  maxFilesPerBuild: number;
  maxLlmCalls: number;
  maxClarifyRounds: number;
  maxReviewRounds: number;
  maxRunning: number;
}
const DEFAULT_LIMITS: EngineerLimits = { maxFilesPerBuild: 14, maxLlmCalls: 60, maxClarifyRounds: 2, maxReviewRounds: 3, maxRunning: 3 };
/** A step that fails because Gemini is busy is tried again this many times (with growing waits) before the build stops. */
const STEP_ATTEMPTS = 5;

export interface EngineerContext {
  tree?: string[];
  files?: { path: string; content: string }[];
  note?: string;
}

export interface Question {
  id: string;
  question: string;
  why?: string;
  options?: string[];
}
interface PlanFile {
  path: string;
  purpose: string;
  kind: 'source' | 'test' | 'config' | 'doc';
}
interface Plan {
  summary: string;
  stack: string;
  steps: string[];
  files: PlanFile[];
  howToRun: string;
  risks: string[];
}
export interface Issue {
  path: string;
  severity: 'blocker' | 'major' | 'minor';
  problem: string;
  suggestion?: string;
}
export interface ProfileSnapshot {
  id: string;
  name: string;
  specialty: string;
  stack: string;
  instructions: string;
}

interface State {
  request: string;
  history: string[];
  clarifyRound: number;
  answers: { q: string; a: string }[];
  understanding?: string;
  assumptions: string[];
  plan?: Plan;
  codeIndex: number;
  reviewRound: number;
  fixQueue: { path: string; issues: Issue[] }[];
  pendingQuestions: Question[];
  knownIssues: Issue[];
  profile?: ProfileSnapshot;
}
const freshState = (request: string, history: string[] = [], profile?: ProfileSnapshot): State => ({
  request,
  history,
  clarifyRound: 0,
  answers: [],
  assumptions: [],
  codeIndex: 0,
  reviewRound: 0,
  fixQueue: [],
  pendingQuestions: [],
  knownIssues: [],
  ...(profile ? { profile } : {}),
});

interface ProfileRow {
  id: string;
  workspace_id: string;
  name: string;
  specialty: string;
  description: string;
  stack: string;
  instructions: string;
  avatar_color: string;
  ai_provider: string | null;
  ai_model: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  user_id: string;
  title: string;
  status: Status;
  stage: Stage;
  step_seq: number;
  turn: number;
  state_json: string;
  context_json: string;
  source: string;
  ai_provider: string | null;
  ai_model: string | null;
  profile_id: string | null;
  profile_name: string | null;
  llm_calls: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}
interface FileRow {
  session_id: string;
  path: string;
  content: string;
  purpose: string | null;
  kind: string;
  version: number;
  created_at: string;
  updated_at: string;
}
interface EventRow {
  id: number;
  session_id: string;
  turn: number;
  agent: string;
  kind: EventKind;
  text: string;
  data_json: string | null;
  created_at: string;
}
interface Ev {
  agent: Speaker;
  kind: EventKind;
  text: string;
  data?: unknown;
}
interface FileWrite {
  path: string;
  content: string;
  purpose?: string;
  kind?: string;
}

/** A problem worth telling the developer about, which ends the build (as opposed to a hiccup that is retried). */
class Failure extends Error {}

export interface Actor {
  id: string;
  name: string;
  admin: boolean;
}

const clip = (s: unknown, n: number) => String(s ?? '').replace(/\u0000/g, '').slice(0, n);
const oneLine = (s: unknown, n: number) => clip(s, n * 2).replace(/\s+/g, ' ').trim().slice(0, n);
const stripFence = (s: string) => {
  const m = s.trim().match(/^```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)\r?\n```$/);
  return m ? m[1]! : s;
};

/**
 * The AI Engineer. A developer describes what to build; a team of AI roles (analyst, architect, developer, tester,
 * reviewer) works through it one durable step at a time. Every step is a queue job whose result is saved before the
 * next one is queued, so a restart resumes where it stopped. The AI only ever *proposes* files: nothing here runs them,
 * and the editor writes them to disk only after the developer has looked at the difference and agreed.
 */
export class EngineerService {
  private readonly emitter = new EventEmitter();
  private readonly limits: EngineerLimits;

  constructor(
    private readonly db: Db,
    private readonly log: Logger,
    private readonly llm: LlmGateway,
    private readonly queue: JobQueue,
    private readonly audit: AuditService,
    limits: Partial<EngineerLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.emitter.setMaxListeners(0);
    queue.register('engineer.step', (p, job) => this.step(p, job));
  }

  /* ----------------------------------- custom engineer profiles ----------------------------------- */

  private profileView(r: ProfileRow) {
    return {
      id: r.id,
      name: r.name,
      specialty: r.specialty,
      description: r.description,
      stack: r.stack,
      instructions: r.instructions,
      avatarColor: r.avatar_color,
      aiProvider: r.ai_provider ?? null,
      aiModel: r.ai_model ?? null,
      createdBy: r.created_by ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listProfiles(workspaceId: string): { templates: EngineerProfileTemplate[]; profiles: ReturnType<EngineerService['profileView']>[] } {
    let rows: ProfileRow[] = [];
    try {
      rows = this.db.all<ProfileRow>('SELECT * FROM engineer_profiles WHERE workspace_id = ? ORDER BY updated_at DESC', workspaceId);
    } catch {
      rows = [];
    }
    return { templates: ENGINEER_PROFILE_TEMPLATES, profiles: rows.map((r) => this.profileView(r)) };
  }

  createProfile(
    workspaceId: string,
    actor: Actor,
    input: {
      name: string;
      specialty: string;
      description?: string;
      stack?: string;
      instructions?: string;
      avatarColor?: string;
      aiProvider?: string | null;
      aiModel?: string | null;
    },
  ) {
    const name = oneLine(input.name, 60);
    const specialty = oneLine(input.specialty, 100);
    if (!name) throw badRequest('Give this Engineer a name.');
    if (!specialty) throw badRequest('Describe the type of work or specialty for this Engineer.');
    const existingCount = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM engineer_profiles WHERE workspace_id = ?', workspaceId)?.n ?? 0;
    if (existingCount >= 30) throw badRequest('You can add up to 30 custom Engineers in a workspace.');
    const id = newId('epf', 12);
    const now = nowIso();
    const avatarColor = /^#[0-9a-fA-F]{6}$/.test(input.avatarColor ?? '') ? input.avatarColor! : '#0E8A6B';
    this.db.run(
      `INSERT INTO engineer_profiles (id, workspace_id, name, specialty, description, stack, instructions, avatar_color, ai_provider, ai_model, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      workspaceId,
      name,
      specialty,
      clip(input.description ?? '', 500).trim(),
      oneLine(input.stack ?? '', 200),
      clip(input.instructions ?? '', 3000).trim(),
      avatarColor,
      input.aiProvider?.trim() || null,
      input.aiProvider?.trim() ? input.aiModel?.trim() || null : null,
      actor.id,
      now,
      now,
    );
    const row = this.db.get<ProfileRow>('SELECT * FROM engineer_profiles WHERE id = ?', id)!;
    this.audit.log({ workspaceId, actor: { type: 'user', id: actor.id, name: actor.name }, action: 'engineer.profile.create', target: { type: 'engineer_profile', id }, detail: { name, specialty } });
    return this.profileView(row);
  }

  updateProfile(
    workspaceId: string,
    profileId: string,
    input: {
      name?: string;
      specialty?: string;
      description?: string;
      stack?: string;
      instructions?: string;
      avatarColor?: string;
      aiProvider?: string | null;
      aiModel?: string | null;
    },
  ) {
    const cur = this.db.get<ProfileRow>('SELECT * FROM engineer_profiles WHERE id = ? AND workspace_id = ?', profileId, workspaceId);
    if (!cur) throw notFound('Engineer profile');
    const name = input.name !== undefined ? oneLine(input.name, 60) : cur.name;
    const specialty = input.specialty !== undefined ? oneLine(input.specialty, 100) : cur.specialty;
    if (!name) throw badRequest('Engineer name cannot be empty.');
    if (!specialty) throw badRequest('Engineer specialty cannot be empty.');
    const nextProvider = input.aiProvider === undefined ? cur.ai_provider : (input.aiProvider?.trim() || null);
    const nextModel = input.aiModel !== undefined ? (nextProvider ? input.aiModel?.trim() || null : null) : nextProvider === cur.ai_provider ? cur.ai_model : null;
    this.db.run(
      `UPDATE engineer_profiles SET name = ?, specialty = ?, description = ?, stack = ?, instructions = ?, avatar_color = ?, ai_provider = ?, ai_model = ?, updated_at = ? WHERE id = ?`,
      name,
      specialty,
      input.description !== undefined ? clip(input.description, 500).trim() : cur.description,
      input.stack !== undefined ? oneLine(input.stack, 200) : cur.stack,
      input.instructions !== undefined ? clip(input.instructions, 3000).trim() : cur.instructions,
      input.avatarColor && /^#[0-9a-fA-F]{6}$/.test(input.avatarColor) ? input.avatarColor : cur.avatar_color,
      nextProvider,
      nextModel,
      nowIso(),
      profileId,
    );
    return this.profileView(this.db.get<ProfileRow>('SELECT * FROM engineer_profiles WHERE id = ?', profileId)!);
  }

  deleteProfile(workspaceId: string, profileId: string): void {
    const r = this.db.run('DELETE FROM engineer_profiles WHERE id = ? AND workspace_id = ?', profileId, workspaceId);
    if (!r.changes) throw notFound('Engineer profile');
  }

  private resolveProfile(workspaceId: string, profileId?: string | null): { snapshot: ProfileSnapshot; aiProvider?: string | null; aiModel?: string | null } | null {
    const pid = profileId?.trim();
    if (!pid) return null;
    try {
      const custom = this.db.get<ProfileRow>('SELECT * FROM engineer_profiles WHERE id = ? AND workspace_id = ?', pid, workspaceId);
      if (custom) {
        return {
          snapshot: { id: custom.id, name: custom.name, specialty: custom.specialty, stack: custom.stack, instructions: custom.instructions },
          aiProvider: custom.ai_provider,
          aiModel: custom.ai_model,
        };
      }
    } catch {
      /* table absent on older test DBs */
    }
    const tpl = ENGINEER_PROFILE_TEMPLATES.find((t) => t.id === pid);
    if (tpl) {
      return {
        snapshot: { id: tpl.id, name: tpl.name, specialty: tpl.specialty, stack: tpl.stack, instructions: tpl.instructions },
      };
    }
    throw notFound('Engineer profile');
  }

  /* ----------------------------------- starting and talking ----------------------------------- */

  create(
    workspaceId: string,
    actor: Actor,
    input: { prompt: string; title?: string; source?: 'web' | 'vscode'; context?: unknown; aiProvider?: string | null; aiModel?: string | null; profileId?: string | null },
  ): ReturnType<EngineerService['view']> {
    const prompt = input.prompt.trim();
    if (prompt.length < 2) throw badRequest('Tell the team what you want to build.');
    if (prompt.length > 8000) throw badRequest('That is too long. Keep it under 8000 characters; you can add detail in follow-up messages.');
    this.assertCapacity(workspaceId);
    const resolvedProfile = this.resolveProfile(workspaceId, input.profileId);
    const id = newId('eng', 12);
    const now = nowIso();
    const title = oneLine(input.title || prompt, 70) || 'New build';
    const aiProvider = input.aiProvider?.trim() || resolvedProfile?.aiProvider || null;
    const aiModel = input.aiModel?.trim() || (!input.aiProvider?.trim() ? resolvedProfile?.aiModel : null) || null;
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO engineer_sessions (id, workspace_id, user_id, title, status, stage, step_seq, turn, state_json, context_json, source, ai_provider, ai_model, profile_id, profile_name, created_at, updated_at)
         VALUES (?,?,?,?,'running','manager',0,1,?,?,?,?,?,?,?,?,?)`,
        id,
        workspaceId,
        actor.id,
        title,
        toJson(freshState(prompt, [], resolvedProfile?.snapshot)),
        toJson(this.cleanContext(input.context)),
        input.source === 'vscode' ? 'vscode' : 'web',
        aiProvider,
        aiModel,
        resolvedProfile?.snapshot.id ?? null,
        resolvedProfile?.snapshot.name ?? null,
        now,
        now,
      );
      this.insertEvent(id, 1, { agent: 'You', kind: 'user', text: prompt });
    });
    this.audit.log({
      workspaceId,
      actor: { type: 'user', id: actor.id, name: actor.name },
      action: 'engineer.start',
      target: { type: 'engineer_session', id },
      detail: { source: input.source ?? 'web', ...(resolvedProfile ? { profile: resolvedProfile.snapshot.name } : {}) },
    });
    this.emitter.emit(id);
    this.enqueue(id, 0, workspaceId);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  setAiModel(workspaceId: string, id: string, actor: Actor, patch: { aiProvider?: string | null; aiModel?: string | null }) {
    const s = this.mustWritable(workspaceId, id, actor);
    const nextProvider = patch.aiProvider === undefined ? s.ai_provider : (patch.aiProvider?.trim() || null);
    const nextModel = patch.aiModel !== undefined
      ? (patch.aiModel?.trim() || null)
      : (patch.aiProvider !== undefined && patch.aiProvider !== s.ai_provider ? null : s.ai_model);
    this.db.run('UPDATE engineer_sessions SET ai_provider = ?, ai_model = ?, updated_at = ? WHERE id = ?', nextProvider, nextModel, nowIso(), id);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  /** The developer's answers to the questions the Analyst asked. */
  answer(workspaceId: string, id: string, actor: Actor, answers: { id: string; answer: string }[]) {
    const s = this.mustWritable(workspaceId, id, actor);
    if (s.status !== 'awaiting_answer') throw conflict('The team is not waiting for answers right now.');
    this.assertCapacity(workspaceId, id);
    const st = this.state(s);
    const given = new Map(answers.map((a) => [a.id, clip(a.answer, 1000).trim()]));
    const lines: { q: string; a: string }[] = [];
    for (const q of st.pendingQuestions) lines.push({ q: q.question, a: given.get(q.id) || 'No preference: you decide.' });
    st.answers.push(...lines);
    st.pendingQuestions = [];
    const ok = this.db.tx(() => {
      const r = this.db.run(`UPDATE engineer_sessions SET status = 'running', state_json = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_answer'`, toJson(st), nowIso(), id);
      if (!r.changes) return false;
      this.insertEvent(id, s.turn, { agent: 'You', kind: 'user', text: lines.map((l) => `${l.q}\n→ ${l.a}`).join('\n\n'), data: { answers: lines } });
      return true;
    });
    if (!ok) throw conflict('Those questions were already answered.');
    this.emitter.emit(id);
    this.enqueue(id, s.step_seq, workspaceId);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  /** A follow-up in the same chat: change something, add something, fix something. Starts a new turn that builds on the files so far. */
  message(workspaceId: string, id: string, actor: Actor, text: string) {
    const s = this.mustWritable(workspaceId, id, actor);
    const t = text.trim();
    if (t.length < 2) throw badRequest('Write what you want changed.');
    if (t.length > 8000) throw badRequest('That is too long. Keep it under 8000 characters.');
    if (s.status === 'running') throw conflict('The team is still working. Wait for it to finish, or stop it first.');
    if (s.status === 'awaiting_answer') throw conflict('The team asked you some questions first. Answer them, or stop the build.');
    this.assertCapacity(workspaceId, id);
    const old = this.state(s);
    const st = freshState(t, [...old.history, old.request].slice(-5).map((h) => clip(h, 500)), old.profile);
    st.understanding = t;
    st.assumptions = old.assumptions;
    st.plan = undefined;
    const turn = s.turn + 1;
    const ok = this.db.tx(() => {
      const r = this.db.run(
        `UPDATE engineer_sessions SET status = 'running', stage = 'manager', turn = ?, state_json = ?, error = NULL, step_seq = step_seq + 1, updated_at = ? WHERE id = ? AND status IN ('done','failed','cancelled')`,
        turn,
        toJson(st),
        nowIso(),
        id,
      );
      if (!r.changes) return false;
      this.insertEvent(id, turn, { agent: 'You', kind: 'user', text: t });
      return true;
    });
    if (!ok) throw conflict('The team is busy. Try again in a moment.');
    this.emitter.emit(id);
    // A new number, so the job is not mistaken for the one that already ran (or was stopped) at the old number.
    this.enqueue(id, s.step_seq + 1, workspaceId);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  /** After a failure (Gemini was down, the budget ran out): carry on from the step that stopped. */
  retry(workspaceId: string, id: string, actor: Actor) {
    const s = this.mustWritable(workspaceId, id, actor);
    if (s.status !== 'failed') throw conflict('There is nothing to retry.');
    this.assertCapacity(workspaceId, id);
    const ok = this.db.tx(() => {
      const r = this.db.run(`UPDATE engineer_sessions SET status = 'running', error = NULL, step_seq = step_seq + 1, updated_at = ? WHERE id = ? AND status = 'failed'`, nowIso(), id);
      if (!r.changes) return false;
      this.insertEvent(id, s.turn, { agent: 'System', kind: 'status', text: 'Trying again from where it stopped.' });
      return true;
    });
    if (!ok) throw conflict('That build is already running again.');
    this.emitter.emit(id);
    // A new number, so the job is not mistaken for the one that already ran (or was stopped) at the old number.
    this.enqueue(id, s.step_seq + 1, workspaceId);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  cancel(workspaceId: string, id: string, actor: Actor) {
    const s = this.mustWritable(workspaceId, id, actor);
    if (s.status !== 'running' && s.status !== 'awaiting_answer') return this.view(s, actor.id);
    this.db.tx(() => {
      this.db.run(`UPDATE engineer_sessions SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('running','awaiting_answer')`, nowIso(), id);
      this.insertEvent(id, s.turn, { agent: 'System', kind: 'status', text: 'Stopped. Files written so far are kept.' });
    });
    this.emitter.emit(id);
    return this.view(this.mustRow(workspaceId, id), actor.id);
  }

  remove(workspaceId: string, id: string, actor: Actor): void {
    const s = this.mustWritable(workspaceId, id, actor);
    this.db.run('UPDATE engineer_sessions SET status = ? WHERE id = ? AND status IN (?,?)', 'cancelled', id, 'running', 'awaiting_answer');
    this.db.run('DELETE FROM engineer_sessions WHERE id = ?', s.id);
    this.emitter.emit(id);
  }

  /** On startup: any build that was mid-way gets its next step queued again. Safe to call twice. */
  recoverInterrupted(): number {
    const rows = this.db.all<{ id: string; workspace_id: string; step_seq: number }>(`SELECT id, workspace_id, step_seq FROM engineer_sessions WHERE status = 'running'`);
    for (const r of rows) this.enqueue(r.id, r.step_seq, r.workspace_id);
    return rows.length;
  }

  /* ----------------------------------- reading ----------------------------------- */

  list(workspaceId: string, userId: string) {
    return this.db.all<SessionRow>('SELECT * FROM engineer_sessions WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 40', workspaceId).map((r) => this.view(r, userId));
  }

  get(workspaceId: string, id: string, userId: string) {
    const r = this.mustRow(workspaceId, id);
    const lastEvent = this.db.get<{ id: number }>('SELECT MAX(id) AS id FROM engineer_events WHERE session_id = ?', id)?.id ?? 0;
    return { session: this.view(r, userId), lastEventId: lastEvent, files: this.fileRows(id).map((f) => this.fileMeta(f)) };
  }

  files(workspaceId: string, id: string) {
    this.mustRow(workspaceId, id);
    return this.fileRows(id).map((f) => ({ ...this.fileMeta(f), content: f.content }));
  }

  zip(workspaceId: string, id: string): { filename: string; buffer: Buffer } {
    const s = this.mustRow(workspaceId, id);
    const files = this.fileRows(id);
    if (!files.length) throw badRequest('No files have been generated in this chat yet.');
    const slug = safeZipSlug(s.title, 'agenthive-project');
    const buffer = buildZipArchive(
      files.map((f) => ({ path: f.path, content: f.content })),
      slug,
    );
    return { filename: `${slug}.zip`, buffer };
  }

  /** Events after `after`. With `waitSec`, holds the request open until something new happens (long polling). */
  async events(workspaceId: string, id: string, after: number, waitSec: number) {
    this.mustRow(workspaceId, id);
    const read = () => this.db.all<EventRow>('SELECT * FROM engineer_events WHERE session_id = ? AND id > ? ORDER BY id LIMIT 200', id, after);
    let rows = read();
    const live = (st: Status) => st === 'running' || st === 'awaiting_answer';
    if (!rows.length && waitSec > 0 && live(this.row(id)?.status ?? 'done')) {
      await this.waitFor(id, Math.min(30, waitSec) * 1000);
      rows = read();
    }
    const cur = this.row(id);
    if (!cur) throw notFound('That chat');
    const st = this.state(cur);
    return {
      events: rows.map((e) => ({ id: e.id, turn: e.turn, agent: e.agent, kind: e.kind, text: e.text, data: e.data_json ? parseJson(e.data_json, null) : null, createdAt: e.created_at })),
      lastId: rows.length ? rows[rows.length - 1]!.id : after,
      status: cur.status,
      stage: cur.stage,
      questions: cur.status === 'awaiting_answer' ? st.pendingQuestions : [],
    };
  }

  /* ----------------------------------- the steps ----------------------------------- */

  private async step(payload: { sessionId: string; seq: number }, job: { attempts: number }): Promise<void> {
    const s = this.row(payload.sessionId);
    if (!s || s.status !== 'running' || s.step_seq !== payload.seq) return; // stopped, deleted, or a repeat of a finished step
    try {
      await this.advance(s);
    } catch (e) {
      if (e instanceof Failure) return this.fail(s, e.message);
      if (isRetryable(e) && job.attempts < STEP_ATTEMPTS) {
        this.say(s, 'System', 'status', `${e instanceof LlmError ? e.message : 'The AI service is busy.'} Trying again shortly (${job.attempts} of ${STEP_ATTEMPTS}).`);
        throw e;
      }
      const safeErr = redactString(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim();
      this.log.warn('engineer step failed', { session: s.id, stage: s.stage, error: safeErr });
      const known = e instanceof LlmError || e instanceof AppError;
      this.fail(
        s,
        known
          ? (e as Error).message
          : safeErr
            ? `Build stopped during ${s.stage}: ${safeErr.slice(0, 180)}. Press Retry to continue from here.`
            : 'Something went wrong while building. Press Retry to continue from here.',
      );
    }
  }

  private async advance(s: SessionRow): Promise<void> {
    const st = this.state(s);
    switch (s.stage) {
      case 'manager':
        return this.doManager(s, st);
      case 'clarify':
        return this.doClarify(s, st);
      case 'plan':
        return this.doPlan(s, st);
      case 'code':
        return this.doCode(s, st);
      case 'review':
        return this.doReview(s, st);
      case 'fix':
        return this.doFix(s, st);
      default:
        return;
    }
  }

  private async doManager(s: SessionRow, st: State): Promise<void> {
    this.say(s, 'Manager', 'status', 'Reading your message…');
    const existing = this.fileRows(s.id);
    const filesSummary = existing.length
      ? `Files already built in this chat:\n${existing.map((f) => `- ${f.path}${f.purpose ? `: ${f.purpose}` : ''}`).join('\n')}`
      : '';
    const user = [this.brief(st), filesSummary, this.contextBlock(s)].filter(Boolean).join('\n\n');
    const { data, calls } = await this.ask(s, 'Manager', 'balanced', MANAGER, user, SCHEMAS.manager, 1500);
    const evs: Ev[] = this.thinking('Manager', data);
    if (data.startBuild === true) {
      const nextStage: Stage = existing.length > 0 ? 'plan' : 'clarify';
      this.commit(s, { st, stage: nextStage, events: evs, calls });
      return;
    }
    const reply = clip(data.message, 2000).trim() || "Hi! I'm your AgentHive AI Engineering Manager. Chat with me anytime, or tell me what website, app, or tool you want the team to build!";
    evs.push({ agent: 'Manager', kind: 'message', text: reply, data: { conversational: true } });
    this.commit(s, { st, stage: 'done', status: 'done', events: evs, calls });
  }

  private async doClarify(s: SessionRow, st: State): Promise<void> {
    const last = st.clarifyRound >= this.limits.maxClarifyRounds;
    this.say(s, 'Analyst', 'status', st.clarifyRound === 0 ? 'Reading your request…' : 'Reading your answers…');
    const user = [this.brief(st), this.contextBlock(s), last ? 'This is the last round: set ready to true and write your remaining doubts as assumptions.' : `Round ${st.clarifyRound + 1} of at most ${this.limits.maxClarifyRounds} for questions.`].filter(Boolean).join('\n\n');
    const { data, calls } = await this.ask(s, 'Analyst', 'balanced', ANALYST, user, SCHEMAS.clarify, 3000);
    const evs: Ev[] = this.thinking('Analyst', data);
    const questions = last ? [] : this.cleanQuestions(data.questions, st.clarifyRound);
    const ready = last || data.ready === true || questions.length === 0;
    st.understanding = oneLine(data.understanding, 600) || st.request.slice(0, 300);
    const newAssumptions = this.cleanList(data.assumptions, 8, 300);
    st.assumptions = [...new Set([...st.assumptions, ...newAssumptions])].slice(0, 10);
    if (ready) {
      evs.push({ agent: 'Analyst', kind: 'message', text: `Here is what I understand: ${st.understanding}${st.assumptions.length ? `\n\nI will assume:\n${st.assumptions.map((a) => `• ${a}`).join('\n')}` : ''}`, data: { understanding: st.understanding, assumptions: st.assumptions } });
      this.commit(s, { st, stage: 'plan', events: evs, calls });
      return;
    }
    st.clarifyRound += 1;
    st.pendingQuestions = questions;
    evs.push({ agent: 'Analyst', kind: 'question', text: questions.length === 1 ? 'I need one answer before I design this.' : `I need ${questions.length} answers before I design this.`, data: { questions, round: st.clarifyRound } });
    this.commit(s, { st, status: 'awaiting_answer', events: evs, calls });
  }

  private async doPlan(s: SessionRow, st: State): Promise<void> {
    this.say(s, 'Architect', 'status', 'Designing the solution…');
    const existing = this.fileRows(s.id);
    const user = [
      this.brief(st),
      this.contextBlock(s),
      existing.length ? `Files already written in this chat (this is a change request, so list only files to create or change):\n${this.filesBlock(existing, 40_000)}` : '',
      `Use at most ${this.limits.maxFilesPerBuild} files.`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const { data, calls } = await this.ask(s, 'Architect', 'smart', ARCHITECT, user, SCHEMAS.plan, 6000);
    const seen = new Set<string>();
    const files: PlanFile[] = [];
    let dropped = 0;
    for (const f of Array.isArray(data.files) ? data.files : []) {
      const path = safeRelPath(f?.path);
      if (!path || seen.has(path)) {
        dropped++;
        continue;
      }
      seen.add(path);
      const kind = ['source', 'test', 'config', 'doc'].includes(f?.kind) ? f.kind : 'source';
      files.push({ path, purpose: oneLine(f?.purpose, 200), kind });
    }
    const rank = { config: 0, source: 0, doc: 1, test: 2 } as const;
    files.sort((a, b) => rank[a.kind] - rank[b.kind]); // stable: tests come after the code they test
    if (files.length > this.limits.maxFilesPerBuild) {
      dropped += files.length - this.limits.maxFilesPerBuild;
      files.length = this.limits.maxFilesPerBuild;
    }
    if (!files.length) throw new Failure('The architect could not name any files to write. Describe the app in a little more detail and try again.');
    const plan: Plan = {
      summary: oneLine(data.summary, 800) || st.request.slice(0, 200),
      stack: oneLine(data.stack, 200),
      steps: this.cleanList(data.steps, 12, 240),
      files,
      howToRun: clip(data.howToRun, 1200).trim(),
      risks: this.cleanList(data.risks, 6, 240),
    };
    st.plan = plan;
    st.codeIndex = 0;
    st.reviewRound = 0;
    st.fixQueue = [];
    const evs = this.thinking('Architect', data);
    evs.push({ agent: 'Architect', kind: 'plan', text: plan.summary, data: { plan, droppedFiles: dropped } });
    this.commit(s, { st, stage: 'code', events: evs, calls });
  }

  private async doCode(s: SessionRow, st: State): Promise<void> {
    const plan = st.plan;
    const target = plan?.files[st.codeIndex];
    if (!plan || !target) {
      this.commit(s, { st, stage: 'review', events: [] });
      return;
    }
    const agent: Role = target.kind === 'test' ? 'Tester' : 'Developer';
    this.say(s, agent, 'status', `Writing ${target.path} (${st.codeIndex + 1} of ${plan.files.length})…`);
    const written = this.fileRows(s.id).filter((f) => f.path !== target.path);
    const current = this.currentContent(s, target.path);
    const user = [
      this.brief(st),
      this.planBlock(plan),
      `Write this file now:\npath: ${target.path}\nkind: ${target.kind}\npurpose: ${target.purpose}`,
      current !== null ? `The file already exists. Change it as the request needs and return the whole file:\n${untrusted(`current ${target.path}`, current.slice(0, 40_000))}` : '',
      written.length ? `Files already written by the team (use their real names and exports):\n${this.filesBlock(written, 70_000)}` : '',
      this.contextBlock(s),
    ]
      .filter(Boolean)
      .join('\n\n');
    const { data, calls } = await this.ask(s, agent, 'smart', agent === 'Tester' ? TESTER : DEVELOPER, user, SCHEMAS.code, 8192);
    const content = this.cleanFile(data.content, target.path);
    const action = current !== null ? 'update' : 'create';
    st.codeIndex += 1;
    const evs = this.thinking(agent, data);
    evs.push(this.fileEvent(agent, target.path, content, action, target.purpose, data.notes));
    this.assertRoom(s, [{ path: target.path, content }]);
    this.commit(s, { st, stage: st.codeIndex >= plan.files.length ? 'review' : 'code', events: evs, files: [{ path: target.path, content, purpose: target.purpose, kind: target.kind }], calls });
  }

  private async doReview(s: SessionRow, st: State): Promise<void> {
    const files = this.fileRows(s.id);
    if (!files.length || !st.plan) throw new Failure('There are no files to review.');
    this.say(s, 'Reviewer', 'status', 'Reading everything the team wrote…');
    const user = [this.brief(st), this.planBlock(st.plan), `Everything written so far:\n${this.filesBlock(files, 130_000)}`, st.reviewRound ? `This is review ${st.reviewRound + 1}; earlier problems were supposed to be fixed.` : ''].filter(Boolean).join('\n\n');
    const { data, calls } = await this.ask(s, 'Reviewer', 'smart', REVIEWER, user, SCHEMAS.review, 6000);
    const have = new Set(files.map((f) => f.path));
    const issues: Issue[] = [];
    for (const i of Array.isArray(data.issues) ? data.issues.slice(0, 20) : []) {
      const sev = ['blocker', 'major', 'minor'].includes(i?.severity) ? i.severity : 'minor';
      const path = safeRelPath(i?.path) ?? '';
      const problem = oneLine(i?.problem, 500);
      if (!problem) continue;
      issues.push({ path, severity: sev, problem, suggestion: oneLine(i?.suggestion, 500) || undefined });
    }
    const round = st.reviewRound + 1;
    st.reviewRound = round;
    const fixable = issues.filter((i) => (i.severity === 'blocker' || i.severity === 'major') && have.has(i.path));
    const evs = this.thinking('Reviewer', data);
    const verdict = fixable.length ? 'changes' : 'pass';
    evs.push({ agent: 'Reviewer', kind: 'review', text: oneLine(data.summary, 600) || (verdict === 'pass' ? 'No blocking problems found.' : `${fixable.length} problem${fixable.length === 1 ? '' : 's'} to fix.`), data: { verdict, round, issues } });

    if (fixable.length && round < this.limits.maxReviewRounds) {
      const byPath = new Map<string, Issue[]>();
      for (const i of fixable) byPath.set(i.path, [...(byPath.get(i.path) ?? []), i]);
      st.fixQueue = [...byPath.entries()].slice(0, 5).map(([path, list]) => ({ path, issues: list }));
      this.commit(s, { st, stage: 'fix', events: evs, calls });
      return;
    }
    // Finished: either clean, or out of fix rounds. Whatever is still open is said out loud, not hidden.
    st.knownIssues = issues.filter((i) => i.severity !== 'minor' || fixable.length === 0).slice(0, 12);
    this.finish(s, st, evs, calls, fixable.length > 0);
  }

  private async doFix(s: SessionRow, st: State): Promise<void> {
    const next = st.fixQueue.shift();
    if (!next || !st.plan) {
      this.commit(s, { st, stage: 'review', events: [] });
      return;
    }
    const file = this.fileRows(s.id).find((f) => f.path === next.path);
    if (!file) {
      this.commit(s, { st, stage: st.fixQueue.length ? 'fix' : 'review', events: [] });
      return;
    }
    this.say(s, 'Developer', 'status', `Fixing ${next.path}…`);
    const others = this.fileRows(s.id).filter((f) => f.path !== next.path);
    const user = [
      this.brief(st),
      this.planBlock(st.plan),
      `Fix this file. Problems the reviewer found:\n${next.issues.map((i, n) => `${n + 1}. [${i.severity}] ${i.problem}${i.suggestion ? ` Suggestion: ${i.suggestion}` : ''}`).join('\n')}`,
      `path: ${next.path}\n${untrusted(`current ${next.path}`, file.content)}`,
      others.length ? `The other files (match their names and exports):\n${this.filesBlock(others, 60_000)}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const { data, calls } = await this.ask(s, 'Developer', 'smart', FIXER, user, SCHEMAS.code, 8192);
    const content = this.cleanFile(data.content, next.path);
    this.assertRoom(s, [{ path: next.path, content }]);
    const evs = this.thinking('Developer', data);
    evs.push(this.fileEvent('Developer', next.path, content, 'fix', file.purpose ?? '', data.notes));
    this.commit(s, { st, stage: st.fixQueue.length ? 'fix' : 'review', events: evs, files: [{ path: next.path, content }], calls });
  }

  private finish(s: SessionRow, st: State, evs: Ev[], calls: number, unresolved: boolean): void {
    const files = this.fileRows(s.id);
    const plan = st.plan!;
    const lines = [`Built ${files.length} file${files.length === 1 ? '' : 's'}: ${plan.summary}`];
    if (plan.howToRun) lines.push(`How to run it:\n${plan.howToRun}`);
    if (st.assumptions.length) lines.push(`Assumptions I made:\n${st.assumptions.map((a) => `• ${a}`).join('\n')}`);
    if (st.knownIssues.length) lines.push(`${unresolved ? 'Problems the reviewer still sees (please check these before you rely on it)' : 'Small things the reviewer noted'}:\n${st.knownIssues.map((i) => `• ${i.path ? `${i.path}: ` : ''}${i.problem}`).join('\n')}`);
    else lines.push('The reviewer found no blocking problems. It has not been run: please run the tests before you rely on it.');
    evs.push({ agent: 'Architect', kind: 'done', text: lines.join('\n\n'), data: { files: files.map((f) => this.fileMeta(f)), howToRun: plan.howToRun, assumptions: st.assumptions, knownIssues: st.knownIssues, unresolved } });
    this.commit(s, { st, stage: 'done', status: 'done', events: evs, calls });
  }

  /* ----------------------------------- model calls ----------------------------------- */

  private async ask(s: SessionRow, agent: Role, tier: Tier, system: string, user: string, schema: Record<string, unknown>, maxOut: number): Promise<{ data: Record<string, any>; calls: number }> {
    if (s.llm_calls >= this.limits.maxLlmCalls) throw new Failure(`This chat has used its ${this.limits.maxLlmCalls} AI calls. Start a new chat for the next piece of work.`);
    let calls = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const retryHint =
        attempt === 0
          ? user
          : `${user}\n\nYour previous answer could not be parsed cleanly. Keep inline SVGs/boilerplate concise and respond with one valid JSON object only.`;
      const res = await this.llm.generate(
        {
          workspaceId: s.workspace_id,
          purpose: `engineer.${agent.toLowerCase()}`,
          preferredProvider: s.ai_provider ?? undefined,
          preferredModel: s.ai_model ?? undefined,
        },
        {
          system,
          messages: [{ role: 'user', text: retryHint }],
          tier,
          json: { schema: schema as Record<string, unknown> },
          temperature: agent === 'Developer' || agent === 'Tester' ? 0.2 : 0.4,
          maxOutputTokens: maxOut,
        },
      );
      calls++;
      const hitLimit = /max_?tokens|length/i.test(res.finishReason ?? '');
      try {
        const j = parseJsonLoose(res.text);
        if (j && typeof j === 'object' && !Array.isArray(j)) {
          const obj = j as Record<string, any>;
          if (schema !== SCHEMAS.code || (typeof obj.content === 'string' && obj.content.trim())) {
            return { data: obj, calls };
          }
        }
      } catch {
        /* try code recovery below or retry */
      }
      if (schema === SCHEMAS.code) {
        const recovered = this.recoverCodePayload(res.text);
        if (recovered) {
          const incompleteHtml = /<!doctype|<html/i.test(recovered.content) && !/<\/html>/i.test(recovered.content);
          if (!(hitLimit && attempt === 0 && incompleteHtml)) return { data: recovered, calls };
        }
      }
      if (hitLimit && attempt === 1) {
        throw new Failure('A file was too long for the AI to finish in one answer. Ask for it to be split into smaller files.');
      }
    }
    throw new Failure('The AI answered in a form that could not be read, twice. Press Retry.');
  }

  /**
   * When a model puts HTML/JS/CSS into a fenced block, raw markup, or slightly malformed JSON while writing a code file,
   * extract `{ thinking, content, notes }` instead of crashing the build. Non-code text without markup/fences still returns null.
   */
  private recoverCodePayload(raw: string): Record<string, any> | null {
    const cleaned = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
    if (!cleaned) return null;

    // 1. Partial/unescaped JSON wrapper containing "content": "..."
    const contentMatch = /"content"\s*:\s*"([\s\S]*)$/i.exec(cleaned);
    if (contentMatch) {
      let body = contentMatch[1]!;
      const endNotes = /"\s*,\s*"notes"\s*:[\s\S]*$/i.exec(body);
      if (endNotes) body = body.slice(0, endNotes.index);
      else body = body.replace(/"\s*\}\s*$/, '');
      const unescaped = body
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      if (unescaped.trim()) {
        const thinkMatch = /"thinking"\s*:\s*"((?:[^"\\]|\\.)*)"/i.exec(cleaned);
        return {
          thinking: thinkMatch ? thinkMatch[1]!.replace(/\\"/g, '"').replace(/\\n/g, ' ') : 'Wrote the file content.',
          content: unescaped,
          notes: '',
        };
      }
    }

    // 2. Explicit non-JSON markdown fence (```html ... ```, ```css ... ```, etc.)
    const fenceMatch = /```(?!json\b)[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)\r?\n```/.exec(cleaned);
    if (fenceMatch && fenceMatch[1]!.trim()) {
      return { thinking: 'Generated complete file code.', content: fenceMatch[1]!, notes: '' };
    }

    // 3. Direct browser/web document (<!DOCTYPE html>, <html>, <svg)
    if (/^\s*(?:<!doctype\s+html|<html[\s>]|<svg[\s>])/i.test(cleaned)) {
      return { thinking: 'Generated complete web markup.', content: cleaned, notes: '' };
    }

    return null;
  }

  private thinking(agent: Role, data: Record<string, any>): Ev[] {
    const t = clip(data.thinking, 1500).trim();
    return t ? [{ agent, kind: 'thinking', text: t }] : [];
  }

  /* ----------------------------------- prompt pieces ----------------------------------- */

  private brief(st: State): string {
    const parts = [`The developer asks:\n${st.request}`];
    if (st.profile) {
      parts.unshift(
        `Assigned Engineer Profile: ${st.profile.name} (${st.profile.specialty})` +
          (st.profile.stack ? `\nPreferred stack: ${st.profile.stack}` : '') +
          (st.profile.instructions ? `\nCustom engineer instructions:\n${st.profile.instructions}` : ''),
      );
    }
    if (st.history.length) parts.unshift(`Earlier requests in this chat (already built):\n${st.history.map((h) => `- ${h}`).join('\n')}`);
    if (st.answers.length) parts.push(`Questions asked and the developer's answers:\n${st.answers.map((a) => `- ${a.q}\n  Answer: ${a.a}`).join('\n')}`);
    if (st.understanding) parts.push(`Understanding agreed: ${st.understanding}`);
    if (st.assumptions.length) parts.push(`Assumptions:\n${st.assumptions.map((a) => `- ${a}`).join('\n')}`);
    return parts.join('\n\n');
  }

  private planBlock(plan: Plan): string {
    return `The plan:\n${plan.summary}\nStack: ${plan.stack || 'not fixed'}\nSteps:\n${plan.steps.map((x, i) => `${i + 1}. ${x}`).join('\n')}\nAll planned files:\n${plan.files.map((f) => `- ${f.path} (${f.kind}): ${f.purpose}`).join('\n')}`;
  }

  private contextBlock(s: SessionRow): string {
    const c = parseJson<EngineerContext>(s.context_json, {});
    const parts: string[] = [];
    if (c.note) parts.push(`Note from the editor: ${c.note}`);
    if (c.tree?.length) parts.push(`The developer's project folder (names only):\n${untrusted('project tree', c.tree.join('\n'))}`);
    for (const f of c.files ?? []) parts.push(`A file from the developer's project:\n${untrusted(`project file ${f.path}`, f.content)}`);
    return parts.join('\n\n');
  }

  private filesBlock(files: FileRow[], budget: number): string {
    let used = 0;
    const parts: string[] = [];
    for (const f of files) {
      const room = Math.max(0, budget - used);
      const body = f.content.length <= room ? f.content : `${f.content.slice(0, Math.min(1500, room))}\n…(shortened)`;
      used += body.length;
      parts.push(untrusted(`file ${f.path}`, body));
    }
    return parts.join('\n\n');
  }

  /** What is already known about a path: this chat's earlier version, or the file the editor shared. */
  private currentContent(s: SessionRow, path: string): string | null {
    const mine = this.db.get<{ content: string }>('SELECT content FROM engineer_files WHERE session_id = ? AND path = ?', s.id, path);
    if (mine) return mine.content;
    const c = parseJson<EngineerContext>(s.context_json, {});
    return c.files?.find((f) => f.path === path)?.content ?? null;
  }

  /* ----------------------------------- cleaning what the model says ----------------------------------- */

  private cleanQuestions(raw: unknown, round: number): Question[] {
    const out: Question[] = [];
    for (const q of Array.isArray(raw) ? raw.slice(0, 4) : []) {
      const question = oneLine(q?.question, 300);
      if (!question) continue;
      const options = this.cleanList(q?.options, 4, 80);
      out.push({ id: `r${round + 1}q${out.length + 1}`, question, why: oneLine(q?.why, 240) || undefined, options: options.length ? options : undefined });
    }
    return out;
  }

  private cleanList(raw: unknown, max: number, len: number): string[] {
    return (Array.isArray(raw) ? raw : []).map((x) => oneLine(x, len)).filter(Boolean).slice(0, max);
  }

  private cleanFile(raw: unknown, path: string): string {
    const content = stripFence(String(raw ?? '')).replace(/\u0000/g, '');
    if (!content.trim()) throw new Failure(`The AI returned an empty file for ${path}. Press Retry.`);
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Failure(`${path} came out larger than ${Math.round(MAX_FILE_BYTES / 1000)} KB. Ask for it to be split into smaller files.`);
    return content.endsWith('\n') ? content : `${content}\n`;
  }

  private cleanContext(raw: unknown): EngineerContext {
    const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const tree = (Array.isArray(c.tree) ? c.tree : []).map((p) => safeRelPath(p)).filter((p): p is string => Boolean(p)).slice(0, 400);
    const files: { path: string; content: string }[] = [];
    for (const f of Array.isArray(c.files) ? c.files.slice(0, 6) : []) {
      const path = safeRelPath(f?.path); // also drops .env and key files, so a secret opened in the editor is never forwarded
      if (path && typeof f?.content === 'string') files.push({ path, content: clip(f.content, 12_000) });
    }
    return { tree, files, note: oneLine(c.note, 300) || undefined };
  }

  private assertRoom(s: SessionRow, adding: { path: string; content: string }[]): void {
    const files = this.fileRows(s.id);
    const paths = new Set(files.map((f) => f.path));
    const newCount = adding.filter((a) => !paths.has(a.path)).length;
    if (files.length + newCount > MAX_SESSION_FILES) throw new Failure(`This chat has reached ${MAX_SESSION_FILES} files. Start a new chat for the next piece of work.`);
    const replaced = new Set(adding.map((a) => a.path));
    const bytes = files.filter((f) => !replaced.has(f.path)).reduce((n, f) => n + Buffer.byteLength(f.content), 0) + adding.reduce((n, a) => n + Buffer.byteLength(a.content), 0);
    if (bytes > MAX_SESSION_BYTES) throw new Failure('This chat has reached its size limit. Start a new chat for the next piece of work.');
  }

  private fileEvent(agent: Role, path: string, content: string, action: 'create' | 'update' | 'fix', purpose: string, notes: unknown): Ev {
    const verb = action === 'create' ? 'Wrote' : action === 'fix' ? 'Fixed' : 'Updated';
    return { agent, kind: 'file', text: `${verb} ${path}`, data: { path, action, bytes: Buffer.byteLength(content), lines: content.split('\n').length - 1, purpose, notes: oneLine(notes, 300) || undefined } };
  }

  /* ----------------------------------- saving and queueing ----------------------------------- */

  private commit(s: SessionRow, p: { st: State; stage?: Stage; status?: Status; events?: Ev[]; files?: FileWrite[]; calls?: number }): boolean {
    const status = p.status ?? 'running';
    const ids: number[] = [];
    const ok = this.db.tx(() => {
      const cur = this.db.get<{ status: string; step_seq: number }>('SELECT status, step_seq FROM engineer_sessions WHERE id = ?', s.id);
      // Stopped, deleted, or already moved on by a repeat of this job: throw the work away.
      if (!cur || cur.status !== 'running' || cur.step_seq !== s.step_seq) return false;
      const now = nowIso();
      for (const f of p.files ?? []) {
        this.db.run(
          `INSERT INTO engineer_files (session_id, path, content, purpose, kind, version, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)
           ON CONFLICT(session_id, path) DO UPDATE SET content = excluded.content, purpose = COALESCE(excluded.purpose, engineer_files.purpose), kind = excluded.kind, version = engineer_files.version + 1, updated_at = excluded.updated_at`,
          s.id,
          f.path,
          f.content,
          f.purpose ?? null,
          f.kind ?? 'source',
          now,
          now,
        );
      }
      for (const e of p.events ?? []) ids.push(this.insertEvent(s.id, s.turn, e));
      this.db.run(
        'UPDATE engineer_sessions SET stage = ?, status = ?, state_json = ?, step_seq = step_seq + 1, llm_calls = llm_calls + ?, error = NULL, updated_at = ? WHERE id = ?',
        p.stage ?? s.stage,
        status,
        toJson(p.st),
        p.calls ?? 0,
        now,
        s.id,
      );
      return true;
    });
    if (!ok) return false;
    this.emitter.emit(s.id);
    if (status === 'running') this.enqueue(s.id, s.step_seq + 1, s.workspace_id);
    return true;
  }

  private fail(s: SessionRow, message: string): void {
    const changed = this.db.tx(() => {
      const r = this.db.run(`UPDATE engineer_sessions SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'running'`, message.slice(0, 600), nowIso(), s.id);
      if (r.changes) this.insertEvent(s.id, s.turn, { agent: 'System', kind: 'error', text: message });
      return r.changes > 0;
    });
    if (changed) this.emitter.emit(s.id);
  }

  /** A short "now doing…" line, shown straight away (not part of the saved step). */
  private say(s: SessionRow, agent: Speaker, kind: EventKind, text: string): void {
    const cur = this.row(s.id);
    if (!cur || cur.status !== 'running') return;
    this.insertEvent(s.id, s.turn, { agent, kind, text });
    this.emitter.emit(s.id);
  }

  private insertEvent(sessionId: string, turn: number, e: Ev): number {
    const row = this.db.get<{ id: number }>('INSERT INTO engineer_events (session_id, turn, agent, kind, text, data_json, created_at) VALUES (?,?,?,?,?,?,?) RETURNING id', sessionId, turn, e.agent, e.kind, clip(e.text, 6000), e.data === undefined ? null : toJson(e.data), nowIso());
    if (!row) throw new Error('Could not save the AI Engineer event.');
    return row.id;
  }

  private enqueue(id: string, seq: number, workspaceId: string): void {
    this.queue.enqueue('engineer.step', { sessionId: id, seq }, { dedupeKey: `engineer:${id}:${seq}`, workspaceId, maxAttempts: STEP_ATTEMPTS });
  }

  private waitFor(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.emitter.off(id, done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      this.emitter.once(id, done);
    });
  }

  /* ----------------------------------- small helpers ----------------------------------- */

  private row(id: string): SessionRow | undefined {
    return this.db.get<SessionRow>('SELECT * FROM engineer_sessions WHERE id = ?', id);
  }
  private mustRow(workspaceId: string, id: string): SessionRow {
    const r = this.db.get<SessionRow>('SELECT * FROM engineer_sessions WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!r) throw notFound('That chat');
    return r;
  }
  /** Only the person who started a chat (or an owner or admin) may steer, stop or delete it. */
  private mustWritable(workspaceId: string, id: string, actor: Actor): SessionRow {
    const r = this.mustRow(workspaceId, id);
    if (r.user_id !== actor.id && !actor.admin) throw forbidden('Only the person who started this chat can change it.');
    return r;
  }
  private state(s: SessionRow): State {
    return { ...freshState(''), ...parseJson<Partial<State>>(s.state_json, {}) } as State;
  }
  private fileRows(id: string): FileRow[] {
    return this.db.all<FileRow>('SELECT * FROM engineer_files WHERE session_id = ? ORDER BY created_at, path', id);
  }
  private fileMeta(f: FileRow) {
    return { path: f.path, purpose: f.purpose ?? '', kind: f.kind, version: f.version, bytes: Buffer.byteLength(f.content), updatedAt: f.updated_at };
  }
  private assertCapacity(workspaceId: string, exceptId?: string): void {
    const n = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM engineer_sessions WHERE workspace_id = ? AND status = 'running' AND id != ?`, workspaceId, exceptId ?? '')?.n ?? 0;
    if (n >= this.limits.maxRunning) throw tooMany(`Your team is already building ${n} things at once. Wait for one to finish, or stop one.`);
  }

  view(r: SessionRow, userId?: string) {
    const st = this.state(r);
    return {
      id: r.id,
      title: r.title,
      status: r.status,
      stage: r.stage,
      turn: r.turn,
      source: r.source,
      aiProvider: r.ai_provider ?? null,
      aiModel: r.ai_model ?? null,
      profileId: r.profile_id ?? null,
      profileName: r.profile_name ?? null,
      error: r.error,
      llmCalls: r.llm_calls,
      questions: r.status === 'awaiting_answer' ? st.pendingQuestions : [],
      mine: r.user_id === userId,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
