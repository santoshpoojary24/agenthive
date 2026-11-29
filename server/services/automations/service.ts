import { type Db, nowIso, parseJson, toJson } from '../../db/index.ts';
import type { Config } from '../../config.ts';
import { newId, randomToken, safeEqual, type SecretBox } from '../../lib/crypto.ts';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.ts';
import { isValidCron, isValidTimezone, nextCronRun, describeCron } from '../../lib/cron.ts';
import type { Logger } from '../../lib/logger.ts';
import { camel, camelAll } from '../../lib/rows.ts';
import type { Actor, AuditService } from '../audit.ts';
import type { Engine, RunRow } from './engine.ts';
import { NODE_BY_TYPE, nodeCatalog, nodeHandles, type Graph, type GraphNode, type NodeDeps } from './nodes.ts';
import { buildTemplate, TEMPLATES, type TemplateParams } from './templates.ts';
import { THEMES } from './templates-gallery.ts';
import type { FinishedCall } from '../../voice/service.ts';

export interface AutomationRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  status: 'draft' | 'active' | 'paused';
  graph_json: string;
  trigger_type: string | null;
  trigger_config_json: string;
  webhook_token: string | null;
  webhook_secret_enc: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  template_key: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Issue {
  nodeId: string | null;
  message: string;
}

export interface WebhookRequest {
  method: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  body: unknown;
}

const MAX_NODES = 80;
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'x-agenthive-secret', 'x-forwarded-for', 'x-real-ip', 'proxy-authorization']);

export interface RouteReport {
  started: number;
  startedNames: string[];
  /** Active workflows that listen to this account and this kind of event. */
  listening: number;
  /** Workflows that listen here but are switched off. */
  switchedOff: string[];
  skippedByKeyword: string[];
  /** Runs not started because the same event had already started them. */
  duplicates: number;
}

export class AutomationService {
  constructor(
    private readonly deps: NodeDeps,
    private readonly engine: Engine,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
    private readonly log: Logger,
  ) {}

  private get db(): Db {
    return this.deps.db;
  }
  private get config(): Config {
    return this.deps.config;
  }

  /* --------------------------------- catalog --------------------------------- */

  catalog() {
    return {
      nodes: nodeCatalog(),
      templates: TEMPLATES,
      themes: THEMES,
      operators: Array.from(new Set(nodeCatalog().flatMap((n) => n.fields.filter((f) => f.type === 'conditions').map(() => 'conditions')))),
    };
  }

  /* ----------------------------------- reads ----------------------------------- */

