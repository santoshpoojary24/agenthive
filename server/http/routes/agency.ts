import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { tooMany } from '../../lib/errors.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { actorOf, h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Color = z.string().regex(/^(#[0-9a-fA-F]{6})?$/, 'Use a colour like #4f46e5');

/** Starter packs inside one workspace. */
export function packRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  r.get('/packs', mw.workspace('viewer'), (_req, res) => res.json({ packs: svc.packs.list() }));
  r.post(
    '/packs/:key/apply',
    mw.workspace('admin'),
    h(async (req, res) => {
      res.json(await svc.packs.apply(req.ws!.id, String(req.params.key), actorOf(req), req.user!.id));
    }),
  );
  return r;
}

/** Agency mode: every workspace the person belongs to, and a quick way to set up a new client. */
export function agencyRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  const limiter = new RateLimiter(3_600_000, 30);
  r.use(mw.requireUser);
  r.get('/', (req, res) => res.json(svc.agency.overview(req.user!.id)));
  // The starter packs, for the "new workspace" screens (no workspace exists yet to ask).
  r.get('/packs', (_req, res) => res.json({ packs: svc.packs.list() }));
  r.post(
    '/clients',
    h(async (req, res) => {
      if (!limiter.take(req.user!.id)) throw tooMany('You created many workspaces in the last hour. Please wait a little.');
      const b = parse(
        z.object({
          name: z.string().trim().min(1).max(80),
          businessType: z.string().trim().max(80).optional(),
          description: z.string().trim().max(1000).optional(),
          website: z.string().trim().max(200).optional(),
          timezone: z.string().max(80).optional(),
          pack: z.string().max(40).nullable().optional(),
          brand: z.object({ name: z.string().trim().max(40).optional(), color: Color.optional() }).optional(),
          copyAiKeyFrom: z.string().max(64).nullable().optional(),
        }),
        req.body,
      );
      res.status(201).json(await svc.agency.createClient(req.user!.id, b, actorOf(req)));
    }),
  );
  return r;
}
