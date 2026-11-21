import { redactString } from './logger.ts';

export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
    public readonly retryAfterSec?: number,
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
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetcher(u.toString(), { method, headers, body, signal: AbortSignal.timeout(req.timeoutMs ?? 20_000) });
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
          await new Promise((r) => setTimeout(r, Math.min(2000, 300 * 2 ** (attempt - 1))));
          continue;
        }
        throw err;
      }
      return parsed as T;
    } catch (e) {
      if (e instanceof UpstreamError) throw e;
      lastErr = e;
      if (attempt >= maxAttempts) break;
      await new Promise((r) => setTimeout(r, Math.min(2000, 300 * 2 ** (attempt - 1))));
    }
  }
  if (lastErr instanceof UpstreamError) throw lastErr;
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new UpstreamError(`Network error: ${redactString(msg)}`, 0);
}