  row(workspaceId: string, id: string): AutomationRow {
    const r = this.db.get<AutomationRow>('SELECT * FROM automations WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!r) throw notFound('Automation');
    return r;
  }

  private summarize(a: AutomationRow) {
    const stats = this.db.get<{ total: number; failed: number; last: string | null }>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, MAX(created_at) AS last
       FROM automation_runs WHERE automation_id = ? AND mode = 'live' AND created_at > ?`,
      a.id,
      new Date(Date.now() - 7 * 86400_000).toISOString(),
    );
    const lastRun = this.db.get<{ status: string; error: string | null; created_at: string }>(
      `SELECT status, error, created_at FROM automation_runs WHERE automation_id = ? AND mode = 'live' ORDER BY created_at DESC LIMIT 1`,
      a.id,
    );
    const cfg = parseJson<Record<string, any>>(a.trigger_config_json, {});
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      status: a.status,
      triggerType: a.trigger_type,
      triggerSummary: this.describeTrigger(a.trigger_type, cfg),
      nextRunAt: a.next_run_at,
      lastRunAt: a.last_run_at,
      templateKey: a.template_key,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
      runs7d: stats?.total ?? 0,
      failed7d: stats?.failed ?? 0,
      lastRun: lastRun ? camel(lastRun) : null,
      nodeCount: parseJson<Graph>(a.graph_json, { nodes: [], edges: [] }).nodes.length,
    };
  }

  private describeTrigger(type: string | null, cfg: Record<string, any>): string {
    switch (type) {
      case 'trigger.manual':
        return 'Runs when you press Run';
      case 'trigger.webhook':
        return 'Runs when its webhook URL is called';
      case 'trigger.schedule':
        return cfg.mode === 'interval' ? `Every ${cfg.everyMinutes} minute${Number(cfg.everyMinutes) === 1 ? '' : 's'}` : describeCron(String(cfg.cron || ''));
      case 'trigger.call_ended':
        return { any: 'When any call ends', inbound: 'When a customer’s call ends', outbound: 'When a call we made ends', missed: 'When a call is not answered' }[String(cfg.which ?? 'any')] ?? 'When a call ends';
      case 'trigger.app_event': {
        const conn = cfg.connectionId ? this.deps.connections.rowById(String(cfg.connectionId)) : undefined;
        return conn ? `${conn.label}: ${cfg.event}` : 'When something happens in an app';
      }
      default:
        return 'No trigger yet';
    }
  }

  list(workspaceId: string) {
    return this.db.all<AutomationRow>('SELECT * FROM automations WHERE workspace_id = ? ORDER BY updated_at DESC', workspaceId).map((a) => this.summarize(a));
  }

  get(workspaceId: string, id: string, baseUrl?: string) {
    const a = this.row(workspaceId, id);
    const graph = parseJson<Graph>(a.graph_json, { nodes: [], edges: [] });
    return {
      ...this.summarize(a),
      graph,
      issues: this.validate(workspaceId, graph),
      webhook: a.webhook_token ? this.webhookInfo(a, baseUrl) : null,
    };
  }

  private webhookInfo(a: AutomationRow, baseUrl?: string) {
    const base = (this.config.appUrl ?? baseUrl ?? '').replace(/\/+$/, '');
    return { url: `${base}/hooks/${a.webhook_token}`, requiresSecret: Boolean(a.webhook_secret_enc) };
  }

  /* --------------------------------- validation --------------------------------- */

  validate(workspaceId: string, graph: Graph): Issue[] {
    const issues: Issue[] = [];
    const add = (nodeId: string | null, message: string) => issues.push({ nodeId, message });
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return [{ nodeId: null, message: 'The workflow is empty.' }];
    if (graph.nodes.length > MAX_NODES) add(null, `A workflow can have at most ${MAX_NODES} steps.`);

    const ids = new Set<string>();
    for (const n of graph.nodes) {
      if (ids.has(n.id)) add(n.id, 'Two steps share the same id.');
      ids.add(n.id);
    }
    const triggers = graph.nodes.filter((n) => n.type.startsWith('trigger.'));
    if (triggers.length === 0) add(null, 'Add a trigger so the workflow knows when to start.');
    if (triggers.length > 1) add(triggers[1].id, 'A workflow can only have one trigger.');

    for (const n of graph.nodes) {
      const def = NODE_BY_TYPE.get(n.type);
      if (!def) {
        add(n.id, `Unknown step type “${n.type}”.`);
        continue;
      }
      try {
        for (const m of def.validate?.(n.config ?? {}, this.deps, workspaceId) ?? []) add(n.id, m);
      } catch (e) {
        add(n.id, e instanceof Error ? e.message : 'This step is not configured correctly.');
      }
    }

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges) {
      const s = byId.get(e.source);
      const t = byId.get(e.target);
      if (!s || !t) {
        add(null, 'A connection points to a step that no longer exists.');
        continue;
      }
      if (t.type.startsWith('trigger.')) add(t.id, 'Nothing can lead into a trigger.');
      const handles = nodeHandles(s);
      if (!handles.includes(e.sourceHandle || 'out')) add(s.id, `A connection leaves this step from “${e.sourceHandle}”, which does not exist (the step was probably reconfigured). Reconnect it.`);
    }

    // cycles + reachability
    const adj = new Map<string, string[]>();
    for (const e of graph.edges) adj.set(e.source, [...(adj.get(e.source) ?? []), e.target]);
    const state = new Map<string, 1 | 2>();
    let cyclic = false;
    const dfs = (id: string) => {
      if (cyclic) return;
      state.set(id, 1);
      for (const nx of adj.get(id) ?? []) {
        if (state.get(nx) === 1) cyclic = true;
        else if (!state.has(nx) && byId.has(nx)) dfs(nx);
      }
      state.set(id, 2);
    };
    for (const n of graph.nodes) if (!state.has(n.id)) dfs(n.id);
    if (cyclic) add(null, 'The workflow loops back on itself. Use a Loop step to repeat work instead of connecting a step back to an earlier one.');

    if (triggers.length === 1) {
      const seen = new Set<string>();
      const stack = [triggers[0].id];
      while (stack.length) {
        const id = stack.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        stack.push(...(adj.get(id) ?? []));
      }
      for (const n of graph.nodes) if (!seen.has(n.id)) add(n.id, 'This step is not connected to the trigger, so it will never run.');
      if (graph.nodes.length > 1 && !(adj.get(triggers[0].id) ?? []).length) add(triggers[0].id, 'Connect the trigger to the first step.');
    }
    return issues;
  }

  /** Normalise + sanity-check a graph coming from the client. */
  private cleanGraph(graph: any): Graph {
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw badRequest('The workflow is not valid.');
    if (graph.nodes.length > MAX_NODES) throw badRequest(`A workflow can have at most ${MAX_NODES} steps.`);
    const nodes: GraphNode[] = graph.nodes.map((n: any) => ({
      id: String(n.id).slice(0, 64),
      type: String(n.type),
      name: String(n.name ?? n.type).slice(0, 80),
      position: { x: Number(n.position?.x) || 0, y: Number(n.position?.y) || 0 },
      config: n.config && typeof n.config === 'object' ? n.config : {},
      ...(n.onError === 'continue' ? { onError: 'continue' as const } : {}),
      ...(Number(n.retries) > 0 ? { retries: Math.min(3, Math.floor(Number(n.retries))) } : {}),
    }));
    const edges = graph.edges.map((e: any) => ({
      id: String(e.id || newId('e', 6)).slice(0, 64),
      source: String(e.source),
      target: String(e.target),
      ...(e.sourceHandle && e.sourceHandle !== 'out' ? { sourceHandle: String(e.sourceHandle) } : {}),
    }));
    const clean = { nodes, edges };
    if (JSON.stringify(clean).length > 1_000_000) throw badRequest('This workflow is too large.');
    return clean;
  }

  private triggerOf(graph: Graph): GraphNode | undefined {
    return graph.nodes.find((n) => n.type.startsWith('trigger.'));
  }

  private nextRun(cfg: Record<string, any>, workspaceId: string, after = new Date()): string | null {
    if (cfg.mode === 'interval') {
      const mins = Math.max(1, Number(cfg.everyMinutes) || 60);
      return new Date(after.getTime() + mins * 60_000).toISOString();
    }
    const tz = cfg.timezone && isValidTimezone(cfg.timezone) ? cfg.timezone : this.db.get<{ timezone: string }>('SELECT timezone FROM workspaces WHERE id = ?', workspaceId)?.timezone || 'UTC';
    if (!cfg.cron || !isValidCron(String(cfg.cron))) return null;
    return nextCronRun(String(cfg.cron), after, tz)?.toISOString() ?? null;
  }

  /* ----------------------------------- writes ----------------------------------- */

  create(
    workspaceId: string,
    userId: string | null,
    input: { name?: string; description?: string; graph?: unknown; template?: { key: string; params?: TemplateParams } },
    actor: Actor,
  ) {
    let name = (input.name ?? '').trim();
    let description = input.description ?? '';
    let graph: Graph;
    let templateKey: string | null = null;
    if (input.template) {
      const t = buildTemplate(input.template.key, input.template.params ?? {});
      // The chosen entities must belong to this workspace.
      for (const id of [input.template.params?.connectionId, input.template.params?.targetConnectionId, ...Object.values(input.template.params?.connections ?? {})]) {
        if (id && !this.db.get('SELECT 1 AS x FROM connections WHERE id = ? AND workspace_id = ?', id, workspaceId)) throw badRequest('That app is not connected in this workspace.');
      }
      if (input.template.params?.agentId && !this.db.get('SELECT 1 AS x FROM agents WHERE id = ? AND workspace_id = ?', input.template.params.agentId, workspaceId)) throw badRequest('That AI employee does not exist in this workspace.');
      graph = t.graph;
      name = name || t.name;
      description = description || t.description;
      templateKey = input.template.key;
    } else if (input.graph) {
      graph = this.cleanGraph(input.graph);
    } else {
      const trig = NODE_BY_TYPE.get('trigger.manual')!;
      graph = { nodes: [{ id: 'trigger', type: trig.type, name: 'Manual start', position: { x: 80, y: 0 }, config: trig.defaultConfig() }], edges: [] };
    }
    if (!name) name = 'Untitled workflow';
    const id = newId('aut');
    const trig = this.triggerOf(graph);
    const now = nowIso();
    this.db.run(
      `INSERT INTO automations (id, workspace_id, name, description, status, graph_json, trigger_type, trigger_config_json, template_key, created_by, created_at, updated_at)
       VALUES (?,?,?,?, 'draft', ?,?,?,?,?,?,?)`,
      id,
      workspaceId,
      name.slice(0, 120),
      description.slice(0, 1000),
      toJson(graph),
      trig?.type ?? null,
      toJson(trig?.config ?? {}),
      templateKey,
      userId,
      now,
      now,
    );
    if (trig?.type === 'trigger.webhook') this.db.run('UPDATE automations SET webhook_token = ? WHERE id = ?', randomToken(24), id);
    this.audit.log({ workspaceId, actor, action: 'automation.created', target: { type: 'automation', id }, detail: { name, template: templateKey } });
    // An employee who is told to work a channel needs that app: grant it (never narrowing access they already have).
    const tp = input.template?.params;
    if (tp?.agentId && tp.connectionId && !this.deps.agents.accessForConnection(workspaceId, tp.connectionId).some((a) => a.agentId === tp.agentId)) {
      this.deps.agents.setAccess(workspaceId, tp.agentId, tp.connectionId, {}, actor);
    }
    return this.get(workspaceId, id);
  }

  update(workspaceId: string, id: string, patch: { name?: string; description?: string; graph?: unknown }, actor: Actor) {
    const a = this.row(workspaceId, id);
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw badRequest('Give the workflow a name.');
      sets.push('name = ?');
      args.push(patch.name.trim().slice(0, 120));
    }
    if (patch.description !== undefined) {
      sets.push('description = ?');
      args.push(patch.description.slice(0, 1000));
    }
    if (patch.graph !== undefined) {
      const graph = this.cleanGraph(patch.graph);
      if (a.status === 'active') {
        const issues = this.validate(workspaceId, graph);
        if (issues.length) throw new AppError(422, 'invalid_workflow', 'This workflow is live, so it must stay valid. Fix the highlighted steps or pause it first.', { issues });
      }
      const trig = this.triggerOf(graph);
      sets.push('graph_json = ?', 'trigger_type = ?', 'trigger_config_json = ?');
      args.push(toJson(graph), trig?.type ?? null, toJson(trig?.config ?? {}));
      // The URL exists as soon as the trigger does, so it can be pasted into the other system before switching on.
      if (trig?.type === 'trigger.webhook' && !a.webhook_token) {
        sets.push('webhook_token = ?');
        args.push(randomToken(24));
      }
      if (a.status === 'active' && trig?.type === 'trigger.schedule') {
        sets.push('next_run_at = ?');
        args.push(this.nextRun(trig.config, workspaceId));
      }
    }
    if (!sets.length) return this.get(workspaceId, id);
    sets.push('updated_at = ?');
    args.push(nowIso(), id, workspaceId);
    this.db.run(`UPDATE automations SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`, ...args);
    this.audit.log({ workspaceId, actor, action: 'automation.updated', target: { type: 'automation', id } });
    return this.get(workspaceId, id);
  }

  setStatus(workspaceId: string, id: string, status: 'active' | 'paused' | 'draft', actor: Actor, baseUrl?: string) {
    const a = this.row(workspaceId, id);
    const graph = parseJson<Graph>(a.graph_json, { nodes: [], edges: [] });
    if (status === 'active') {
      const issues = this.validate(workspaceId, graph);
      if (issues.length) throw new AppError(422, 'invalid_workflow', 'Fix the highlighted steps before turning this on.', { issues });
      const trig = this.triggerOf(graph)!;
      if (trig.type === 'trigger.manual') throw badRequest('A manual workflow has nothing to switch on: just press Run. Choose a Webhook, Schedule or App event trigger to run it automatically.');
      let token = a.webhook_token;
      let next: string | null = null;
      if (trig.type === 'trigger.webhook' && !token) token = randomToken(24);
      if (trig.type === 'trigger.schedule') {
        next = this.nextRun(trig.config, workspaceId);
        if (!next) throw badRequest('That schedule never fires. Check the time settings.');
      }
      this.db.run('UPDATE automations SET status = ?, webhook_token = ?, next_run_at = ?, updated_at = ? WHERE id = ?', 'active', token, next, nowIso(), id);
    } else {
      this.db.run('UPDATE automations SET status = ?, next_run_at = NULL, updated_at = ? WHERE id = ?', status, nowIso(), id);
    }
    this.audit.log({ workspaceId, actor, action: `automation.${status === 'active' ? 'activated' : status === 'paused' ? 'paused' : 'reset'}`, target: { type: 'automation', id } });
    return this.get(workspaceId, id, baseUrl);
  }

  remove(workspaceId: string, id: string, actor: Actor): void {
    const a = this.row(workspaceId, id);
    const live = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM automation_runs WHERE automation_id = ? AND status IN ('queued','running','waiting')`, id)?.n ?? 0;
    if (live) {
      // stop in-flight runs first so waiting approvals don't linger
      for (const r of this.db.all<{ id: string }>(`SELECT id FROM automation_runs WHERE automation_id = ? AND status IN ('queued','running','waiting')`, id)) {
        try {
          this.engine.cancelRun(workspaceId, r.id, actor);
        } catch {
          /* already finished */
        }
      }
    }
    this.db.run('DELETE FROM automations WHERE id = ? AND workspace_id = ?', a.id, workspaceId);
    this.audit.log({ workspaceId, actor, action: 'automation.deleted', target: { type: 'automation', id }, detail: { name: a.name } });
  }

