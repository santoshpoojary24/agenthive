import { nowIso, parseJson, toJson } from '../../db/index.ts';
import { newId } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import { renderDeep, renderString, type Scope } from '../../lib/template.ts';
import { untrusted } from '../../lib/rows.ts';
import type { Actor } from '../audit.ts';
import { BudgetError } from '../usage.ts';
import { isRetryable } from '../queue.ts';
import type { ApprovalView } from '../approvals.ts';
import type { TaskOutcome, TaskRow } from '../agents.ts';
import type { JobQueue } from '../queue.ts';
import { NODE_BY_TYPE, type Graph, type GraphNode, type NodeCtx, type NodeDeps, type NodeResult, type WaitSpec } from './nodes.ts';

interface FrontierItem {
  nodeId: string;
  scope: { item?: unknown; index?: number };
}
interface WaitingItem {
  key: string;
  nodeId: string;
  stepId: string;
  wait: WaitSpec;
  scope: FrontierItem['scope'];
}
export interface RunState {
  started: boolean;
  frontier: FrontierItem[];
  outputs: Record<string, unknown>;
  vars: Record<string, unknown>;
  waiting: WaitingItem[];
  executed: number;
  lastOutput: unknown;
}

export interface RunRow {
  id: string;
  workspace_id: string;
  automation_id: string;
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
  mode: 'live' | 'test';
  trigger_type: string;
  trigger_json: string;
  graph_json: string;
  state_json: string;
  dedupe_key: string | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const MAX_NODE_EXECUTIONS = 300;
const OUTPUT_CAP = 40_000;

function cap(v: unknown, max = OUTPUT_CAP): unknown {
  if (v === undefined) return null;
  const s = JSON.stringify(v);
  if (!s || s.length <= max) return v;
  return { truncated: true, preview: s.slice(0, max) };
}

class NodeFailure extends Error {}

const freshState = (): RunState => ({ started: false, frontier: [], outputs: {}, vars: {}, waiting: [], executed: 0, lastOutput: null });
/** state_json starts as "{}" so every field must be defaulted. */
export const loadState = (json: string): RunState => ({ ...freshState(), ...parseJson<Partial<RunState>>(json, {}) });

export class Engine {
  private locks = new Map<string, Promise<unknown>>();
  /** First pause between tries of an AI step (doubles each time). Tests shorten it. */
  aiRetryBaseMs = 2_000;

  constructor(
    private readonly deps: NodeDeps,
    private readonly queue: JobQueue,
  ) {
    queue.register('run.execute', async (p) => {
      await this.processRun(p.runId);
    });
    queue.register('run.resume', async (p) => {
      await this.processRun(p.runId, { key: p.key, payload: p.payload ?? {} });
    });
    deps.approvals.onDecision((a, d) => this.onApproval(a, d));
    deps.agents.onTaskFinished((t, o) => this.onTaskFinished(t, o));
  }

  /* -------------------------------- starting -------------------------------- */

  startRun(automation: { id: string; workspace_id: string; graph_json: string }, trigger: { type: string; payload: unknown }, opts: { mode?: 'live' | 'test'; dedupeKey?: string } = {}): string | null {
    const id = newId('run');
    try {
      this.deps.db.run(
        `INSERT INTO automation_runs (id, workspace_id, automation_id, status, mode, trigger_type, trigger_json, graph_json, state_json, dedupe_key, created_at)
         VALUES (?,?,?,'queued',?,?,?,?,'{}',?,?)`,
        id,
        automation.workspace_id,
        automation.id,
        opts.mode ?? 'live',
        trigger.type,
        toJson(cap(trigger.payload, 100_000)),
        automation.graph_json,
        opts.dedupeKey ?? null,
        nowIso(),
      );
    } catch (e) {
      if (opts.dedupeKey && /UNIQUE/i.test(String((e as Error).message))) return null; // same event delivered twice
      throw e;
    }
    this.deps.db.run('UPDATE automations SET last_run_at = ? WHERE id = ?', nowIso(), automation.id);
    this.queue.enqueue('run.execute', { runId: id }, { workspaceId: automation.workspace_id, maxAttempts: 3 });
    return id;
  }

