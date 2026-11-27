import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodType } from 'zod';
import type { Config } from '../config.ts';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../lib/errors.ts';
import { maskPath, type Logger } from '../lib/logger.ts';
import type { Actor } from '../services/audit.ts';
import type { SessionUser } from '../services/auth.ts';
import type { Services } from '../container.ts';
import type { Role } from '../services/workspaces.ts';
import { tokenMayCall, type ApiTokenInfo } from '../services/dev-access.ts';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
      ws?: { id: string; role: Role };
      /** Set when the caller signed in with an editor token instead of a browser session. */
      apiToken?: ApiTokenInfo;
      rid: string;
      rawBody?: Buffer;
    }
  }
}

const TOKEN_ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export const sessionCookieName = (config: Config) => (config.cookieSecure ? '__Host-ah_session' : 'ah_session');
export const oauthCookieName = (config: Config) => (config.cookieSecure ? '__Secure-ah_oauth' : 'ah_oauth');
/** Holds the half-finished sign-in (password or Google done, second step still to do). Only sent to /api/auth. */
export const twoFactorCookieName = (config: Config) => (config.cookieSecure ? '__Secure-ah_2fa' : 'ah_2fa');
export const visitorCookieName = (_config?: Config) => 'ah_visitor';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

export function setCookie(res: Response, config: Config, name: string, value: string, opts: { maxAgeSec?: number; path?: string } = {}): void {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path ?? '/'}`, 'HttpOnly', 'SameSite=Lax'];
  if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAgeSec))}`);
  if (config.cookieSecure) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  const list = Array.isArray(prev) ? prev.map(String) : prev ? [String(prev)] : [];
  res.setHeader('Set-Cookie', [...list, parts.join('; ')]);
}

export const h =
  (fn: (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  throw zodToError(r.error);
}

function zodToError(e: ZodError): AppError {
  const issue = e.issues[0];
  const field = issue?.path.length ? String(issue.path[issue.path.length - 1]) : '';
  const msg = issue ? `${field ? `${humanize(field)}: ` : ''}${issue.message}` : 'Invalid request.';
  return badRequest(msg, { issues: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
}
const humanize = (s: string) => s.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

export const actorOf = (req: Request): Actor & { id: string } => ({ type: 'user', id: req.user!.id, name: req.user!.name });

export function createAuthMiddleware(svc: Services) {
  const cookie = sessionCookieName(svc.config);
  /** Attach the signed-in user if there is a valid session (does not block). */
  const attach: RequestHandler = (req, _res, next) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
    if (bearer) {
      // An editor token. It wins over any cookie, it must be valid, and it may only reach a short list of routes.
      const found = svc.devAccess.resolve(bearer[1]!);
      if (!found) return next(unauthorized('This editor connection is no longer valid. Sign in again from your editor.'));
      if (!tokenMayCall(req.method, req.path)) return next(forbidden('An editor connection can only use the AI Engineer and read your team’s workflows.'));
      req.user = found.user;
      req.apiToken = found.token;
      return next();
    }
    const token = parseCookies(req.headers.cookie)[cookie];
    if (token) req.user = svc.auth.resolveSession(token) ?? undefined;
    next();
  };
  const requireUser: RequestHandler = (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    if (req.user.requiresPhoneVerification && !req.path.startsWith('/phone/')) return next(forbidden('Verify your email and phone to continue.'));
    next();
  };
  const requireAdmin: RequestHandler = (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    if (req.user.requiresPhoneVerification) return next(forbidden('Verify your email and phone to continue.'));
    if (!req.user.isPlatformAdmin) return next(forbidden('Only the server administrator can do that.'));
    next();
  };
  /** Resolve :wid and require at least the given role. */
  const workspace =
    (min: Role = 'viewer'): RequestHandler =>
    (req, _res, next) => {
      if (!req.user) return next(unauthorized());
      if (req.user.requiresPhoneVerification) return next(forbidden('Verify your email and phone to continue.'));
      const id = String(req.params.wid ?? '');
      try {
        if (req.apiToken) {
          // A token belongs to one workspace and never carries more than member powers, whatever the person is on the website.
          if (id !== req.apiToken.workspaceId) throw notFound('Workspace');
          const actual = svc.workspaces.requireRole(req.user.id, id, 'viewer');
          const role: Role = TOKEN_ROLE_RANK[actual] > TOKEN_ROLE_RANK.member ? 'member' : actual;
          if (TOKEN_ROLE_RANK[role] < TOKEN_ROLE_RANK[min]) throw forbidden('An editor connection cannot do that.');
          req.ws = { id, role };
          return next();
        }
        const role = svc.workspaces.requireRole(req.user.id, id, min);
        req.ws = { id, role };
        next();
      } catch (e) {
        next(e);
      }
    };
  return { attach, requireUser, requireAdmin, workspace };
}

/**
 * Browser CSRF defence for cookie sign-in, in three layers: SameSite=Lax cookies; the browser's own Sec-Fetch-Site label
 * (anything that is not our own page is refused, including sibling sub-domains); and the Origin header, which must match
 * this site. Requests with neither header come from scripts and tools, which cannot ride on someone else's cookies.
 */
export function originCheck(config: Config): RequestHandler {
  const allowed = new Set<string>();
  if (config.appUrl) allowed.add(new URL(config.appUrl).host);
  return (req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.path.startsWith('/webhooks/') || req.path.startsWith('/hooks/')) return next(); // machine-to-machine, authenticated separately
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return next(forbidden('Cross-site requests are not allowed.'));
    const origin = req.headers.origin;
    if (!origin) return next();
    try {
      const host = new URL(origin).host;
      const own = String((config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '');
      if (host === own || allowed.has(host)) return next();
    } catch {
      /* fallthrough: "null" and other unparsable origins are refused */
    }
    next(forbidden('Cross-site requests are not allowed.'));
  };
}

export function requestBase(req: Request, config: Config): string {
  if (config.appUrl) return config.appUrl;
  const proto = (config.trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]) || req.protocol;
  const host = (config.trustProxy && String(req.headers['x-forwarded-host'] ?? '').split(',')[0]) || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

export function errorHandler(log: Logger): (err: any, req: Request, res: Response, next: NextFunction) => void {
  return (err, req, res, _next) => {
    if (res.headersSent) return;
    let status = 500;
    let code = 'internal_error';
    let message = 'Something went wrong on our side. Please try again.';
    let details: unknown;
    if (err instanceof AppError) {
      status = err.status;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err instanceof ZodError) {
      const e = zodToError(err);
      status = 400;
      code = e.code;
      message = e.message;
      details = e.details;
    } else if (err?.type === 'entity.too.large') {
      status = 413;
      code = 'too_large';
      message = 'That request is too large.';
    } else if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      status = 400;
      code = 'bad_json';
      message = 'The request body is not valid JSON.';
    }
    if (status >= 500) log.error('request failed', { rid: req.rid, method: req.method, path: maskPath(req.originalUrl), error: err?.stack ?? String(err) });
    res.status(status).json({ error: { code, message, ...(details ? { details } : {}) }, requestId: req.rid });
  };
}
