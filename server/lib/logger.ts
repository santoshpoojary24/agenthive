/**
 * Minimal structured JSON logger with secret redaction.
 * Every log line is one JSON object so it can be shipped to any log platform.
 */
type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY = /(token|secret|password|authorization|api[_-]?key|cookie|credential|signature|private)/i;
const SECRET_PATTERNS: [RegExp, string][] = [
  [/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***'],
  [/\bAQ\.[0-9A-Za-z._~-]{20,}/g, 'AQ.***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***'],
  [/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{8,}/g, '$1_$2_***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 'xox*-***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/\b(IGAA|IGQV|EAA)[A-Za-z0-9_-]{20,}/g, '$1***'],
  [/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '<telegram-token>'],
];

/** Addresses that carry a secret in the path itself (approve links, webhook links, invite links, phone-line secrets). */
const PATH_SECRETS: [RegExp, string][] = [
  [/^(\/a\/)[^/?]+/, '$1<token>'],
  [/^(\/hooks\/)[^/?]+/, '$1<token>'],
  [/^(\/voice\/in\/[^/?]+\/)[^/?]+/, '$1<secret>'],
  [/(\/invites?\/)[^/?]+/, '$1<token>'],
];

/** A request path that is safe to write to a log: whoever reads the log must not be able to use the links in it. */
export function maskPath(path: string): string {
  let out = path.split('?')[0] ?? '';
  for (const [re, rep] of PATH_SECRETS) out = out.replace(re, rep);
  return out;
}

export function redactString(input: string): string {
  let out = input;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export function createLogger(opts: { level?: Level; silent?: boolean; bindings?: Record<string, unknown> } = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const bindings = opts.bindings ?? {};
  const emit = (level: Level, msg: string, ctx?: Record<string, unknown>) => {
    if (opts.silent || ORDER[level] < min) return;
    const line = JSON.stringify({
      level,
      time: new Date().toISOString(),
      msg: redactString(msg),
      ...(redactDeep({ ...bindings, ...ctx }) as object),
    });
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
  };
  return {
    debug: (m, c) => emit('debug', m, c),
    info: (m, c) => emit('info', m, c),
    warn: (m, c) => emit('warn', m, c),
    error: (m, c) => emit('error', m, c),
    child: (b) => createLogger({ ...opts, bindings: { ...bindings, ...b } }),
  };
}
