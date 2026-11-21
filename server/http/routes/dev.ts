import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { forbidden, tooMany } from '../../lib/errors.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Start = z.object({ client: z.string().max(20).default('vscode'), name: z.string().max(80).optional() });
const Poll = z.object({ deviceCode: z.string().min(20).max(100) });
const Approve = z.object({ userCode: z.string().min(8).max(12), workspaceId: z.string().min(3).max(60) });
const Code = z.object({ userCode: z.string().min(8).max(12) });

/**
 * Connecting a tool such as the VS Code extension without typing a password into it. The tool asks for a short code;
 * the person approves that code on the website while signed in; the tool then collects a narrow token once.
 * These two routes are public on purpose (the tool has no account yet) and are rate limited by address.
 */
export function devicePublicRoutes(svc: Services): Router {
  const r = Router();
  const startLimit = new RateLimiter(10 * 60_000, 20);
  const pollLimit = new RateLimiter(60_000, 40);

  r.post(
    '/start',
    h((req, res, next) => {
      if (!startLimit.take(req.ip ?? 'x')) return next(tooMany('Too many sign-in attempts from this address. Wait a few minutes.'));
      const body = parse(Start, req.body ?? {});
      const d = svc.devAccess.startDevice(body);
      res.json({ deviceCode: d.deviceCode, userCode: d.userCode, verificationUrl: `${requestBase(req, svc.config)}${d.verifyPath}`, expiresInSec: d.expiresInSec, intervalSec: d.intervalSec });
    }),
  );

  r.post(
    '/token',
    h((req, res, next) => {
      if (!pollLimit.take(req.ip ?? 'x')) return next(tooMany('Asking too often. Wait a few seconds between checks.'));
      res.json(svc.devAccess.collect(parse(Poll, req.body ?? {}).deviceCode));
    }),
  );
  return r;
}

/** The website's side of the handshake. A browser session is required; an editor token is refused. */
export function deviceUserRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  const approveLimit = new RateLimiter(10 * 60_000, 30);
  r.use(mw.requireUser);
  r.use((req, _res, next) => (req.apiToken ? next(forbidden('Approve connections from the website, not from an editor.')) : next()));
  r.get('/lookup', (req, res) => res.json(svc.devAccess.lookup(String(req.query.code ?? ''))));
  r.post('/approve', (req, res, next) => {
    if (!approveLimit.take(req.user!.id)) return next(tooMany('Too many attempts. Wait a few minutes.'));
    const b = parse(Approve, req.body);
    res.json(svc.devAccess.approve(req.user!, b.userCode, b.workspaceId));
  });
  r.post('/deny', (req, res) => {
    svc.devAccess.deny(parse(Code, req.body).userCode);
    res.json({ ok: true });
  });
  return r;
}

/** Who am I, for the extension's "signed in as" line. Works with an editor token or a browser session. */
export function whoamiRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  r.get('/whoami', mw.requireUser, (req, res) => {
    const u = req.user!;
    const ws = req.apiToken ? svc.db.get<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE id = ?', req.apiToken.workspaceId) : null;
    res.json({ user: { id: u.id, name: u.name, email: u.email }, workspace: ws ?? null, via: req.apiToken ? 'token' : 'session' });
  });
  return r;
}

/** Managing connected editors, per workspace. Browser session only (the allow-list keeps tokens out of this path). */
export function devTokenRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const member = mw.workspace('member');
  r.get('/dev-tokens', member, (req, res) => res.json({ tokens: svc.devAccess.list(req.ws!.id, req.user!.id, req.ws!.role === 'owner' || req.ws!.role === 'admin') }));
  r.delete('/dev-tokens/:id', member, (req, res) => {
    svc.devAccess.revoke(req.ws!.id, String(req.params.id), { id: req.user!.id, name: req.user!.name }, req.ws!.role === 'owner' || req.ws!.role === 'admin');
    res.json({ ok: true });
  });
  return r;
}
