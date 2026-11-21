import { Bell, BookOpen, Bot, Braces, Clapperboard, Clock, Cpu, GitPullRequest, Lightbulb, ScrollText, GitBranch, Globe, Mail, MessageCircle, MessagesSquare, MousePointerClick, OctagonX, PhoneCall, PhoneOff, Plug, Repeat, Send, ShieldCheck, Sparkles, Split, Sunrise, Timer, UserRound, Webhook, Zap, type LucideIcon } from 'lucide-react';
import type { Agent, AppDef, CatalogField, CatalogNode, Connection, GEdge, GNode, Graph, Issue } from '../../lib/types';

/* ------------------------------------------------------------------ icons */
const ICONS: Record<string, LucideIcon> = { Clapperboard, Cpu, GitPullRequest, Lightbulb, ScrollText, Bell, BookOpen, Bot, Braces, Clock, GitBranch, Globe, Mail, MessageCircle, MessagesSquare, MousePointerClick, OctagonX, PhoneCall, PhoneOff, Plug, Repeat, Send, ShieldCheck, Sparkles, Split, Sunrise, Timer, UserRound, Webhook, Zap };
export const iconFor = (name?: string): LucideIcon => (name && ICONS[name]) || Plug;

/* --------------------------------------------------------------- operators */
export const OPERATORS: { value: string; label: string; unary?: boolean }[] = [
  { value: 'equals', label: 'is equal to' },
  { value: 'not_equals', label: 'is not equal to' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'does not contain' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'ends_with', label: 'ends with' },
  { value: 'gt', label: 'is greater than' },
  { value: 'gte', label: 'is at least' },
  { value: 'lt', label: 'is less than' },
  { value: 'lte', label: 'is at most' },
  { value: 'is_empty', label: 'is empty', unary: true },
  { value: 'is_not_empty', label: 'is not empty', unary: true },
  { value: 'is_true', label: 'is true', unary: true },
  { value: 'is_false', label: 'is false', unary: true },
];
export const isUnary = (op: string) => OPERATORS.find((o) => o.value === op)?.unary ?? false;

export const RISK_LABEL: Record<string, string> = { read: 'Reads data', write: 'Changes data', external: 'Sends something', destructive: 'Deletes data' };

/* ------------------------------------------------------------------- ids */
export const rid = (prefix: string) => `${prefix}_${(globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)).replace(/-/g, '').slice(0, 8)}`;

/* ---------------------------------------------------------------- schedule */
export const WEEKDAYS = [
  { n: 1, label: 'Mon' },
  { n: 2, label: 'Tue' },
  { n: 3, label: 'Wed' },
  { n: 4, label: 'Thu' },
  { n: 5, label: 'Fri' },
  { n: 6, label: 'Sat' },
  { n: 0, label: 'Sun' },
];
export type ScheduleKind = 'interval' | 'daily' | 'weekly' | 'custom';
export interface ScheduleView {
  kind: ScheduleKind;
  everyMinutes: number;
  time: string;
  days: number[];
  cron: string;
}
const pad = (n: number) => String(n).padStart(2, '0');
export function readSchedule(cfg: Record<string, any>): ScheduleView {
  const cron = String(cfg.cron ?? '').trim();
  const base = { everyMinutes: Math.max(1, Number(cfg.everyMinutes) || 60), time: '09:00', days: [1, 2, 3, 4, 5], cron };
  if (cfg.mode === 'interval') return { ...base, kind: 'interval' };
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron);
  if (daily) return { ...base, kind: 'daily', time: `${pad(+daily[2]!)}:${pad(+daily[1]!)}` };
  const weekly = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7](?:,[0-7])*)$/.exec(cron);
  if (weekly) return { ...base, kind: 'weekly', time: `${pad(+weekly[2]!)}:${pad(+weekly[1]!)}`, days: weekly[3]!.split(',').map((d) => +d % 7) };
  return { ...base, kind: 'custom' };
}
export function writeSchedule(v: ScheduleView, timezone: string): Record<string, any> {
  const [h, m] = v.time.split(':').map((x) => parseInt(x, 10) || 0);
  if (v.kind === 'interval') return { mode: 'interval', everyMinutes: Math.max(1, Math.round(v.everyMinutes)), cron: v.cron, timezone };
  if (v.kind === 'daily') return { mode: 'cron', cron: `${m} ${h} * * *`, everyMinutes: v.everyMinutes, timezone };
  if (v.kind === 'weekly') return { mode: 'cron', cron: `${m} ${h} * * ${[...v.days].sort((a, b) => a - b).join(',') || '1'}`, everyMinutes: v.everyMinutes, timezone };
  return { mode: 'cron', cron: v.cron, everyMinutes: v.everyMinutes, timezone };
}
export function describeSchedule(cfg: Record<string, any>): string {
  const v = readSchedule(cfg);
  if (v.kind === 'interval') {
    const n = v.everyMinutes;
    if (n % 1440 === 0) return n === 1440 ? 'Every day' : `Every ${n / 1440} days`;
    if (n % 60 === 0) return n === 60 ? 'Every hour' : `Every ${n / 60} hours`;
    return n === 1 ? 'Every minute' : `Every ${n} minutes`;
  }
  if (v.kind === 'daily') return `Every day at ${v.time}`;
  if (v.kind === 'weekly') {
    const names = WEEKDAYS.filter((d) => v.days.includes(d.n)).map((d) => d.label);
    return names.length === 5 && !v.days.includes(0) && !v.days.includes(6) ? `Weekdays at ${v.time}` : `Every ${names.join(', ')} at ${v.time}`;
  }
  return v.cron ? `Custom schedule (${v.cron})` : 'Choose when to run';
}
export const looksLikeCron = (s: string) => /^\S+(\s+\S+){4}$/.test(s.trim());

