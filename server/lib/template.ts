/**
 * Safe expression engine for automations (no eval, no code execution).
 *
 *   {{ trigger.body.name }}                       -> path lookup
 *   {{ steps.reply.output.text | truncate(200) }} -> filters
 *   {{ trigger.text | default("n/a") | upper }}
 *
 * A string that is exactly one {{ }} expression keeps the value's real type;
 * otherwise values are interpolated into the text.
 */
export type Scope = Record<string, unknown>;

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < input.length) cur += input[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(' || ch === '[') {
      depth++;
      cur += ch;
    } else if (ch === ')' || ch === ']') {
      depth--;
      cur += ch;
    } else if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

function parseLiteral(token: string): { ok: true; value: unknown } | { ok: false } {
  const t = token.trim();
  if (t === 'true') return { ok: true, value: true };
  if (t === 'false') return { ok: true, value: false };
  if (t === 'null') return { ok: true, value: null };
  if (/^-?\d+(\.\d+)?$/.test(t)) return { ok: true, value: Number(t) };
  if ((t.startsWith('"') && t.endsWith('"') && t.length >= 2) || (t.startsWith("'") && t.endsWith("'") && t.length >= 2)) {
    const inner = t.slice(1, -1);
    return { ok: true, value: inner.replace(/\\(["'\\nt])/g, (_m, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c)) };
  }
  return { ok: false };
}

function lookup(path: string, scope: Scope): unknown {
  const tokens: (string | number)[] = [];
  const re = /([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[\s*(?:"([^"]*)"|'([^']*)')\s*\]/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  const trimmed = path.trim();
  while ((m = re.exec(trimmed))) {
    if (m.index !== consumed && !(trimmed[consumed] === '.' && m.index === consumed + 1)) return undefined;
    consumed = m.index + m[0].length;
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? Number(m[2]) : (m[3] ?? m[4]));
  }
  if (consumed !== trimmed.length || tokens.length === 0) return undefined;
  let cur: unknown = scope;
  for (const tk of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof tk === 'number') {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[tk];
    } else {
      if (FORBIDDEN.has(tk) || typeof cur !== 'object') return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, tk)) return undefined;
      cur = (cur as Record<string, unknown>)[tk];
    }
  }
  return cur;
}

export function toText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

type Filter = (value: unknown, args: unknown[]) => unknown;
const FILTERS: Record<string, Filter> = {
  default: (v, [d]) => (v === undefined || v === null || v === '' ? d : v),
  upper: (v) => toText(v).toUpperCase(),
  lower: (v) => toText(v).toLowerCase(),
  trim: (v) => toText(v).trim(),
  json: (v) => JSON.stringify(v ?? null),
  length: (v) => (Array.isArray(v) || typeof v === 'string' ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0),
  join: (v, [sep]) => (Array.isArray(v) ? v.map(toText).join(typeof sep === 'string' ? sep : ', ') : toText(v)),
  truncate: (v, [n]) => {
    const s = toText(v);
    const max = typeof n === 'number' ? n : 100;
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
  },
  first: (v) => (Array.isArray(v) ? v[0] : typeof v === 'string' ? v[0] : undefined),
  last: (v) => (Array.isArray(v) ? v[v.length - 1] : typeof v === 'string' ? v[v.length - 1] : undefined),
  number: (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  },
  round: (v, [d]) => {
    const n = Number(v);
    const p = 10 ** (typeof d === 'number' ? d : 0);
    return Number.isFinite(n) ? Math.round(n * p) / p : undefined;
  },
  string: (v) => toText(v),
  urlencode: (v) => encodeURIComponent(toText(v)),
  replace: (v, [a, b]) => toText(v).split(toText(a)).join(toText(b)),
  date: (v) => {
    const d = new Date(typeof v === 'number' || typeof v === 'string' ? v : NaN);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  },
  keys: (v) => (v && typeof v === 'object' ? Object.keys(v) : []),
  count: (v) => (Array.isArray(v) ? v.length : 0),
};

export function evaluateExpression(expr: string, scope: Scope): unknown {
  const [head, ...filters] = splitTopLevel(expr, '|').map((s) => s.trim());
  const lit = parseLiteral(head);
  let value: unknown = lit.ok ? lit.value : lookup(head, scope);
  for (const f of filters) {
    const m = /^([A-Za-z_]+)\s*(?:\((.*)\))?$/s.exec(f);
    if (!m) continue;
    const fn = FILTERS[m[1]];
    if (!fn) continue;
    const args = m[2] ? splitTopLevel(m[2], ',').map((a) => {
      const l = parseLiteral(a);
      return l.ok ? l.value : lookup(a, scope);
    }) : [];
    value = fn(value, args);
  }
  return value;
}

const EXPR_RE = /\{\{([\s\S]+?)\}\}/g;

export interface RenderOptions {
  /** Wrap every interpolated value (used for LLM prompts so external data cannot pose as instructions). */
  wrap?: (text: string) => string;
}

export function renderString(input: string, scope: Scope, opts: RenderOptions = {}): unknown {
  if (!opts.wrap) {
    const whole = /^\s*\{\{([\s\S]+?)\}\}\s*$/.exec(input);
    if (whole && !whole[1].includes('}}')) return evaluateExpression(whole[1], scope);
  }
  return input.replace(EXPR_RE, (_m, e: string) => {
    const text = toText(evaluateExpression(e, scope));
    return opts.wrap && text ? opts.wrap(text) : text;
  });
}

/** Recursively render every string in a JSON-like value. */
export function renderDeep<T = unknown>(input: T, scope: Scope, depth = 0): T {
  if (depth > 12) return input;
  if (typeof input === 'string') return renderString(input, scope) as T;
  if (Array.isArray(input)) return input.map((v) => renderDeep(v, scope, depth + 1)) as T;
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k] = renderDeep(v, scope, depth + 1);
    return out as T;
  }
  return input;
}

/* ------------------------------- conditions -------------------------------- */

export const CONDITION_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'is_true',
  'is_false',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];
export interface Condition {
  left: string;
  op: ConditionOperator;
  right?: string;
}

function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return toText(a).toLowerCase() === toText(b).toLowerCase();
}

