import express, { Router } from 'express';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { AppError, errMessage } from '../../lib/errors.ts';
import { safeReturn } from '../../services/oauth.ts';
import type { Services } from '../../container.ts';
import { h, oauthCookieName, parseCookies, sessionCookieName, setCookie, twoFactorCookieName, visitorCookieName } from '../middleware.ts';

const addQuery = (path: string, q: Record<string, string | undefined>) => {
  const [base, hash] = path.split('#');
  const sep = base.includes('?') ? '&' : '?';
  const qs = Object.entries(q)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${base}${qs ? sep + qs : ''}${hash ? `#${hash}` : ''}`;
};

/** Browser redirect target for OAuth results (the SPA reads these query params and shows a toast). */
export function oauthCallbackRoutes(svc: Services): Router {
  const r = Router();
  r.get(
    '/callback/:family',
    h(async (req, res) => {
      const cookieName = oauthCookieName(svc.config);
      const cookieState = parseCookies(req.headers.cookie)[cookieName];
      setCookie(res, svc.config, cookieName, '', { maxAgeSec: 0, path: '/api/oauth' });
      const state = String(req.query.state ?? '');
      const code = String(req.query.code ?? '');
      const stateRow = state ? svc.db.get<{ purpose: string; return_to: string | null }>('SELECT purpose, return_to FROM oauth_states WHERE state = ?', state) : undefined;
      const failTo = (msg: string) => {
        const purpose = stateRow?.purpose;
        if (purpose === 'login') return res.redirect(addQuery('/login', { error: msg }));
        return res.redirect(addQuery(safeReturn(stateRow?.return_to ?? '/'), { connect_error: msg }));
      };
      if (req.query.error) {
        if (state) svc.db.run('DELETE FROM oauth_states WHERE state = ?', state);
        const denied = String(req.query.error) === 'access_denied';
        return failTo(denied ? 'You cancelled the sign-in, so nothing was connected.' : `The app reported an error: ${String(req.query.error_description ?? req.query.error).slice(0, 200)}`);
      }
      if (!code || !state) return failTo('The sign-in response was incomplete. Please try again.');
      try {
        const out = await svc.oauth.complete({ family: String(req.params.family), code, state, cookieState });
        if (out.kind === 'login') {
          const inviteMatch = /^\/invite\/([\w-]{10,})/.exec(out.returnTo);
          let inviteEmail: string | undefined;
          if (inviteMatch) {
            try {
              inviteEmail = svc.workspaces.previewInvite(inviteMatch[1]).email;
            } catch {
              /* invalid invite: normal signup rules apply */
            }
          }
          const user = svc.auth.loginWithGoogle(out.identity, inviteEmail);
          if (svc.security.twoFactorEnabled(user.id)) {
            // Google said who they are, but they turned on two-step sign-in here: the code is still required.
            setCookie(res, svc.config, twoFactorCookieName(svc.config), svc.security.createChallenge(user.id, req.ip), { maxAgeSec: 300, path: '/api/auth' });
            return res.redirect(addQuery('/login', { twofactor: '1', next: safeReturn(out.returnTo) }));
          }
          const s = svc.auth.createSession(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] });
          setCookie(res, svc.config, sessionCookieName(svc.config), s.token, { maxAgeSec: svc.config.sessionTtlDays * 86400 });
          svc.compliance.linkVisitorToUser(parseCookies(req.headers.cookie)[visitorCookieName()], user.id);
          svc.auth.recordSignIn(user, req.ip, 'google');
          return res.redirect(safeReturn(out.returnTo));
        }
        return res.redirect(addQuery(safeReturn(out.returnTo), { connected: out.connection.provider, notice: out.notice }));
      } catch (e) {
        const msg = e instanceof AppError ? e.message : errMessage(e);
        if (!(e instanceof AppError)) svc.log.error('oauth callback failed', { error: msg });
        return failTo(e instanceof AppError ? msg : 'Something went wrong while connecting. Please try again.');
      }
    }),
  );
  return r;
}

/** Inbound webhooks from Meta (Instagram/WhatsApp) and Telegram. Bodies must stay raw: signatures cover the exact bytes. */
export function webhookRoutes(svc: Services): Router {
  const r = Router();
  r.use(express.raw({ type: () => true, limit: '2mb' }));
  const limiter = new RateLimiter(60_000, 600);
  r.use((req, _res, next) => (limiter.take(req.ip || 'x') ? next() : next(new AppError(429, 'rate_limited', 'Too many requests.'))));

  const rawOf = (req: express.Request): Buffer => (Buffer.isBuffer(req.body) ? req.body : Buffer.from(''));

  for (const provider of ['instagram', 'whatsapp'] as const) {
    r.get(`/${provider}`, (req, res) => {
      const challenge = svc.webhooks.verifyHandshake(req.query as Record<string, unknown>);
      if (challenge === null) return res.status(403).send('Verification failed');
      res.type('text/plain').send(challenge);
    });
    r.post(
      `/${provider}`,
      h(async (req, res) => {
        const out = await svc.webhooks.handleMeta(provider, rawOf(req), String(req.headers['x-hub-signature-256'] ?? '') || undefined);
        res.status(out.status).json({ ok: out.ok, processed: out.processed });
      }),
    );
  }

  r.post(
    '/telegram/:connectionId',
    h(async (req, res) => {
      let body: unknown;
      try {
        body = JSON.parse(rawOf(req).toString('utf8'));
      } catch {
        return res.status(400).json({ ok: false });
      }
      const out = await svc.webhooks.handleTelegram(String(req.params.connectionId), String(req.headers['x-telegram-bot-api-secret-token'] ?? '') || undefined, body);
      res.status(out.status).json({ ok: out.ok });
    }),
  );

  r.post(
    '/razorpay',
    h(async (req, res) => {
      const out = svc.billing.handleWebhook(rawOf(req), String(req.headers['x-razorpay-signature'] ?? '') || undefined);
      res.status(out.status).json({ ok: out.ok, processed: out.processed });
    }),
  );
  return r;
}

/** Public URL that starts an automation: /hooks/<token> */
export function automationHookRoutes(svc: Services): Router {
  const r = Router();
  const limiter = new RateLimiter(60_000, 120);
  r.use(express.json({ limit: '1mb', type: ['application/json', 'application/*+json'] }));
  r.use(express.urlencoded({ extended: false, limit: '1mb' }));
  r.use(express.text({ type: ['text/*'], limit: '1mb' }));
  r.all(
    '/:token',
    h(async (req, res) => {
      const token = String(req.params.token);
      if (!limiter.take(`${token}`)) throw new AppError(429, 'rate_limited', 'This webhook is receiving too many requests.');
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k.toLowerCase()] = v;
      const out = await svc.automations.fireWebhook(token, { method: req.method, query: req.query as Record<string, unknown>, headers, body: req.body && Object.keys(req.body as object).length !== 0 ? req.body : typeof req.body === 'string' ? req.body : {} });
      if (out.duplicate) return res.json({ ok: true, duplicate: true });
      if (out.responseMode === 'wait' && out.result) {
        const ok = out.result.status === 'succeeded';
        return res.status(ok ? 200 : out.result.status === 'running' || out.result.status === 'waiting' ? 202 : 502).json({ ok, runId: out.runId, status: out.result.status, result: out.result.output, error: out.result.error });
      }
      res.status(202).json({ ok: true, runId: out.runId });
    }),
  );
  return r;
}

export function healthRoutes(svc: Services): Router {
  const r = Router();
  r.get('/healthz', (_req, res) => res.json({ ok: true }));
  r.get('/readyz', (_req, res) => {
    try {
      svc.db.get('SELECT 1 AS ok');
      const queued = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued' AND run_at < ?`, new Date(Date.now() - 5 * 60_000).toISOString())?.n ?? 0;
      res.json({ ok: true, db: 'ok', staleJobs: queued });
    } catch (e) {
      svc.log.error('readiness check failed', { error: errMessage(e) });
      res.status(503).json({ ok: false, error: 'not ready' }); // the reason goes to the log, not to whoever asked
    }
  });
  return r;
}