  rotateWebhook(workspaceId: string, id: string, actor: Actor, baseUrl?: string) {
    const a = this.row(workspaceId, id);
    if (a.trigger_type !== 'trigger.webhook') throw badRequest('This workflow does not use a webhook trigger.');
    this.db.run('UPDATE automations SET webhook_token = ?, updated_at = ? WHERE id = ?', randomToken(24), nowIso(), id);
    this.audit.log({ workspaceId, actor, action: 'automation.webhook_rotated', target: { type: 'automation', id } });
    return this.get(workspaceId, id, baseUrl);
  }

  /** Optional shared secret callers must send as `x-agenthive-secret` (or `Authorization: Bearer`). Returns the secret once. */
  setWebhookSecret(workspaceId: string, id: string, enabled: boolean, actor: Actor): { secret: string | null } {
    this.row(workspaceId, id);
    const secret = enabled ? randomToken(24) : null;
    this.db.run('UPDATE automations SET webhook_secret_enc = ?, updated_at = ? WHERE id = ?', secret ? this.box.encrypt(secret, `wh:${id}`) : null, nowIso(), id);
    this.audit.log({ workspaceId, actor, action: enabled ? 'automation.webhook_secret_set' : 'automation.webhook_secret_removed', target: { type: 'automation', id } });
    return { secret };
  }