  /** Waits until a run reaches a terminal state (used by "respond after run" webhooks and tests). */
  async waitForRun(runId: string, timeoutMs = 25_000): Promise<RunRow | undefined> {
    const start = Date.now();
    for (;;) {
      const r = this.deps.db.get<RunRow>('SELECT * FROM automation_runs WHERE id = ?', runId);
      if (!r || TERMINAL.has(r.status) || Date.now() - start > timeoutMs) return r;
      await new Promise((res) => setTimeout(res, 60));
    }
  }

  cancelRun(workspaceId: string, runId: string, actor: Actor): void {
    const r = this.deps.db.get<RunRow>('SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?', runId, workspaceId);
    if (!r) throw new AppError(404, 'not_found', 'Run not found.');
    if (TERMINAL.has(r.status)) throw new AppError(409, 'conflict', `This run already ${r.status}.`);
    this.finalize(r.id, 'cancelled', 'Cancelled by a team member.');
    this.deps.audit.log({ workspaceId, actor, action: 'run.cancelled', target: { type: 'run', id: runId } });
  }

  /* -------------------------------- processing -------------------------------- */

  private async withLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(runId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(runId, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(runId) === next) this.locks.delete(runId);
    }
  }

  private finalize(runId: string, status: 'succeeded' | 'failed' | 'cancelled', error?: string | null, state?: RunState) {
    const db = this.deps.db;
    const cost = db.get<{ s: number | null }>('SELECT SUM(cost_usd) AS s FROM usage_ledger WHERE run_id = ?', runId)?.s ?? 0;
    db.run(`UPDATE automation_runs SET status = ?, error = ?, cost_usd = ?, finished_at = ?, state_json = COALESCE(?, state_json) WHERE id = ?`, status, error ?? null, cost, nowIso(), state ? toJson(state) : null, runId);
    if (status !== 'succeeded') {
      db.run(`UPDATE approvals SET status = 'expired', decided_at = ? WHERE run_id = ? AND status = 'pending'`, nowIso(), runId);
      db.run(`UPDATE tasks SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued','waiting_approval')`, nowIso(), runId);
      db.run(`UPDATE run_steps SET status = 'skipped', finished_at = ? WHERE run_id = ? AND status IN ('waiting','running')`, nowIso(), runId);
    }
  }

  private buildScope(run: RunRow, state: RunState, graph: Graph, item: FrontierItem['scope']): Scope {
    const ws = this.deps.db.get<{ name: string; timezone: string }>('SELECT name, timezone FROM workspaces WHERE id = ?', run.workspace_id);
    const steps: Record<string, { output: unknown; name: string }> = {};
    for (const n of graph.nodes) if (n.id in state.outputs) steps[n.id] = { output: state.outputs[n.id], name: n.name };
    return {
      trigger: parseJson<unknown>(run.trigger_json, {}),
      steps,
      vars: state.vars,
      item: item.item,
      index: item.index,
      run: { id: run.id, mode: run.mode, automationId: run.automation_id },
      workspace: { name: ws?.name ?? '', timezone: ws?.timezone ?? 'UTC' },
      now: new Date().toISOString(),
    };
  }

  private outgoing(graph: Graph, nodeId: string, handle: string): string[] {
    return graph.edges.filter((e) => e.source === nodeId && (e.sourceHandle || 'out') === handle).map((e) => e.target);
  }

  async processRun(runId: string, resume?: { key: string; payload: Record<string, any> }): Promise<void> {
    await this.withLock(runId, () => this.process(runId, resume));
  }

