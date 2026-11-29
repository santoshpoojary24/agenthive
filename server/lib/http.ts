import { redactString } from './logger.ts';

export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
    public readonly retryAfterSec?: number,
    /** For network failures (status 0): the low-level code, such as ENOTFOUND or UND_ERR_CONNECT_TIMEOUT. */
    public readonly networkCode?: string,
    /** The plain-words reason, without the "Network error:" prefix. */
    public readonly networkReason?: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
  /** Token invalid/expired/revoked */
  get isAuth() {
    return this.status === 401 || this.status === 403;
  }
  get isRateLimited() {
    return this.status === 429;
  }
}

export interface ApiRequest {
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  form?: Record<string, string | undefined>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  retries?: number;
  /** How many times to repeat a request that never connected (default 2). Safe for POST: nothing was sent. */
  connectRetries?: number;
  /** Return raw text instead of parsing JSON */
  text?: boolean;
}

export type Fetcher = typeof fetch;

function extractMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, any>;
    const m =
      b.error?.message ||
      b.error_description ||
      (typeof b.error === 'string' ? b.error : undefined) ||
      b.message ||
      b.description ||
      b.error?.error_user_msg;
    if (typeof m === 'string' && m) return m;
  }
  return fallback;
}


export interface NetworkFailure {
  code: string;
  /** Plain-words reason that names the host. */
  reason: string;
  /** True when the request provably never reached the other side, so sending it again cannot duplicate anything. */
  neverSent: boolean;
}

/** Codes where the connection was never made (so even a POST is safe to send again). */
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT']);

/** Walks error.cause (and AggregateError.errors) to find the first low-level code Node attached. */
function rootCode(e: unknown, depth = 0): { code?: string; message?: string; name?: string } {
  if (!e || typeof e !== 'object' || depth > 5) return {};
  const x = e as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
  if (Array.isArray(x.errors)) {
    for (const inner of x.errors) {
      const found = rootCode(inner, depth + 1);
      if (found.code) return found;
    }
  }
  if (x.cause) {
    const found = rootCode(x.cause, depth + 1);
    if (found.code || found.message) return found;
  }
  return { code: typeof x.code === 'string' ? x.code : undefined, message: typeof x.message === 'string' ? x.message : undefined, name: typeof x.name === 'string' ? x.name : undefined };
}

/**
 * Node's fetch reports every connection problem as the same useless "fetch failed" and hides the real reason in
 * error.cause. This reads it back out so people (and logs) can see whether it was DNS, a timeout, a reset, and so on.
 */
export function describeNetworkError(e: unknown, host: string, timeoutMs: number): NetworkFailure {
  const top = e as { name?: string; message?: string } | null;
  const root = rootCode(e);
  const code = root.code ?? '';
  const secs = Math.round(timeoutMs / 1000);
  if (top?.name === 'TimeoutError' || top?.name === 'AbortError') {
    return { code: 'TIMEOUT', reason: `${host} did not answer within ${secs} seconds`, neverSent: false };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL') return { code, reason: `this server could not look up the address of ${host} (DNS)`, neverSent: true };
  if (code === 'ECONNREFUSED') return { code, reason: `${host} refused the connection`, neverSent: true };
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'ERR_SOCKET_CONNECTION_TIMEOUT') return { code, reason: `this server could not connect to ${host} in time`, neverSent: true };
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return { code, reason: `there is no network route from this server to ${host}`, neverSent: true };
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE') return { code, reason: `the connection to ${host} was closed before it answered`, neverSent: false };
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return { code, reason: `${host} accepted the request but did not answer in time`, neverSent: false };
  if (/^(CERT_|DEPTH_ZERO|ERR_TLS|UNABLE_TO_|SELF_SIGNED|ERR_SSL|EPROTO)/.test(code)) return { code, reason: `the secure (TLS) connection to ${host} could not be set up`, neverSent: true };
  const raw = root.message || top?.message || 'unknown error';
  return { code: code || 'UNKNOWN', reason: `${raw} (${host})`, neverSent: false };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Request helper for *trusted* provider API hosts (configured base URLs).
 * Adds timeout, bounded retries on 429/5xx for idempotent calls, and readable errors.
 */
export async function api<T = any>(fetcher: Fetcher, url: string, req: ApiRequest = {}): Promise<T> {
  const method = (req.method || (req.json || req.form || req.body ? 'POST' : 'GET')).toUpperCase();
  const u = new URL(url);
  for (const [k, v] of Object.entries(req.query || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers: Record<string, string> = { accept: 'application/json', ...(req.headers || {}) };
  let body: BodyInit | undefined;
  if (req.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(req.json);
  } else if (req.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(req.form)) if (v !== undefined) p.set(k, v);
    body = p.toString();
  } else if (req.body !== undefined) {
    body = req.body as BodyInit;
  }
  const maxAttempts = 1 + (method === 'GET' ? (req.retries ?? 2) : (req.retries ?? 0));
  const timeoutMs = req.timeoutMs ?? 20_000;
  // Failures where the connection was never made (DNS hiccup, connect timeout) are safe to repeat even for a POST,
  // because nothing reached the other side. They have their own small budget and never use up the normal retries.
  const connectRetries = req.connectRetries ?? 2;
  const startedAt = Date.now();
  let connectFails = 0;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; ) {
    try {
      const res = await fetcher(u.toString(), { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      const raw = await res.text();
      let parsed: unknown = raw;
      if (!req.text) {
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = raw;
        }
      }
      if (!res.ok) {
        const retryAfter = Number(res.headers.get('retry-after')) || undefined;
        const err = new UpstreamError(
          redactString(extractMessage(parsed, `Request failed with status ${res.status}`)),
          res.status,
          parsed,
          retryAfter,
        );
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
          lastErr = err;
          await sleep(Math.min(2000, 300 * 2 ** (attempt - 1)));
          attempt++;
          continue;
        }
        throw err;
      }
      return parsed as T;
    } catch (e) {
      if (e instanceof UpstreamError) throw e;
      lastErr = e;
      const failure = describeNetworkError(e, u.host, timeoutMs);
      if (failure.neverSent && connectFails < connectRetries && Date.now() - startedAt < 25_000) {
        connectFails++;
        await sleep(Math.min(2000, 400 * 2 ** (connectFails - 1)));
        continue; // same attempt number: this does not use up the normal retries
      }
      if (attempt >= maxAttempts) break;
      await sleep(Math.min(2000, 300 * 2 ** (attempt - 1)));
      attempt++;
    }
  }
  if (lastErr instanceof UpstreamError) throw lastErr;
  const failure = describeNetworkError(lastErr, u.host, timeoutMs);
  throw new UpstreamError(`Network error: ${redactString(failure.reason)} [${failure.code}]`, 0, undefined, undefined, failure.code, redactString(failure.reason));
}
