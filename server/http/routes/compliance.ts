import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { newId } from '../../lib/crypto.ts';
import { tooMany } from '../../lib/errors.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { parse, parseCookies, setCookie, visitorCookieName, type createAuthMiddleware } from '../middleware.ts';
import { h } from '../middleware.ts';

const PurposesSchema = z
  .object({
    essential: z.boolean().optional(),
    preferences: z.boolean().optional(),
    analytics: z.boolean().optional(),
    ai_processing: z.boolean().optional(),
    communications: z.boolean().optional(),
  })
  .optional();

const ConsentBody = z.object({
  action: z.enum(['grant', 'update', 'withdraw', 'accept_all', 'reject_non_essential']).default('update'),
  purposes: PurposesSchema,
  source: z.enum(['banner', 'consent_page', 'cookies_page', 'signup', 'settings']).default('consent_page'),
  language: z.enum(['en', 'hi']).default('en'),
});

const RightsBody = z.object({
  requestType: z.enum(['access', 'correction', 'erasure', 'nomination']),
  details: z.string().trim().min(5).max(2000),
});

const GrievanceBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().min(3).max(200),
  category: z.enum([
    'consent_withdrawal',
    'data_breach',
    'inaccurate_data',
    'unauthorized_processing',
    'erasure_delay',
    'content_takedown',
    'other',
  ]),
  description: z.string().trim().min(10).max(4000),
});

export function legalRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  const grievanceLimiter = new RateLimiter(60 * 60_000, 10);

  r.get('/info', (_req, res) => {
    res.json(svc.compliance.legalInfo());
  });

  r.post(
    '/grievances',
    mw.attach,
    h(async (req, res) => {
      if (!grievanceLimiter.take(req.ip || 'x')) {
        throw tooMany('Too many grievance submissions from this network. Try again later.');
      }
      const b = parse(GrievanceBody, req.body);
      const ticket = svc.compliance.submitGrievance(
        { ...b, userId: req.user?.id ?? null },
        req.ip,
      );
      res.status(201).json({ ticket });
    }),
  );

  return r;
}

export function consentRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  const visitorCookie = visitorCookieName(svc.config);
  const consentLimiter = new RateLimiter(10 * 60_000, 60);
  const rightsLimiter = new RateLimiter(60 * 60_000, 20);

  const ensureVisitorId = (req: any, res: any): string => {
    const existing = parseCookies(req.headers.cookie)[visitorCookie];
    if (existing && /^vis_[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
    const created = newId('vis', 16);
    setCookie(res, svc.config, visitorCookie, created, { maxAgeSec: 365 * 86400 });
    return created;
  };

  r.get('/', (req, res) => {
    const visitorId = parseCookies(req.headers.cookie)[visitorCookie];
    res.json(svc.compliance.currentState({ userId: req.user?.id, visitorId }));
  });

  r.post(
    '/',
    h(async (req, res) => {
      if (!consentLimiter.take(req.ip || 'x')) {
        throw tooMany('Too many consent updates. Wait a moment and try again.');
      }
      const b = parse(ConsentBody, req.body);
      const visitorId = ensureVisitorId(req, res);
      const out = svc.compliance.recordConsent({
        visitorId,
        userId: req.user?.id ?? null,
        action: b.action,
        purposes: b.purposes,
        source: b.source,
        language: b.language,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      res.status(201).json({
        ...svc.compliance.currentState({ userId: req.user?.id, visitorId: out.visitorId }),
        receipt: out.record,
      });
    }),
  );

  r.post(
    '/withdraw',
    h(async (req, res) => {
      if (!consentLimiter.take(req.ip || 'x')) {
        throw tooMany('Too many consent updates. Wait a moment and try again.');
      }
      const b = parse(
        z.object({
          source: z.enum(['banner', 'consent_page', 'cookies_page', 'signup', 'settings']).default('consent_page'),
          language: z.enum(['en', 'hi']).default('en'),
        }),
        req.body ?? {},
      );
      const visitorId = ensureVisitorId(req, res);
      const out = svc.compliance.recordConsent({
        visitorId,
        userId: req.user?.id ?? null,
        action: 'withdraw',
        purposes: { essential: true, preferences: false, analytics: false, ai_processing: false, communications: false },
        source: b.source,
        language: b.language,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      res.status(201).json({
        ...svc.compliance.currentState({ userId: req.user?.id, visitorId: out.visitorId }),
        receipt: out.record,
      });
    }),
  );

  r.get('/receipt/:id', (req, res) => {
    const visitorId = parseCookies(req.headers.cookie)[visitorCookie];
    const receipt = svc.compliance.getReceipt(String(req.params.id), { userId: req.user?.id, visitorId });
    res.json({ receipt });
  });

  r.get('/my-data', mw.requireUser, (req, res) => {
    res.json(svc.compliance.exportUserData(req.user!.id, req.ip));
  });

  r.get('/requests', mw.requireUser, (req, res) => {
    res.json({ requests: svc.compliance.listRightsRequests(req.user!.id) });
  });

  r.post(
    '/requests',
    mw.requireUser,
    h(async (req, res) => {
      if (!rightsLimiter.take(req.user!.id)) {
        throw tooMany('Too many rights requests submitted recently. Please wait before submitting another.');
      }
      const b = parse(RightsBody, req.body);
      const request = svc.compliance.createRightsRequest(req.user!.id, b, req.ip);
      res.status(201).json({ request });
    }),
  );

  r.get('/grievances', mw.requireUser, (req, res) => {
    res.json({ grievances: svc.compliance.listGrievances(req.user!.id) });
  });

  return r;
}