  private async process(runId: string, resume?: { key: string; payload: Record<string, any> }): Promise<void> {
    const db = this.deps.db;
    const run = db.get<RunRow>('SELECT * FROM automation_runs WHERE id = ?', runId);
    if (!run || TERMINAL.has(run.status)) return;
    const graph = parseJson<Graph>(run.graph_json, { nodes: [], edges: [] });
    const state = loadState(run.state_json);
    const startedAt = Date.now();
    const log = this.deps.log.child({ run: run.id, automation: run.automation_id });

    db.run(`UPDATE automation_runs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`, nowIso(), runId);
    const save = () => db.run('UPDATE automation_runs SET state_json = ? WHERE id = ?', toJson(state), runId);

    try {
      if (!state.started) {
        const trigger = graph.nodes.find((n) => n.type.startsWith('trigger.'));
        if (!trigger) throw new NodeFailure('This automation has no trigger.');
        state.started = true;
        state.outputs[trigger.id] = parseJson(run.trigger_json, {});
        const stepId = newId('stp');
        db.run(`INSERT INTO run_steps (id, run_id, node_id, node_type, node_name, status, input_json, output_json, started_at, finished_at) VALUES (?,?,?,?,?,'succeeded',NULL,?,?,?)`, stepId, runId, trigger.id, trigger.type, trigger.name, toJson(cap(state.outputs[trigger.id])), nowIso(), nowIso());
        for (const t of this.outgoing(graph, trigger.id, 'out')) state.frontier.push({ nodeId: t, scope: {} });
        save();
      }

      if (resume) {
        const idx = state.waiting.findIndex((w) => w.key === resume.key);
        if (idx >= 0) {
          const [w] = state.waiting.splice(idx, 1);
          const node = graph.nodes.find((n) => n.id === w.nodeId)!;
          await this.resolveWaiting(run, graph, state, node, w, resume.payload);
          save();
        }
      }

      while (state.frontier.length) {
        const live = db.get<{ status: string }>('SELECT status FROM automation_runs WHERE id = ?', runId);
        if (!live || TERMINAL.has(live.status)) return; // cancelled while running
        if (db.get<{ paused: number }>('SELECT paused FROM workspaces WHERE id = ?', run.workspace_id)?.paused) throw new NodeFailure('The workspace is paused, so this run was stopped.');
        if (state.executed >= MAX_NODE_EXECUTIONS) throw new NodeFailure(`This run did more than ${MAX_NODE_EXECUTIONS} steps and was stopped to protect you from loops.`);
        if (Date.now() - startedAt > this.deps.config.runTimeoutSeconds * 1000) throw new NodeFailure('The run took too long and was stopped.');

        const item = state.frontier.shift()!;
        const node = graph.nodes.find((n) => n.id === item.nodeId);
        if (!node) continue;
        const outcome = await this.runNode(run, graph, state, node, item.scope);
        save();
        if (outcome === 'stopped') return;
      }

      if (state.waiting.length) {
        db.run(`UPDATE automation_runs SET status = 'waiting', state_json = ? WHERE id = ?`, toJson(state), runId);
        return;
      }
      this.finalize(runId, 'succeeded', null, state);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!(e instanceof NodeFailure || e instanceof AppError || e instanceof BudgetError)) log.error('run crashed', { error: (e as Error)?.stack ?? msg });
      this.finalize(runId, 'failed', msg, state);
      this.noteFailureOnConversation(run, msg);
      this.deps.notifications.create({
        workspaceId: run.workspace_id,
        kind: 'run_failed',
        title: 'An automation run failed',
        body: msg.slice(0, 400),
        link: `/automations/${run.automation_id}?run=${run.id}`,
      });
    }
  }

  /** When the run was started by a customer message, tell the team on that chat that the answer did not go out. */
  private noteFailureOnConversation(run: RunRow, msg: string): void {
    try {
      const conversationId = String((parseJson<Record<string, unknown>>(run.trigger_json, {}) as any)?.conversationId ?? '');
      if (!conversationId || run.mode !== 'live') return;
      this.deps.db.run(
        'UPDATE conversations SET routing_note = ?, routing_at = ? WHERE id = ? AND workspace_id = ?',
        `The workflow could not answer this message: ${msg.slice(0, 220)} Reply yourself, or open the run in Automations to see the step that failed.`,
        nowIso(),
        conversationId,
        run.workspace_id,
      );
    } catch {
      /* a note is a courtesy; never hurt the run for it */
    }
  }

  /**
   * Runs that are marked queued or running but have no job left to carry them (the job ran out of tries, or the server was
   * killed at the wrong moment) would hang for ever. Fail them clearly so the customer's chat and the history say so.
   */
  sweepOrphanedRuns(olderThanMs = 15 * 60_000): number {
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    const rows = this.deps.db.all<RunRow>(
      `SELECT * FROM automation_runs r WHERE r.status IN ('queued','running') AND COALESCE(r.started_at, r.created_at) < ?
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('queued','running') AND j.type IN ('run.execute','run.resume') AND j.payload_json LIKE '%' || r.id || '%')`,
      cutoff,
    );
    for (const r of rows) {
      const msg = 'This run was interrupted and could not be finished. Run it again if it still matters.';
      this.finalize(r.id, 'failed', msg);
      this.noteFailureOnConversation(r, msg);
    }
    return rows.length;
  }

  /** @returns 'stopped' when a Stop node ended the run */
  private async runNode(run: RunRow, graph: Graph, state: RunState, node: GraphNode, itemScope: FrontierItem['scope']): Promise<'ok' | 'stopped'> {
    const db = this.deps.db;
    const def = NODE_BY_TYPE.get(node.type);
    if (!def) throw new NodeFailure(`Unknown step type “${node.type}”.`);
    state.executed++;
    const scope = this.buildScope(run, state, graph, itemScope);
    const waitKey = `${node.id}#${state.executed}`;
    const stepId = newId('stp');
    let rendered: unknown = {};
    try {
      rendered = renderDeep(node.config ?? {}, scope);
    } catch {
      rendered = node.config;
    }
    db.run(`INSERT INTO run_steps (id, run_id, node_id, node_type, node_name, status, input_json, started_at) VALUES (?,?,?,?,?,'running',?,?)`, stepId, run.id, node.id, node.type, node.name, toJson(cap(rendered, 8000)), nowIso());

    const ctx: NodeCtx = {
      deps: this.deps,
      workspaceId: run.workspace_id,
      runId: run.id,
      node,
      mode: run.mode,
      scope,
      waitKey,
      render: <T,>(v: T) => renderDeep(v, scope),
      renderPrompt: (s: string) => renderString(s, scope, { wrap: (t) => untrusted('data', t) }) as string,
    };

    // AI steps are safe to repeat and often meet a busy model (rate limit, 503), so they always get a few more tries,
    // spaced out, even when nobody set “retries” on the step. Steps that send something outside keep the number chosen.
    const isAi = node.type === 'action.agent' || node.type === 'action.ai';
    const configured = 1 + Math.min(Math.max(Number(node.retries) || 0, 0), 3);
    const maxAttempts = isAi ? Math.max(configured, 3) : configured;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await def.run(ctx, node.config ?? {});
        return this.applyResult(run, graph, state, node, stepId, waitKey, itemScope, result, attempt);
      } catch (e) {
        lastErr = e;
        const transient = isAi && (isRetryable(e) || (e instanceof AppError && e.code === 'agent_failed' && /rate|quota|busy|unavailable|overloaded|timed? ?out|503|429/i.test(e.message)));
        const retryable = !(e instanceof BudgetError) && !(e instanceof AppError && e.status < 500 && e.status !== 429) && !(e instanceof NodeFailure);
        if (attempt < maxAttempts && (retryable || transient)) {
          await new Promise((r) => setTimeout(r, (isAi ? this.aiRetryBaseMs : 400) * 2 ** (attempt - 1)));
          continue;
        }
        break;
      }
    }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    db.run(`UPDATE run_steps SET status = 'failed', error = ?, finished_at = ?, attempt = ? WHERE id = ?`, msg.slice(0, 1000), nowIso(), maxAttempts, stepId);
    if (node.onError === 'continue') {
      state.outputs[node.id] = { error: msg, failed: true };
      state.lastOutput = state.outputs[node.id];
      for (const t of this.outgoing(graph, node.id, 'out')) state.frontier.push({ nodeId: t, scope: itemScope });
      return 'ok';
    }
    throw new NodeFailure(`“${node.name}” failed: ${msg}`);
  }

  private applyResult(run: RunRow, graph: Graph, state: RunState, node: GraphNode, stepId: string, waitKey: string, itemScope: FrontierItem['scope'], result: NodeResult, attempt: number): 'ok' | 'stopped' {
    const db = this.deps.db;
    if (result.wait) {
      state.waiting.push({ key: waitKey, nodeId: node.id, stepId, wait: result.wait, scope: itemScope });
      db.run(`UPDATE run_steps SET status = 'waiting', output_json = ?, attempt = ? WHERE id = ?`, toJson(cap({ waitingFor: result.wait.kind })), attempt, stepId);
      if (result.wait.kind === 'delay') {
        this.queue.enqueue('run.resume', { runId: run.id, key: waitKey, payload: {} }, { runAt: new Date(result.wait.until), dedupeKey: `resume:${run.id}:${waitKey}`, workspaceId: run.workspace_id });
      }
      return 'ok';
    }
    state.outputs[node.id] = result.output ?? {};
    state.lastOutput = result.output ?? {};
    db.run(`UPDATE run_steps SET status = 'succeeded', output_json = ?, finished_at = ?, attempt = ? WHERE id = ?`, toJson(cap(result.output ?? {})), nowIso(), attempt, stepId);

    if (node.type === 'logic.set' && result.output && typeof result.output === 'object') Object.assign(state.vars, result.output);
    if (result.stop) {
      state.frontier = [];
      this.finalize(run.id, result.stop.status, result.stop.status === 'failed' ? result.stop.message || 'Stopped by a Stop step.' : null, state);
      return 'stopped';
    }
    if (result.items) {
      const targets = this.outgoing(graph, node.id, 'each');
      result.items.forEach((it, index) => {
        for (const t of targets) state.frontier.push({ nodeId: t, scope: { item: it, index } });
      });
      return 'ok';
    }
    for (const t of this.outgoing(graph, node.id, result.branch || 'out')) state.frontier.push({ nodeId: t, scope: itemScope });
    return 'ok';
  }

  private async resolveWaiting(run: RunRow, graph: Graph, state: RunState, node: GraphNode, w: WaitingItem, payload: Record<string, any>): Promise<void> {
    const db = this.deps.db;
    const def = NODE_BY_TYPE.get(node.type);
    const scope = this.buildScope(run, state, graph, w.scope);
    const ctx: NodeCtx = {
      deps: this.deps,
      workspaceId: run.workspace_id,
      runId: run.id,
      node,
      mode: run.mode,
      scope,
      waitKey: w.key,
      render: <T,>(v: T) => renderDeep(v, scope),
      renderPrompt: (s: string) => renderString(s, scope, { wrap: (t) => untrusted('data', t) }) as string,
    };
    try {
      const result: NodeResult = def?.resume ? await def.resume(ctx, w.wait, payload, node.config ?? {}) : { output: payload };
      state.outputs[node.id] = result.output ?? {};
      state.lastOutput = result.output ?? {};
      db.run(`UPDATE run_steps SET status = 'succeeded', output_json = ?, finished_at = ? WHERE id = ?`, toJson(cap(result.output ?? {})), nowIso(), w.stepId);
      for (const t of this.outgoing(graph, node.id, result.branch || 'out')) state.frontier.push({ nodeId: t, scope: w.scope });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      db.run(`UPDATE run_steps SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`, msg.slice(0, 1000), nowIso(), w.stepId);
      if (node.onError === 'continue') {
        state.outputs[node.id] = { error: msg, failed: true };
        for (const t of this.outgoing(graph, node.id, 'out')) state.frontier.push({ nodeId: t, scope: w.scope });
      } else throw new NodeFailure(`“${node.name}” failed: ${msg}`);
    }
  }

  /* ------------------------------ external wake-ups ------------------------------ */

  private async onApproval(a: ApprovalView, decision: 'approved' | 'rejected' | 'expired'): Promise<void> {
    const t = a.payload?.type;
    if ((t !== 'run_gate' && t !== 'run_action') || !a.payload.runId) return;
    this.queue.enqueue(
      'run.resume',
      { runId: a.payload.runId, key: a.payload.waitKey, payload: { decision, note: a.decisionNote, by: a.decidedBy } },
      { workspaceId: a.workspaceId, dedupeKey: `resume:${a.payload.runId}:${a.payload.waitKey}` },
    );
  }

  private async onTaskFinished(task: TaskRow, outcome: TaskOutcome): Promise<void> {
    if (!task.run_id || task.source !== 'automation') return;
    const runId = task.run_id;
    // Take the run lock first: if the run is still saving the "waiting" state we must see it.
    await this.withLock(runId, async () => {
      const run = this.deps.db.get<RunRow>('SELECT * FROM automation_runs WHERE id = ?', runId);
      if (!run || TERMINAL.has(run.status)) return;
      const state = loadState(run.state_json);
      const w = state.waiting.find((x) => x.wait.kind === 'task' && x.wait.taskId === task.id);
      if (!w) return; // finished inline; the node already consumed the result
      this.queue.enqueue('run.resume', { runId, key: w.key, payload: { outcome } }, { workspaceId: run.workspace_id, dedupeKey: `resume:${runId}:${w.key}` });
    });
  }
}
