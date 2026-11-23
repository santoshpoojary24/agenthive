import { Router } from 'express';
import type { Services } from '../../container.ts';
import { notFound } from '../../lib/errors.ts';
import { h } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

/** Files made inside AgentHive (an AI video, say) so a person can look at one before approving it. */
export function mediaRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');

  r.get(
    '/media/:id',
    viewer,
    h(async (req, res) => {
      const f = await svc.media.get(req.ws!.id, String(req.params.id));
      if (!f || !/^video\/(mp4|webm)$/.test(f.mime)) throw notFound('That file');
      res.set({ 'content-type': f.mime, 'content-length': String(f.bytes.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline; filename="video.mp4"' });
      res.end(f.bytes);
    }),
  );

  /** How many AI videos this workspace may still make today. */
  r.get('/media/video/allowance', viewer, h(async (req, res) => res.json({ remainingToday: await svc.video.remainingToday(req.ws!.id), perDay: svc.config.videoMaxPerDay, model: svc.config.gemini.videoModel })));

  return r;
}