  /* ----------------------------------- running ----------------------------------- */

  /** Manual or test run. `mode: 'test'` never changes anything outside AgentHive. */
  runNow(workspaceId: string, id: string, opts: { mode: 'live' | 'test'; payload?: unknown; graph?: unknown }, actor: Actor): { runId: string } {
    const a = this.row(workspaceId, id);
    let graph = parseJson<Graph>(a.graph_json, { nodes: [], edges: [] });
    if (opts.graph) {
      if (opts.mode !== 'test') throw badRequest('Only test runs can use an unsaved workflow.');
      graph = this.cleanGraph(opts.graph);
    }
    const issues = this.validate(workspaceId, graph);
    if (issues.length) throw new AppError(422, 'invalid_workflow', 'Fix the highlighted steps before running.', { issues });
    const trig = this.triggerOf(graph)!;
    let payload = opts.payload;
    if (payload === undefined || payload === null || payload === '') {
      const sample = trig.config?.sample;
      payload = typeof sample === 'string' && sample.trim() ? parseJson(sample, {}) : this.sampleFor(trig, workspaceId);
    }
    const runId = this.engine.startRun({ id: a.id, workspace_id: workspaceId, graph_json: toJson(graph) }, { type: trig.type, payload }, { mode: opts.mode })!;
    this.audit.log({ workspaceId, actor, action: opts.mode === 'test' ? 'automation.test_run' : 'automation.manual_run', target: { type: 'automation', id }, detail: { runId } });
    return { runId };
  }