/* ----------------------------------------------------------------- context */
export interface EditorEnv {
  defs: Map<string, CatalogNode>;
  apps: AppDef[];
  connections: Connection[];
  agents: Agent[];
}
export const providerOf = (env: EditorEnv, connectionId?: string) => {
  const c = env.connections.find((x) => x.id === connectionId);
  return c ? { connection: c, app: env.apps.find((a) => a.key === c.provider) } : undefined;
};

/* ---------------------------------------------------------------- handles */
export interface HandleDef {
  id: string;
  label: string;
}
export function handlesFor(type: string, config: Record<string, any>, def?: CatalogNode): HandleDef[] {
  if (type === 'logic.switch') {
    const cases: { label?: string }[] = Array.isArray(config.cases) ? config.cases : [];
    return [...cases.map((c, i) => ({ id: `case_${i}`, label: c.label || `Case ${i + 1}` })), { id: 'default', label: 'Otherwise' }];
  }
  return (def?.handles ?? [{ id: 'out', label: 'Next' }]).map((h) => ({ id: h.id, label: h.label }));
}

/* ---------------------------------------------------------------- summary */
const clip = (s: string, n = 56) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const firstLine = (s: unknown, n = 56) => clip(String(s ?? '').split('\n')[0]!.trim(), n);
export function summarize(step: { type: string; config: Record<string, any> }, env: EditorEnv): string {
  const c = step.config ?? {};
  switch (step.type) {
    case 'trigger.manual':
      return 'Starts when you press Run';
    case 'trigger.webhook':
      return 'Starts when a URL is called';
    case 'trigger.schedule':
      return describeSchedule(c);
    case 'trigger.call_ended':
      return c.which === 'inbound' ? 'A customer call ends' : c.which === 'outbound' ? 'A call we made ends' : c.which === 'missed' ? 'A call nobody answered' : 'Any phone call ends';
    case 'trigger.app_event': {
      const p = providerOf(env, c.connectionId);
      if (!p) return '';
      const ev = p.app?.triggers.find((t) => t.key === c.event);
      return `${p.connection.label}: ${ev?.title ?? c.event}`;
    }
    case 'logic.if': {
      const n = Array.isArray(c.conditions) ? c.conditions.length : 0;
      return n ? `${n} condition${n === 1 ? '' : 's'}, ${c.combinator === 'or' ? 'any' : 'all'} must match` : '';
    }
    case 'logic.switch':
      return Array.isArray(c.cases) && c.cases.length ? `${c.cases.length} paths and otherwise` : '';
    case 'logic.wait':
      return c.amount ? `Wait ${c.amount} ${c.unit ?? 'hours'}` : '';
    case 'logic.set':
      return Array.isArray(c.values) ? clip(c.values.map((v: any) => v.key).filter(Boolean).join(', ')) : '';
    case 'logic.loop':
      return c.items ? 'Repeat for each item' : '';
    case 'logic.stop':
      return c.message ? firstLine(c.message) : c.status === 'failed' ? 'Stop and mark as failed' : 'Stop here';
    case 'action.agent': {
      const a = env.agents.find((x) => x.id === c.agentId);
      return a ? `${a.name} ${c.mode === 'reply' ? 'writes a reply' : 'does a task'}` : '';
    }
    case 'action.app': {
      const p = providerOf(env, c.connectionId);
      const act = p?.app?.actions.find((x) => x.key === c.action);
      return p && act ? `${act.title} on ${p.connection.label}` : '';
    }
    case 'action.http':
      try {
        return c.url ? `${c.method ?? 'GET'} ${new URL(String(c.url)).host}` : '';
      } catch {
        return c.url ? `${c.method ?? 'GET'} ${firstLine(c.url, 40)}` : '';
      }
    case 'action.ai':
      return firstLine(c.prompt);
    case 'action.knowledge':
      return c.query ? `Search for ${firstLine(c.query, 40)}` : '';
    case 'action.approval':
    case 'action.notify':
      return firstLine(c.title);
    case 'action.reply':
      return firstLine(c.text);
    case 'action.handoff':
      return 'Hand over to your team';
    case 'action.call':
      return c.to ? `Phone ${firstLine(c.to, 32)}` : '';
  }
  return '';
}

