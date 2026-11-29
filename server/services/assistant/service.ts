import { type Db, nowIso, parseJson, toJson } from '../../db/index.ts';
import { newId } from '../../lib/crypto.ts';
import { AppError, badRequest, notFound, tooMany } from '../../lib/errors.ts';
import type { Logger } from '../../lib/logger.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { AGENT_TEMPLATES } from '../agent-templates.ts';
import type { AgentService } from '../agents.ts';
import type { Actor } from '../audit.ts';
import type { Engine } from '../automations/engine.ts';
import { NODE_BY_TYPE, type Graph, type GraphNode } from '../automations/nodes.ts';
import type { AutomationService } from '../automations/service.ts';
import type { ConnectionService } from '../connections.ts';
import { LlmError, type LlmMessage, type ToolDecl } from '../llm/types.ts';
import type { LlmGateway } from '../llm/index.ts';
import { BudgetError } from '../usage.ts';
import { autoLayout } from './layout.ts';
import { ASSISTANT_RULES, FIXED_REFERENCE } from './prompt.ts';

export interface AssistantDeps {
  db: Db;
  log: Logger;
  llm: LlmGateway;
  automations: AutomationService;
  engine: Engine;
  connections: ConnectionService;
  agents: AgentService;
}

export interface Step {
  id: string;
  label: string;
  status: 'running' | 'done' | 'failed';
  detail?: string;
}
export type Artifact = { type: 'workflow'; automationId: string; name: string } | { type: 'employee'; agentId: string; name: string; title: string };

interface AgentView {
  id: string;
  name: string;
  title: string;
  status: string;
  autonomy: string;
  isManager: boolean;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  text: string;
  status: 'working' | 'done' | 'error';
  steps_json: string | null;
  artifacts_json: string | null;
  created_at: string;
}
interface ConversationRow {
  id: string;
  workspace_id: string;
  user_id: string;
  title: string;
  context_automation_id: string | null;
  ai_provider: string | null;
  ai_model: string | null;
  created_at: string;
  updated_at: string;
}

const MAX_STEPS = 10;
const RUN_DEADLINE_MS = 150_000;
const STUCK_AFTER_MS = 5 * 60_000;
const MAX_TEXT = 4000;
const HISTORY_MESSAGES = 24;