  /** Example payload so test runs of event-driven workflows have realistic data. */
  private sampleFor(trig: GraphNode, workspaceId: string): Record<string, unknown> {
    const c = trig.config ?? {};
    if (trig.type === 'trigger.app_event') {
      const conn = c.connectionId ? this.deps.connections.rowById(String(c.connectionId)) : undefined;
      if (conn && conn.workspace_id === workspaceId) {
        if (c.event === 'new_email') return { from: 'Asha Rao <asha@example.com>', subject: 'Order delayed?', snippet: 'Hi, my order was supposed to arrive yesterday…', messageId: 'sample', threadId: 'sample' };
        if (c.event === 'comment') return { text: 'Love this! What is the price?', sender: { id: '1', handle: '@sample_user', name: 'sample_user' }, commentId: 'sample', mediaId: 'sample', channel: conn.provider };
        // The newest real conversation makes the best test data.
        const conv = this.db.get<{ id: string; last_preview: string; name: string | null; handle: string | null; external_id: string }>(
          `SELECT c.id, c.last_preview, ct.name, ct.handle, ct.external_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
           WHERE c.workspace_id = ? AND c.connection_id = ? ORDER BY c.last_message_at DESC LIMIT 1`,
          workspaceId,
          conn.id,
        );
        return {
          text: conv?.last_preview || 'Hi! Do you ship to Bangalore, and how long does it take?',
          sender: { id: conv?.external_id ?? 'sample', name: conv?.name ?? 'Asha', handle: conv?.handle ?? '' },
          conversationId: conv?.id ?? '',
          channel: conn.provider,
          history: conv ? this.deps.inbox.recentTranscript(conv.id, 12) : '',
        };
      }
    }
    if (trig.type === 'trigger.call_ended') {
      return {
        callId: 'sample',
        direction: 'inbound',
        status: 'completed',
        phone: '+919811122233',
        from: '+919811122233',
        to: '+14155550123',
        durationSec: 94,
        summary: 'Ravi asked when his order will arrive. Told him Friday; he asked for a call back about a change of address.',
        transcript: 'Caller: Hi, when will my order arrive?\nAgent: It should reach you on Friday.',
        messages: [{ callerName: 'Ravi', callbackNumber: '+919811122233', message: 'Please call about a change of address.', urgency: 'normal' }],
        person: { id: 'sample', name: 'Ravi' },
        agentName: 'Maya',
      };
    }
    if (trig.type === 'trigger.webhook') return { method: 'POST', query: {}, headers: {}, body: { example: true } };
    return {};
  }