/* ---------------------------------------------------------- graph helpers */
export const wouldCycle = (edges: { source: string; target: string }[], source: string, target: string): boolean => {
  const seen = new Set<string>();
  const stack = [target];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === source) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of edges) if (e.source === id) stack.push(e.target);
  }
  return false;
};

export function upstreamOf(id: string, edges: { source: string; target: string }[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>([id]);
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of edges) {
      if (e.target === cur && !seen.has(e.source)) {
        seen.add(e.source);
        out.push(e.source);
        queue.push(e.source);
      }
    }
  }
  return out;
}

/** Layered top-down layout. Returns new positions by node id. */
export function tidyLayout(nodes: { id: string; type: string }[], edges: { source: string; target: string }[]): Map<string, { x: number; y: number }> {
  const depth = new Map<string, number>();
  const hasIn = new Set(edges.map((e) => e.target));
  for (const n of nodes) if (n.type.startsWith('trigger.') || !hasIn.has(n.id)) depth.set(n.id, 0);
  for (let i = 0; i < nodes.length; i++) {
    let changed = false;
    for (const e of edges) {
      const d = depth.get(e.source);
      if (d === undefined) continue;
      if ((depth.get(e.target) ?? -1) < d + 1 && d + 1 <= nodes.length) {
        depth.set(e.target, d + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const layers: string[][] = [];
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0;
    (layers[d] ??= []).push(n.id);
  }
  const order = new Map<string, number>();
  const out = new Map<string, { x: number; y: number }>();
  layers.forEach((layer, d) => {
    if (!layer) return;
    const score = (id: string) => {
      const ps = edges.filter((e) => e.target === id).map((e) => order.get(e.source)).filter((x): x is number => x !== undefined);
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0;
    };
    layer.sort((a, b) => score(a) - score(b));
    layer.forEach((id, i) => {
      const x = 80 + (i - (layer.length - 1) / 2) * 320;
      order.set(id, x);
      out.set(id, { x, y: d * 190 });
    });
  });
  return out;
}

/* --------------------------------------------------------- live validation */
export function checkGraph(graph: Graph, env: EditorEnv): Issue[] {
  const issues: Issue[] = [];
  const add = (nodeId: string | undefined, message: string) => issues.push({ nodeId, message });
  const triggers = graph.nodes.filter((n) => n.type.startsWith('trigger.'));
  if (!triggers.length) add(undefined, 'Add a trigger so the automation knows when to start.');
  if (triggers.length > 1) add(triggers[1]!.id, 'An automation can only have one trigger.');
  for (const n of graph.nodes) {
    const def = env.defs.get(n.type);
    if (!def) {
      add(n.id, `Unknown step type “${n.type}”.`);
      continue;
    }
    for (const f of def.fields) {
      if (!fieldVisible(f, n.config, n.type)) continue;
      if (f.type === 'schedule') {
        const v = readSchedule(n.config);
        if (v.kind === 'custom' && !looksLikeCron(v.cron)) add(n.id, 'Enter a schedule with five parts, like 0 9 * * 1.');
        continue;
      }
      if (f.type === 'conditions') {
        const ok = Array.isArray(n.config.conditions) && n.config.conditions.length && n.config.conditions.every((c: any) => c.left && c.op);
        if (!ok) add(n.id, 'Add at least one complete condition.');
        continue;
      }
      if (f.type === 'cases') {
        if (!Array.isArray(n.config.cases) || !n.config.cases.length) add(n.id, 'Add at least one path.');
        continue;
      }
      if (f.type === 'keyvalue') {
        if (f.required && !(Array.isArray(n.config[f.key]) && n.config[f.key].some((kv: any) => kv.key))) add(n.id, `${f.label}: add at least one row.`);
        continue;
      }
      if (f.type === 'params') {
        const p = providerOf(env, n.config.connectionId);
        const act = p?.app?.actions.find((a) => a.key === n.config.action);
        for (const key of act?.params.required ?? []) if (n.config.params?.[key] === undefined || n.config.params?.[key] === '') add(n.id, `Fill in “${humanize(key)}”.`);
        continue;
      }
      if (f.required && (n.config[f.key] === undefined || n.config[f.key] === null || n.config[f.key] === '')) add(n.id, `${f.label} is required.`);
    }
  }
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) adj.set(e.source, [...(adj.get(e.source) ?? []), e.target]);
  if (triggers.length === 1) {
    const seen = new Set<string>();
    const stack = [triggers[0]!.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(adj.get(id) ?? []));
    }
    for (const n of graph.nodes) if (!seen.has(n.id)) add(n.id, 'Not connected to the trigger, so this step will never run.');
    if (graph.nodes.length > 1 && !(adj.get(triggers[0]!.id) ?? []).length) add(triggers[0]!.id, 'Connect the trigger to the first step.');
  }
  const state = new Map<string, 1 | 2>();
  let cyclic = false;
  const dfs = (id: string) => {
    state.set(id, 1);
    for (const t of adj.get(id) ?? []) {
      if (state.get(t) === 1) cyclic = true;
      else if (!state.has(t)) dfs(t);
    }
    state.set(id, 2);
  };
  for (const n of graph.nodes) if (!state.has(n.id)) dfs(n.id);
  if (cyclic) add(undefined, 'The automation loops back on itself. Use a Loop step to repeat work.');
  return issues;
}

export function fieldVisible(f: CatalogField & { showIf?: { key: string; equals?: unknown } }, config: Record<string, any>, nodeType: string): boolean {
  if (nodeType === 'action.http' && f.key === 'body') return (config.method ?? 'GET') !== 'GET';
  if (!f.showIf) return true;
  const cur = config[f.showIf.key];
  return f.showIf.equals === undefined ? true : cur === f.showIf.equals;
}

export const humanize = (key: string) => key.replace(/[_.-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/* ------------------------------------------------------------ serialization */
export interface StepInfo {
  type: string;
  name: string;
  config: Record<string, any>;
  onError?: 'stop' | 'continue';
  retries?: number;
}
export const stripGraph = (nodes: GNode[], edges: GEdge[]): Graph => ({
  nodes: nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, config: n.config, ...(n.onError === 'continue' ? { onError: 'continue' as const } : {}), ...(n.retries ? { retries: n.retries } : {}) })),
  edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, ...(e.sourceHandle && e.sourceHandle !== 'out' ? { sourceHandle: e.sourceHandle } : {}) })),
});

export const durationText = (start: string | null, end: string | null): string => {
  if (!start) return '';
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime();
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${Math.round(s % 60)} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