const clip = (v: unknown, n = 1500) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
/** Keep a tool result small enough for the model, without breaking its structure. */
const fit = (v: unknown): unknown => {
  const s = JSON.stringify(v ?? null);
  return s.length <= 12_000 ? v : { truncated: true, preview: s.slice(0, 12_000) };
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

/** What the person can ask the Assistant to do. Ordered so the ideas that fit their connected apps come first. */
const IDEAS: { id: string; title: string; prompt: string; fits: (have: { channels: string[]; providers: Set<string> }) => boolean; icon: string }[] = [
  {
    id: 'answer-messages',
    icon: 'MessagesSquare',
    title: 'Answer customer messages',
    prompt: 'Answer new customer messages automatically using my knowledge base, and hand anyone who is upset or asking for a refund to my team.',
    fits: (h) => h.channels.length > 0,
  },
  {
    id: 'instagram-comments',
    icon: 'MessageCircle',
    title: 'Reply to Instagram comments',
    prompt: 'Reply to new comments on my Instagram posts with a short friendly answer, and ask me to approve each one before it is posted.',
    fits: (h) => h.providers.has('instagram'),
  },
  {
    id: 'triage-email',
    icon: 'Mail',
    title: 'Triage new emails',
    prompt: 'When a new email arrives, summarise it, tell me how urgent it is, and notify me.',
    fits: (h) => h.providers.has('gmail'),
  },
  {
    id: 'leads-to-sheet',
    icon: 'Table',
    title: 'Save leads to a sheet',
    prompt: 'Whenever a customer asks about prices or availability, add their name and message as a new row in my Google Sheet.',
    fits: (h) => h.channels.length > 0 && h.providers.has('google_sheets'),
  },
  {
    id: 'daily-briefing',
    icon: 'Sunrise',
    title: 'Daily briefing',
    prompt: 'Every morning at 9am, have a team member write me a short briefing of what needs my attention today and notify me.',
    fits: () => true,
  },
  {
    id: 'form-webhook',
    icon: 'Webhook',
    title: 'Handle website form submissions',
    prompt: 'Give me a web address for my website contact form. When it is called, have a team member read the submission, write a polite reply, and notify me.',
    fits: () => true,
  },
  {
    id: 'weekly-report',
    icon: 'ChartNoAxesColumn',
    title: 'Weekly summary',
    prompt: 'Every Monday at 10am, summarise what the team handled last week (messages answered, handovers to me) and notify me.',
    fits: () => true,
  },
  {
    id: 'what-can-you-do',
    icon: 'Sparkles',
    title: 'What can I automate?',
    prompt: 'Look at my connected apps and team, and suggest three automations that would save me the most time.',
    fits: () => true,
  },
];

export class AssistantService {
  private readonly limiter = new RateLimiter(10 * 60_000, 40);

  constructor(private readonly d: AssistantDeps) {}

  /* --------------------------------- reads --------------------------------- */

  suggestions(workspaceId: string) {
    const conns = this.d.connections.list(workspaceId).filter((c) => c.status === 'connected');
    const catalog = new Map(this.d.connections.catalog().map((c) => [c.key, c]));
    const channels = conns.filter((c) => catalog.get(c.provider)?.channel).map((c) => c.provider);
    const providers = new Set(conns.map((c) => c.provider));
    const fits = IDEAS.filter((i) => i.fits({ channels, providers }));
    return { suggestions: fits.slice(0, 6).map(({ id, title, prompt, icon }) => ({ id, title, prompt, icon })) };
  }

  listConversations(workspaceId: string, userId: string) {
    return this.d.db
      .all<ConversationRow>('SELECT * FROM assistant_conversations WHERE workspace_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 100', workspaceId, userId)
      .map((c) => ({ id: c.id, title: c.title, contextAutomationId: c.context_automation_id, aiProvider: c.ai_provider ?? null, aiModel: c.ai_model ?? null, createdAt: c.created_at, updatedAt: c.updated_at }));
  }

  private conversation(workspaceId: string, userId: string, id: string): ConversationRow {
    const c = this.d.db.get<ConversationRow>('SELECT * FROM assistant_conversations WHERE id = ? AND workspace_id = ? AND user_id = ?', id, workspaceId, userId);
    if (!c) throw notFound('Conversation');
    return c;
  }

  private view(m: MessageRow) {
    return {
      id: m.id,
      role: m.role,
      text: m.text,
      status: m.status,
      steps: parseJson<Step[]>(m.steps_json, []),
      artifacts: parseJson<Artifact[]>(m.artifacts_json, []),
      createdAt: m.created_at,
    };
  }

  getConversation(workspaceId: string, userId: string, id: string) {
    const c = this.conversation(workspaceId, userId, id);
    this.failStuck(c.id);
    const messages = this.d.db.all<MessageRow>('SELECT * FROM assistant_messages WHERE conversation_id = ? ORDER BY created_at, rowid', c.id).map((m) => this.view(m));
    return { conversation: { id: c.id, title: c.title, contextAutomationId: c.context_automation_id, aiProvider: c.ai_provider ?? null, aiModel: c.ai_model ?? null, createdAt: c.created_at, updatedAt: c.updated_at }, messages };
  }

  /** A reply that has been "working" for minutes means the server restarted mid-answer. Say so instead of spinning forever. */
  private failStuck(conversationId: string) {
    this.d.db.run(
      `UPDATE assistant_messages SET status = 'error', text = 'This answer was interrupted (the server restarted). Please ask again.' WHERE conversation_id = ? AND status = 'working' AND created_at < ?`,
      conversationId,
      new Date(Date.now() - STUCK_AFTER_MS).toISOString(),
    );
  }

  /** Called once at start-up. */
  recoverInterrupted() {
    this.d.db.run(`UPDATE assistant_messages SET status = 'error', text = 'This answer was interrupted (the server restarted). Please ask again.' WHERE status = 'working'`);
  }

  /* --------------------------------- writes --------------------------------- */

  createConversation(workspaceId: string, userId: string, opts: { automationId?: string; title?: string; aiProvider?: string | null; aiModel?: string | null } = {}) {
    if (opts.automationId) this.d.automations.row(workspaceId, opts.automationId); // must exist in this workspace
    const id = newId('asc');
    const now = nowIso();
    const aiProvider = opts.aiProvider?.trim() || null;
    const aiModel = aiProvider ? opts.aiModel?.trim() || null : opts.aiModel?.trim() || null;
    this.d.db.run(
      'INSERT INTO assistant_conversations (id, workspace_id, user_id, title, context_automation_id, ai_provider, ai_model, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id,
      workspaceId,
      userId,
      (opts.title || 'New conversation').slice(0, 80),
      opts.automationId ?? null,
      aiProvider,
      aiModel,
      now,
      now,
    );
    return this.getConversation(workspaceId, userId, id).conversation;
  }

  setAiModel(workspaceId: string, userId: string, id: string, patch: { aiProvider?: string | null; aiModel?: string | null }) {
    const c = this.conversation(workspaceId, userId, id);
    const nextProvider = patch.aiProvider === undefined ? c.ai_provider : (patch.aiProvider?.trim() || null);
    const nextModel = patch.aiModel !== undefined
      ? (patch.aiModel?.trim() || null)
      : (patch.aiProvider !== undefined && patch.aiProvider !== c.ai_provider ? null : c.ai_model);
    this.d.db.run('UPDATE assistant_conversations SET ai_provider = ?, ai_model = ?, updated_at = ? WHERE id = ?', nextProvider, nextModel, nowIso(), c.id);
    return this.getConversation(workspaceId, userId, c.id).conversation;
  }

  deleteConversation(workspaceId: string, userId: string, id: string) {
    this.conversation(workspaceId, userId, id);
    this.d.db.run('DELETE FROM assistant_conversations WHERE id = ?', id);
  }

  /**
   * Records the question and starts answering in the background. The page polls the conversation to show progress,
   * so a slow answer never ties up a request.
   */
  send(workspaceId: string, user: { id: string; name?: string }, conversationId: string, rawText: string, actor: Actor, modelOpts?: { aiProvider?: string | null; aiModel?: string | null }) {
    const text = String(rawText ?? '').trim();
    if (!text) throw badRequest('Write what you want to automate.');
    if (text.length > MAX_TEXT) throw badRequest(`Please keep it under ${MAX_TEXT} characters.`);
    let conv = this.conversation(workspaceId, user.id, conversationId);
    if (modelOpts && (modelOpts.aiProvider !== undefined || modelOpts.aiModel !== undefined)) {
      this.setAiModel(workspaceId, user.id, conversationId, modelOpts);
      conv = this.conversation(workspaceId, user.id, conversationId);
    }
    if (!this.d.llm.isConfigured(workspaceId)) throw new AppError(503, 'ai_not_configured', 'The Assistant needs an AI key. Add your Gemini API key in Settings → AI, then ask again.');
    this.failStuck(conv.id);
    if (this.d.db.get(`SELECT 1 AS x FROM assistant_messages WHERE conversation_id = ? AND status = 'working'`, conv.id)) throw new AppError(409, 'conflict', 'The Assistant is still answering. Wait for it to finish.');
    if (!this.limiter.take(user.id)) throw tooMany('You are sending messages very quickly. Wait a moment and try again.');

    const now = nowIso();
    const userMsg = newId('asm');
    const replyMsg = newId('asm');
    this.d.db.run('INSERT INTO assistant_messages (id, conversation_id, workspace_id, role, text, status, created_at) VALUES (?,?,?,?,?,?,?)', userMsg, conv.id, workspaceId, 'user', text, 'done', now);
    // a later timestamp keeps the order stable even inside the same millisecond
    this.d.db.run('INSERT INTO assistant_messages (id, conversation_id, workspace_id, role, text, status, steps_json, created_at) VALUES (?,?,?,?,?,?,?,?)', replyMsg, conv.id, workspaceId, 'assistant', '', 'working', toJson([]), new Date(Date.parse(now) + 1).toISOString());
    const isFirst = (this.d.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM assistant_messages WHERE conversation_id = ?', conv.id)?.c ?? 0) <= 2;
    this.d.db.run('UPDATE assistant_conversations SET updated_at = ?, title = CASE WHEN ? THEN ? ELSE title END WHERE id = ?', nowIso(), isFirst ? 1 : 0, text.replace(/\s+/g, ' ').slice(0, 60), conv.id);

    void this.answer(workspaceId, conv, replyMsg, actor).catch((e) => this.d.log.error('assistant crashed', { error: (e as Error)?.stack ?? String(e) }));
    return this.getConversation(workspaceId, user.id, conv.id);
  }

  /* --------------------------------- the answer --------------------------------- */

  private setReply(id: string, patch: { text?: string; status?: 'working' | 'done' | 'error'; steps?: Step[]; artifacts?: Artifact[] }) {
    const sets: string[] = [];
    const args: (string | null)[] = [];
    if (patch.text !== undefined) (sets.push('text = ?'), args.push(patch.text));
    if (patch.status) (sets.push('status = ?'), args.push(patch.status));
    if (patch.steps) (sets.push('steps_json = ?'), args.push(toJson(patch.steps)));
    if (patch.artifacts) (sets.push('artifacts_json = ?'), args.push(toJson(patch.artifacts)));
    if (!sets.length) return;
    this.d.db.run(`UPDATE assistant_messages SET ${sets.join(', ')} WHERE id = ?`, ...args, id);
  }

  private async answer(workspaceId: string, conv: ConversationRow, replyId: string, actor: Actor): Promise<void> {
    const steps: Step[] = [];
    const artifacts: Artifact[] = [];
    const flush = () => this.setReply(replyId, { steps });
    const begin = (label: string): Step => {
      const s: Step = { id: `s${steps.length + 1}`, label, status: 'running' };
      steps.push(s);
      flush();
      return s;
    };
    const finish = (s: Step, status: 'done' | 'failed', detail?: string, label?: string) => {
      s.status = status;
      if (detail) s.detail = detail;
      if (label) s.label = label;
      flush();
    };
    const addArtifact = (a: Artifact) => {
      const i = artifacts.findIndex((x) => x.type === a.type && (x.type === 'workflow' ? x.automationId === (a as any).automationId : (x as any).agentId === (a as any).agentId));
      if (i >= 0) artifacts[i] = a;
      else artifacts.push(a);
      this.setReply(replyId, { artifacts });
    };

    try {
      const reading = begin('Reading your apps, team and automations');
      const system = this.systemPrompt(workspaceId, conv);
      finish(reading, 'done');

      const history = this.d.db.all<MessageRow>(`SELECT * FROM assistant_messages WHERE conversation_id = ? AND id != ? AND status != 'working' ORDER BY created_at DESC, rowid DESC LIMIT ?`, conv.id, replyId, HISTORY_MESSAGES).reverse();
      const messages: LlmMessage[] = history.map((m) => {
        const arts = parseJson<Artifact[]>(m.artifacts_json, []);
        const note = arts.length ? `\n[Created: ${arts.map((a) => (a.type === 'workflow' ? `workflow “${a.name}” (id ${a.automationId})` : `employee ${a.name} (id ${a.agentId})`)).join('; ')}]` : '';
        return { role: m.role, text: `${m.text}${note}` };
      });

      const tools = this.tools(workspaceId, actor, { begin, finish, addArtifact });
      const decls: ToolDecl[] = tools.map((t) => t.decl);
      const impl = new Map(tools.map((t) => [t.decl.name, t.run]));
      const meta = { workspaceId, purpose: 'assistant', preferredProvider: conv.ai_provider ?? undefined, preferredModel: conv.ai_model ?? undefined };
      // The workspace's own choice (Settings → AI). It used to be fixed to the biggest model, which free keys often cannot use at all.
      const tier = this.d.llm.defaultTier(workspaceId);
      const deadline = Date.now() + RUN_DEADLINE_MS;
      let finalText = '';

      for (let i = 0; i < MAX_STEPS; i++) {
        if (Date.now() > deadline) throw new AppError(504, 'timeout', 'That took too long. Try a smaller request.');
        const res = await this.generate(meta, { system, messages, tools: decls, tier }, deadline);
        messages.push({ role: 'assistant', text: res.text || undefined, toolCalls: res.toolCalls.length ? res.toolCalls : undefined, raw: res.raw });
        if (!res.toolCalls.length) {
          finalText = res.text;
          break;
        }
        const results: NonNullable<LlmMessage['toolResults']> = [];
        for (const call of res.toolCalls) {
          const run = impl.get(call.name);
          if (!run) {
            results.push({ id: call.id, name: call.name, result: { error: `There is no tool called “${call.name}”.` } });
            continue;
          }
          try {
            results.push({ id: call.id, name: call.name, result: await run(call.args ?? {}) });
          } catch (e) {
            if (e instanceof BudgetError || (e instanceof LlmError && !e.retryable)) throw e;
            results.push({ id: call.id, name: call.name, result: { error: e instanceof Error ? e.message : String(e) } });
          }
        }
        messages.push({ role: 'tool', toolResults: results.map((r) => ({ ...r, result: fit(r.result) })) });
      }

      if (!finalText) {
        // Out of steps: ask for a plain summary instead of leaving the person with nothing.
        messages.push({ role: 'user', text: 'You are out of steps. Without using any tools, tell the person plainly what you did and what is still open.' });
        const wrap = await this.generate(meta, { system, messages, tier }, deadline + 30_000);
        finalText = wrap.text;
      }
      this.setReply(replyId, { text: finalText.trim() || 'Done.', status: 'done', steps, artifacts });
    } catch (e) {
      const text = this.explain(e);
      const running = steps.find((s) => s.status === 'running');
      if (running) running.status = 'failed';
      this.setReply(replyId, { text, status: 'error', steps, artifacts });
    }
  }

  /** Asks the model, and tries again (spaced out) when it is only busy. Stops at the deadline so an answer never hangs. */
  private async generate(meta: Parameters<LlmGateway['generate']>[0], req: Parameters<LlmGateway['generate']>[1], deadline: number) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.d.llm.generate(meta, req);
      } catch (e) {
        const wait = Math.min(8_000, this.retryBaseMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 200);
        if (!(e instanceof LlmError && e.retryable) || attempt >= 3 || Date.now() + wait > deadline) throw e;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** First pause between tries when the model is busy (doubles each time). Tests shorten it. */
  retryBaseMs = 1_500;

  private explain(e: unknown): string {
    if (e instanceof BudgetError) return e.scope === 'paused' ? 'Your AI team is paused, so the Assistant is paused too. Resume it from the top bar and ask again.' : 'Your monthly AI budget is used up. Raise it in Settings → AI budget, then ask again.';
    if (e instanceof LlmError) {
      if (e.kind === 'auth') return `${e.message} Check your AI keys in Settings → AI.`;
      if (e.kind === 'rate_limit') return `${e.message} Switch provider/model above or check Settings → AI → Test all keys.`;
      if (e.kind === 'blocked') return 'The AI declined to answer that. Try rewording it.';
      return e.message || 'The AI service did not answer. Please try again in a moment.';
    }
    if (e instanceof AppError) return e.message;
    this.d.log.error('assistant failed', { error: (e as Error)?.stack ?? String(e) });
    return 'Something went wrong while building that. Please try again.';
  }

  /* --------------------------------- prompt --------------------------------- */

  private systemPrompt(workspaceId: string, conv: ConversationRow): string {
    return [ASSISTANT_RULES, FIXED_REFERENCE, this.workspaceContext(workspaceId), conv.context_automation_id ? this.automationContext(workspaceId, conv.context_automation_id) : ''].filter(Boolean).join('\n\n');
  }

  private workspaceContext(workspaceId: string): string {
    const { db, connections, agents, automations } = this.d;
    const ws = db.get<{ name: string; business_type: string | null; timezone: string }>('SELECT name, business_type, timezone FROM workspaces WHERE id = ?', workspaceId);
    const catalog = new Map(connections.catalog().map((c) => [c.key, c]));
    const conns = connections.list(workspaceId);
    const lines: string[] = [`WORKSPACE\nBusiness: ${ws?.name ?? ''}${ws?.business_type ? ` (${ws.business_type})` : ''}. Time zone: ${ws?.timezone ?? 'UTC'}. Today: ${new Date().toISOString().slice(0, 10)}.`];

    lines.push('CONNECTED APPS (use these ids)');
    if (!conns.length) lines.push('(none yet)');
    for (const c of conns.slice(0, 30)) {
      const def = catalog.get(c.provider);
      const trig = (def?.triggers ?? []).map((t) => `${t.key} [${t.fields.map((f) => f.name).join(', ')}]`).join('; ');
      const acts = (def?.actions ?? [])
        .map((a) => {
          const props = Object.keys(a.params?.properties ?? {});
          const req = new Set<string>(a.params?.required ?? []);
          return `${a.key}(${props.map((p) => p + (req.has(p) ? '*' : '')).join(', ')}) risk:${a.risk}`;
        })
        .join('; ');
      lines.push(`- ${c.id}: ${def?.name ?? c.provider}${c.accountName ? ` (${c.accountName})` : ''}, ${c.status}${def?.channel ? ', customer messaging channel' : ''}\n    events: ${trig || 'none'}\n    actions: ${acts || 'none'}`);
    }
    const connected = new Set(conns.map((c) => c.provider));
    const missing = [...catalog.values()].filter((c) => !connected.has(c.key)).map((c) => c.name);
    if (missing.length) lines.push(`NOT CONNECTED (can be connected on the Apps page): ${missing.join(', ')}`);

    lines.push('AI EMPLOYEES (use these ids)');
    const team = agents.list(workspaceId) as unknown as AgentView[];
    if (!team.length) lines.push('(none yet)');
    for (const a of team.slice(0, 30)) lines.push(`- ${a.id}: ${a.name}, ${a.title}, ${a.status}, ${a.autonomy === 'auto' ? 'acts freely' : 'asks before acting'}${a.isManager ? ', team manager' : ''}`);

    const docs = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM knowledge_docs WHERE workspace_id = ?', workspaceId)?.c ?? 0;
    lines.push(`KNOWLEDGE BASE: ${docs} document${docs === 1 ? '' : 's'}${docs === 0 ? ' (customer replies will have nothing to rely on; suggest adding the shop’s facts on the Knowledge page)' : ''}.`);

    lines.push('EXISTING AUTOMATIONS');
    const autos = automations.list(workspaceId);
    if (!autos.length) lines.push('(none yet)');
    for (const a of autos.slice(0, 40)) lines.push(`- ${a.id}: “${a.name}”, ${a.status}, ${a.triggerSummary}, ${a.nodeCount} steps${a.failed7d ? `, ${a.failed7d} failed run(s) this week` : ''}`);
    return lines.join('\n');
  }

  private automationContext(workspaceId: string, automationId: string): string {
    try {
      const a = this.d.automations.get(workspaceId, automationId);
      const runs = this.d.automations.listRuns(workspaceId, { automationId, limit: 5 });
      return `THE PERSON IS LOOKING AT THIS AUTOMATION RIGHT NOW (id ${automationId}). "This", "it" and "the workflow" mean this one.\n${clip(this.graphView(a.graph), 6000)}\nStatus: ${a.status}. Problems found: ${a.issues.length ? a.issues.map((i) => i.message).join(' | ') : 'none'}.\nRecent runs: ${runs.length ? runs.map((r: any) => `${r.id} ${r.status}${r.mode === 'test' ? ' (test)' : ''}${r.error ? ` — ${r.error}` : ''}`).join('; ') : 'none'}`;
    } catch {
      return '';
    }
  }

  private graphView(graph: Graph) {
    return {
      steps: graph.nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, config: n.config, ...(n.onError ? { onError: n.onError } : {}), ...(n.retries ? { retries: n.retries } : {}) })),
      links: graph.edges.map((e) => ({ from: e.source, to: e.target, ...(e.sourceHandle ? { handle: e.sourceHandle } : {}) })),
    };
  }

  /* --------------------------------- tools --------------------------------- */

  private tools(
    workspaceId: string,
    actor: Actor,
    ui: { begin: (label: string) => Step; finish: (s: Step, status: 'done' | 'failed', detail?: string, label?: string) => void; addArtifact: (a: Artifact) => void },
  ): { decl: ToolDecl; run: (args: Record<string, any>) => Promise<unknown> }[] {
    const { automations, agents, engine } = this.d;
    const userId = actor.id ?? null;
    const graphSchema = {
      name: { type: 'string', description: 'A short plain-language name for the automation' },
      description: { type: 'string', description: 'One sentence on what it does' },
      steps: {
        type: 'array',
        description: 'Every step including the single trigger',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short unique id using letters, numbers and underscores, e.g. "trigger", "agent", "reply"' },
            type: { type: 'string', description: 'A step type from STEP TYPES' },
            name: { type: 'string', description: 'What the person will see on the step, e.g. "Reply to the customer"' },
            config: { type: 'object', description: 'The step settings (see STEP TYPES)', additionalProperties: true },
            onError: { type: 'string', enum: ['stop', 'continue'] },
            retries: { type: 'integer', minimum: 0, maximum: 3 },
          },
          required: ['id', 'type', 'name', 'config'],
        },
      },
      links: {
        type: 'array',
        description: 'How steps connect',
        items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, handle: { type: 'string', description: 'Branch name, e.g. "true", "false", "approved", "each". Omit for the normal output.' } }, required: ['from', 'to'] },
      },
    };

    /** Turn what the model wrote into a graph, filling in defaults so small omissions do not matter. */
    const toGraph = (a: Record<string, any>): { graph: Graph } | { problems: string[] } => {
      const rawSteps: any[] = Array.isArray(a.steps) ? a.steps : [];
      const rawLinks: any[] = Array.isArray(a.links) ? a.links : [];
      if (!rawSteps.length) return { problems: ['No steps were given.'] };
      const problems: string[] = [];
      const ids = new Set<string>();
      const nodes: GraphNode[] = [];
      for (const s of rawSteps) {
        const id = slug(String(s?.id ?? ''));
        const type = String(s?.type ?? '');
        const def = NODE_BY_TYPE.get(type);
        if (!id) problems.push('A step has no id.');
        else if (ids.has(id)) problems.push(`Two steps use the id “${id}”.`);
        if (!def) {
          problems.push(`Step “${id}” has an unknown type “${type}”. Use a type from STEP TYPES.`);
          continue;
        }
        let config: any = s.config;
        if (typeof config === 'string') {
          try {
            config = JSON.parse(config);
          } catch {
            problems.push(`The settings of step “${id}” are not valid.`);
            config = {};
          }
        }
        ids.add(id);
        nodes.push({
          id,
          type,
          name: String(s.name || def.title).slice(0, 80),
          position: { x: 0, y: 0 },
          config: { ...def.defaultConfig(), ...(config && typeof config === 'object' ? config : {}) },
          ...(s.onError === 'continue' ? { onError: 'continue' as const } : {}),
          ...(Number(s.retries) > 0 ? { retries: Math.min(3, Math.floor(Number(s.retries))) } : {}),
        });
      }
      const edges = rawLinks.map((l) => ({ id: newId('e', 6), source: slug(String(l?.from ?? l?.source ?? '')), target: slug(String(l?.to ?? l?.target ?? '')), ...(l?.handle && l.handle !== 'out' ? { sourceHandle: String(l.handle) } : {}) }));
      for (const e of edges) {
        if (!ids.has(e.source) || !ids.has(e.target)) problems.push(`A link goes from “${e.source}” to “${e.target}”, but one of those steps does not exist.`);
      }
      if (problems.length) return { problems };
      return { graph: autoLayout({ nodes, edges }) };
    };

    const labelOf = (n?: string) => (n ? `“${n}”` : 'the automation');

    return [
      {
        decl: {
          name: 'get_automation',
          description: 'Read one existing automation: its steps, links, status and problems. Use before changing it.',
          parameters: { type: 'object', properties: { automation_id: { type: 'string' } }, required: ['automation_id'] },
        },
        run: async (a) => {
          const s = ui.begin('Reading the automation');
          try {
            const x = automations.get(workspaceId, String(a.automation_id));
            ui.finish(s, 'done', undefined, `Read ${labelOf(x.name)}`);
            return { id: x.id, name: x.name, description: x.description, status: x.status, trigger: x.triggerSummary, ...this.graphView(x.graph), problems: x.issues.map((i) => i.message) };
          } catch (e) {
            ui.finish(s, 'failed', (e as Error).message);
            throw e;
          }
        },
      },
      {
        decl: {
          name: 'build_workflow',
          description: 'Create a new automation (draft) or replace the steps of an existing one. The server checks it and returns any problems; fix them and call again. Nothing runs until the person turns it on.',
          parameters: { type: 'object', properties: { automation_id: { type: 'string', description: 'Only when changing an existing automation' }, ...graphSchema }, required: ['name', 'steps', 'links'] },
        },
        run: async (a) => {
          const s = ui.begin(a.automation_id ? 'Updating the automation' : 'Building the automation');
          const parsed = toGraph(a);
          if ('problems' in parsed) {
            ui.finish(s, 'failed', parsed.problems[0], 'Fixing a mistake in my draft');
            return { ok: false, problems: parsed.problems };
          }
          const issues = automations.validate(workspaceId, parsed.graph);
          if (issues.length) {
            ui.finish(s, 'failed', issues[0]!.message, 'Fixing a problem in my draft');
            return { ok: false, problems: issues.map((i) => (i.nodeId ? `Step “${i.nodeId}”: ${i.message}` : i.message)) };
          }
          const name = String(a.name || 'New automation').slice(0, 120);
          const description = String(a.description ?? '').slice(0, 1000);
          const out = a.automation_id
            ? automations.update(workspaceId, String(a.automation_id), { name, description, graph: parsed.graph }, actor)
            : automations.create(workspaceId, userId, { name, description, graph: parsed.graph }, actor);
          ui.addArtifact({ type: 'workflow', automationId: out.id, name: out.name });
          ui.finish(s, 'done', undefined, `${a.automation_id ? 'Updated' : 'Built'} “${out.name}” (${out.nodeCount} steps)`);
          return { ok: true, automationId: out.id, status: out.status, steps: out.nodeCount, note: 'Saved as a draft. The person must review it and press Turn on.' };
        },
      },
      {
        decl: {
          name: 'create_from_template',
          description: 'Create a ready-made automation (draft) from a template. Prefer this when a template matches the request.',
          parameters: {
            type: 'object',
            properties: {
              template: { type: 'string', description: 'A template key from TEMPLATES' },
              connection_id: { type: 'string', description: 'The app (channel, Instagram or Gmail) from CONNECTED APPS' },
              agent_id: { type: 'string', description: 'The AI employee from AI EMPLOYEES' },
              require_approval: { type: 'boolean', description: 'Ask a person to approve each reply before it is sent' },
            },
            required: ['template'],
          },
        },
        run: async (a) => {
          const s = ui.begin('Setting up from a template');
          try {
            const out = automations.create(workspaceId, userId, { template: { key: String(a.template), params: { connectionId: a.connection_id || undefined, agentId: a.agent_id || undefined, requireApproval: Boolean(a.require_approval) } } }, actor);
            ui.addArtifact({ type: 'workflow', automationId: out.id, name: out.name });
            ui.finish(s, 'done', undefined, `Built “${out.name}” (${out.nodeCount} steps)`);
            return { ok: true, automationId: out.id, name: out.name, problems: out.issues.map((i) => i.message), note: 'Saved as a draft. The person must review it and press Turn on.' };
          } catch (e) {
            ui.finish(s, 'failed', (e as Error).message, 'Could not use that template');
            throw e;
          }
        },
      },
      {
        decl: {
          name: 'hire_employee',
          description: 'Hire an AI employee from a role in EMPLOYEE ROLES when the automation needs one and nobody on the team fits.',
          parameters: { type: 'object', properties: { role: { type: 'string', description: 'A role key from EMPLOYEE ROLES' }, name: { type: 'string', description: 'A first name for the new employee' } }, required: ['role'] },
        },
        run: async (a) => {
          const tpl = AGENT_TEMPLATES.find((t) => t.key === a.role);
          if (!tpl) throw badRequest(`There is no role called “${a.role}”.`);
          const s = ui.begin(`Hiring a ${tpl.title}`);
          try {
            const agent = agents.create(workspaceId, { name: String(a.name || tpl.name).slice(0, 60), title: tpl.title, roleKey: tpl.key }, actor) as unknown as AgentView;
            ui.addArtifact({ type: 'employee', agentId: agent.id, name: agent.name, title: agent.title });
            ui.finish(s, 'done', undefined, `Hired ${agent.name} (${tpl.title})`);
            return { ok: true, agentId: agent.id, name: agent.name, title: agent.title, autonomy: agent.autonomy };
          } catch (e) {
            ui.finish(s, 'failed', (e as Error).message);
            throw e;
          }
        },
      },
      {
        decl: {
          name: 'test_workflow',
          description: 'Run an automation as a TEST (nothing is sent or changed in apps) and return what each step did. Use only when the person asks to try it or while fixing a failure.',
          parameters: { type: 'object', properties: { automation_id: { type: 'string' }, sample: { type: 'object', description: 'Example data for the trigger, e.g. {"text":"Do you ship to Pune?","sender":{"name":"Asha"}}', additionalProperties: true } }, required: ['automation_id'] },
        },
        run: async (a) => {
          const s = ui.begin('Test-running (nothing is sent)');
          try {
            const { runId } = automations.runNow(workspaceId, String(a.automation_id), { mode: 'test', payload: a.sample ?? {} }, actor);
            const run = await engine.waitForRun(runId, 40_000);
            const detail = automations.getRun(workspaceId, runId);
            ui.finish(s, run?.status === 'succeeded' ? 'done' : 'failed', detail.error ?? undefined, run?.status === 'succeeded' ? 'Test run finished' : 'Test run did not finish cleanly');
            return { status: detail.status, error: detail.error, steps: detail.steps.map((x: any) => ({ step: x.nodeName, status: x.status, error: x.error ?? undefined, output: clip(x.output, 400) })) };
          } catch (e) {
            ui.finish(s, 'failed', (e as Error).message);
            throw e;
          }
        },
      },
      {
        decl: {
          name: 'list_runs',
          description: 'List recent runs (what happened when automations ran), newest first. Optionally only one automation or only failed runs.',
          parameters: { type: 'object', properties: { automation_id: { type: 'string' }, status: { type: 'string', enum: ['failed', 'succeeded', 'waiting', 'running'] } } },
        },
        run: async (a) => {
          const s = ui.begin('Looking at recent runs');
          const runs = automations.listRuns(workspaceId, { automationId: a.automation_id ? String(a.automation_id) : undefined, status: a.status ? String(a.status) : undefined, limit: 10 });
          ui.finish(s, 'done');
          return runs.map((r: any) => ({ id: r.id, automation: r.automationName, status: r.status, mode: r.mode, error: r.error, at: r.createdAt }));
        },
      },
      {
        decl: {
          name: 'get_run',
          description: 'Read one run step by step: what each step received, produced, or why it failed.',
          parameters: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] },
        },
        run: async (a) => {
          const s = ui.begin('Reading the run');
          try {
            const r = automations.getRun(workspaceId, String(a.run_id));
            ui.finish(s, 'done');
            return { status: r.status, mode: r.mode, error: r.error, trigger: clip(r.trigger, 600), steps: r.steps.map((x: any) => ({ step: x.nodeName, type: x.nodeType, status: x.status, error: x.error ?? undefined, input: clip(x.input, 500), output: clip(x.output, 500) })) };
          } catch (e) {
            ui.finish(s, 'failed', (e as Error).message);
            throw e;
          }
        },
      },
    ];
  }
}