export function evaluateCondition(c: Condition, scope: Scope): boolean {
  const left = renderString(c.left ?? '', scope);
  const right = c.right === undefined ? undefined : renderString(c.right, scope);
  switch (c.op) {
    case 'equals':
      return looseEquals(left, right);
    case 'not_equals':
      return !looseEquals(left, right);
    case 'contains':
      return Array.isArray(left) ? left.some((x) => looseEquals(x, right)) : toText(left).toLowerCase().includes(toText(right).toLowerCase());
    case 'not_contains':
      return Array.isArray(left) ? !left.some((x) => looseEquals(x, right)) : !toText(left).toLowerCase().includes(toText(right).toLowerCase());
    case 'starts_with':
      return toText(left).toLowerCase().startsWith(toText(right).toLowerCase());
    case 'ends_with':
      return toText(left).toLowerCase().endsWith(toText(right).toLowerCase());
    case 'gt':
      return Number(left) > Number(right);
    case 'gte':
      return Number(left) >= Number(right);
    case 'lt':
      return Number(left) < Number(right);
    case 'lte':
      return Number(left) <= Number(right);
    case 'is_empty':
      return left === undefined || left === null || left === '' || (Array.isArray(left) && left.length === 0);
    case 'is_not_empty':
      return !(left === undefined || left === null || left === '' || (Array.isArray(left) && left.length === 0));
    case 'is_true':
      return left === true || toText(left).toLowerCase() === 'true';
    case 'is_false':
      return left === false || toText(left).toLowerCase() === 'false';
    default:
      return false;
  }
}