  async fireWebhook(token: string, req: WebhookRequest): Promise<{ runId: string | null; duplicate: boolean; responseMode: string; result?: { status: string; output: unknown; error: string | null } }> {
    const a = this.db.get<AutomationRow>('SELECT * FROM automations WHERE webhook_token = ?', token);
    if (!a || a.trigger_type !== 'trigger.webhook') throw notFound('Webhook');
    if (a.status !== 'active') throw conflict('This automation is switched off.');
    if (a.webhook_secret_enc) {
      const expected = this.box.decrypt(a.webhook_secret_enc, `wh:${a.id}`);
      const given = req.headers['x-agenthive-secret'] || (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '');
      if (!given || !safeEqual(given, expected)) throw new AppError(401, 'unauthorized', 'This webhook needs the correct secret.');
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (!SENSITIVE_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = String(v).slice(0, 500);
    const trigger = { method: req.method, query: req.query, headers, body: req.body };
    const idem = req.headers['idempotency-key'];
    const runId = this.engine.startRun(a, { type: 'trigger.webhook', payload: trigger }, { dedupeKey: idem ? `wh:${String(idem).slice(0, 120)}` : undefined });
    const mode = String(parseJson<Record<string, any>>(a.trigger_config_json, {}).responseMode || 'immediate');
    if (!runId) return { runId: null, duplicate: true, responseMode: 'immediate' };
    if (mode === 'wait') {
      const done = await this.engine.waitForRun(runId, 25_000);
      const state = parseJson<{ lastOutput?: unknown }>(done?.state_json ?? '{}', {});
      return { runId, duplicate: false, responseMode: mode, result: { status: done?.status ?? 'running', output: state.lastOutput ?? null, error: done?.error ?? null } };
    }
    return { runId, duplicate: false, responseMode: mode };
  }

  /**
   * Route an event from a connected app to every active automation listening for it, and say what happened.
   * A workflow points at one connection by id. If that connection was removed and added again (new id), the workflow would
   * otherwise listen to nothing for ever, so a workflow whose connection no longer exists follows the workspace's only
   * connection of the SAME app. It never follows a connection of another app: an Instagram workflow must not start to
   * answer WhatsApp customers. When the removed connection's app is not known (it was removed before that was recorded),
   * the workflow follows only if this is the one connection the workspace has at all, so no other app can be mistaken for it.
   */
  routeAppEvent(args: { workspaceId: string; connectionId: string; provider: string; event: string; payload: Record<string, unknown>; dedupeKey: string }): RouteReport {
    const all = this.db.all<AutomationRow>(`SELECT * FROM automations WHERE workspace_id = ? AND trigger_type = 'trigger.app_event'`, args.workspaceId);
    const conns = this.db.all<{ id: string; provider: string }>('SELECT id, provider FROM connections WHERE workspace_id = ?', args.workspaceId);
    const exists = new Set(conns.map((c) => c.id));
    const sameApp = conns.filter((c) => c.provider === args.provider);
    const onlyOneOfThisApp = sameApp.length === 1 && sameApp[0]!.id === args.connectionId;
    const text = String(args.payload.text ?? args.payload.subject ?? '');
    const report: RouteReport = { started: 0, startedNames: [], listening: 0, switchedOff: [], skippedByKeyword: [], duplicates: 0 };
    for (const a of all) {
      const cfg = parseJson<Record<string, any>>(a.trigger_config_json, {});
      if (cfg.event !== args.event) continue;
      const removed = !exists.has(String(cfg.connectionId ?? ''));
      const followsRemoved = removed && onlyOneOfThisApp && (cfg.connectionProvider ? cfg.connectionProvider === args.provider : conns.length === 1);
      const mine = cfg.connectionId === args.connectionId || followsRemoved;
      if (!mine) continue;
      if (a.status !== 'active') {
        report.switchedOff.push(a.name);
        continue;
      }
      report.listening++;
      const keywords = String(cfg.contains ?? '')
        .split(',')
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean);
      if (keywords.length && !keywords.some((k) => text.toLowerCase().includes(k))) {
        report.skippedByKeyword.push(a.name);
        continue;
      }
      const id = this.engine.startRun(a, { type: 'trigger.app_event', payload: { ...args.payload, event: args.event, provider: args.provider, connectionId: args.connectionId } }, { dedupeKey: args.dedupeKey });
      if (id) {
        report.started++;
        report.startedNames.push(a.name);
      } else report.duplicates++;
    }
    return report;
  }

  /** Same as routeAppEvent, for callers that only need the number of runs started. */
  async fireAppEvent(args: { workspaceId: string; connectionId: string; provider: string; event: string; payload: Record<string, unknown>; dedupeKey: string }): Promise<number> {
    return this.routeAppEvent(args).started;
  }

  /** A call is over: start every active workflow that listens for that. Returns how many runs started. */
  fireCallEnded(call: FinishedCall): number {
    const candidates = this.db.all<AutomationRow>(`SELECT * FROM automations WHERE workspace_id = ? AND status = 'active' AND trigger_type = 'trigger.call_ended'`, call.workspaceId);
    if (!candidates.length) return 0;
    const payload = callPayload(this.db, call);
    let started = 0;
    for (const a of candidates) {
      const which = String(parseJson<Record<string, any>>(a.trigger_config_json, {}).which ?? 'any');
      if (which === 'inbound' && call.direction !== 'inbound') continue;
      if (which === 'outbound' && call.direction !== 'outbound') continue;
      if (which === 'missed' && call.status !== 'missed') continue;
      const id = this.engine.startRun(a, { type: 'trigger.call_ended', payload }, { dedupeKey: `call:${call.id}` });
      if (id) started++;
    }
    return started;
  }

  /** Start every schedule that is due. Each firing is claimed atomically so it happens once, even with overlapping ticks. */
  fireDueSchedules(now = new Date()): number {
    const due = this.db.all<AutomationRow>(`SELECT * FROM automations WHERE status = 'active' AND trigger_type = 'trigger.schedule' AND next_run_at IS NOT NULL AND next_run_at <= ?`, now.toISOString());
    let n = 0;
    for (const a of due) {
      const cfg = parseJson<Record<string, any>>(a.trigger_config_json, {});
      const next = this.nextRun(cfg, a.workspace_id, now);
      const claimed = this.db.run('UPDATE automations SET next_run_at = ? WHERE id = ? AND next_run_at = ?', next, a.id, a.next_run_at);
      if (!claimed.changes) continue; // someone else got it
      const ws = this.db.get<{ paused: number; name: string }>('SELECT paused, name FROM workspaces WHERE id = ?', a.workspace_id);
      if (!ws || ws.paused) continue;
      this.engine.startRun(a, { type: 'trigger.schedule', payload: { scheduledFor: a.next_run_at, firedAt: now.toISOString() } }, { dedupeKey: `sched:${a.next_run_at}` });
      n++;
    }
    return n;
  }

  /* ----------------------------------- history ----------------------------------- */

  listRuns(workspaceId: string, opts: { automationId?: string; status?: string; limit?: number; before?: string } = {}) {
    const where = ['r.workspace_id = ?'];
    const args: (string | number)[] = [workspaceId];
    if (opts.automationId) {
      where.push('r.automation_id = ?');
      args.push(opts.automationId);
    }
    if (opts.status) {
      where.push('r.status = ?');
      args.push(opts.status);
    }
    if (opts.before) {
      where.push('r.created_at < ?');
      args.push(opts.before);
    }
    args.push(Math.min(Math.max(opts.limit ?? 30, 1), 100));
    return this.db
      .all<any>(
        `SELECT r.id, r.automation_id, a.name AS automation_name, r.status, r.mode, r.trigger_type, r.error, r.cost_usd, r.created_at, r.started_at, r.finished_at
         FROM automation_runs r LEFT JOIN automations a ON a.id = r.automation_id WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT ?`,
        ...args,
      )
      .map(camel);
  }

  getRun(workspaceId: string, runId: string) {
    const r = this.db.get<RunRow>('SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?', runId, workspaceId);
    if (!r) throw notFound('Run');
    const steps = this.db
      .all<any>('SELECT * FROM run_steps WHERE run_id = ? ORDER BY started_at, rowid', runId)
      .map((s) => ({ ...camel(s), input: parseJson(s.input_json, null), output: parseJson(s.output_json, null), input_json: undefined, output_json: undefined, inputJson: undefined, outputJson: undefined }));
    const automation = this.db.get<{ name: string }>('SELECT name FROM automations WHERE id = ?', r.automation_id);
    const state = parseJson<{ lastOutput?: unknown }>(r.state_json, {});
    const approvals = this.db.all<any>(`SELECT id, title, status FROM approvals WHERE run_id = ? ORDER BY created_at`, runId).map(camel);
    return {
      id: r.id,
      automationId: r.automation_id,
      automationName: automation?.name ?? 'Deleted automation',
      status: r.status,
      mode: r.mode,
      triggerType: r.trigger_type,
      trigger: parseJson(r.trigger_json, {}),
      error: r.error,
      costUsd: r.cost_usd,
      createdAt: r.created_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      graph: parseJson<Graph>(r.graph_json, { nodes: [], edges: [] }),
      lastOutput: state.lastOutput ?? null,
      steps,
      approvals,
    };
  }

  cancelRun(workspaceId: string, runId: string, actor: Actor): void {
    this.engine.cancelRun(workspaceId, runId, actor);
  }

  stats(workspaceId: string) {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const s = this.db.get<{ total: number; ok: number; failed: number; active: number }>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
              (SELECT COUNT(*) FROM automations WHERE workspace_id = ? AND status = 'active') AS active
       FROM automation_runs WHERE workspace_id = ? AND mode = 'live' AND created_at > ?`,
      workspaceId,
      workspaceId,
      since,
    );
    return { runs7d: s?.total ?? 0, succeeded7d: s?.ok ?? 0, failed7d: s?.failed ?? 0, active: s?.active ?? 0 };
  }

  /** Mark automations that depend on a removed connection/agent as paused so they don't fail silently. */
  pauseDependents(workspaceId: string, kind: 'connection' | 'agent', entityId: string): number {
    const rows = this.db.all<AutomationRow>(`SELECT * FROM automations WHERE workspace_id = ? AND status = 'active'`, workspaceId);
    let n = 0;
    for (const a of rows) {
      if (a.graph_json.includes(`"${entityId}"`)) {
        this.db.run(`UPDATE automations SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE id = ?`, nowIso(), a.id);
        this.deps.notifications.create({
          workspaceId,
          kind: 'automation_paused',
          title: `“${a.name}” was paused`,
          body: `It used a ${kind} that was removed. Reconnect it and turn the automation back on.`,
          link: `/automations/${a.id}`,
        });
        n++;
      }
    }
    return n;
  }
}

export { camelAll };

/** What a workflow can use from the call that just ended, as {{ trigger.* }}. */
function callPayload(db: Db, call: FinishedCall) {
  const person = call.personId ? db.get<{ id: string; name: string | null }>('SELECT id, name FROM people WHERE id = ?', call.personId) : undefined;
  const agent = call.agentId ? db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', call.agentId) : undefined;
  return {
    callId: call.id,
    direction: call.direction,
    status: call.status,
    phone: (call.direction === 'inbound' ? call.from : call.to) ?? '',
    from: call.from ?? '',
    to: call.to ?? '',
    durationSec: call.durationSec,
    endReason: call.endReason ?? '',
    summary: call.summary ?? '',
    transcript: call.transcript.map((t) => `${t.role === 'agent' ? (agent?.name ?? 'Agent') : 'Caller'}: ${t.text}`).join('\n').slice(0, 8000),
    messages: call.notes.filter((n) => n?.kind === 'message').map((n) => ({ callerName: n.callerName, callbackNumber: n.callbackNumber, message: n.message, urgency: n.urgency })),
    person: person ? { id: person.id, name: person.name ?? '' } : null,
    agentId: call.agentId,
    agentName: agent?.name ?? '',
  };
}
