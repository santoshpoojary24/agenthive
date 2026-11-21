import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { actorOf, h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';
import { limitsFor } from '../limits.ts';

/** Copilot drafts, "teach" corrections, lessons and the knowledge-gap report. */
export function learningRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');

  /* ---------------------------------- copilot ---------------------------------- */
  r.get('/inbox/:id/draft', viewer, (req, res) => {
    const draft = svc.replyWriter.latest(req.ws!.id, String(req.params.id));
    res.json({ draft, autoSuggest: svc.wsSettings.section(req.ws!.id, 'copilot').autoSuggest });
  });
  r.post(
    '/inbox/:id/draft',
    member,
    limitsFor(svc).costly,
    h(async (req, res) => {
      const b = parse(z.object({ force: z.boolean().optional() }), req.body ?? {});
      const draft = await svc.replyWriter.draft(req.ws!.id, String(req.params.id), { id: req.user!.id, name: req.user!.name }, { force: b.force });
      res.json({ draft });
    }),
  );
  r.post(
    '/inbox/:id/messages/:mid/teach',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ better: z.string().trim().min(3).max(3000) }), req.body);
      const lesson = await svc.learning.teach(req.ws!.id, String(req.params.id), String(req.params.mid), b.better, actorOf(req));
      res.status(201).json({ lesson });
    }),
  );

  /* ---------------------------------- lessons ---------------------------------- */
  r.get('/learning/summary', viewer, (req, res) => res.json(svc.learning.summary(req.ws!.id)));
  r.get('/learning/lessons', viewer, (req, res) => res.json({ lessons: svc.learning.listLessons(req.ws!.id) }));
  r.post(
    '/learning/lessons',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ text: z.string().trim().min(1).max(300), agentId: z.string().max(64).nullable().optional() }), req.body);
      res.status(201).json({ lesson: svc.learning.addLesson(req.ws!.id, b, actorOf(req)) });
    }),
  );
  r.patch(
    '/learning/lessons/:id',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ text: z.string().trim().min(1).max(300).optional(), status: z.enum(['suggested', 'active', 'off']).optional(), agentId: z.string().max(64).nullable().optional() }), req.body);
      res.json({ lesson: svc.learning.updateLesson(req.ws!.id, String(req.params.id), b, actorOf(req)) });
    }),
  );
  r.delete('/learning/lessons/:id', member, (req, res) => {
    svc.learning.removeLesson(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ ok: true });
  });

  /* ------------------------------- knowledge gaps ------------------------------- */
  r.get('/learning/gaps', viewer, (req, res) => {
    const q = parse(z.object({ status: z.enum(['open', 'answered', 'dismissed']).default('open') }), req.query);
    res.json({ gaps: svc.learning.listGaps(req.ws!.id, q.status) });
  });
  r.post(
    '/learning/gaps/:id/answer',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ answer: z.string().trim().min(3).max(4000) }), req.body);
      await svc.learning.answerGap(req.ws!.id, String(req.params.id), b.answer, actorOf(req));
      res.json({ ok: true });
    }),
  );
  r.post('/learning/gaps/:id/dismiss', member, (req, res) => {
    svc.learning.dismissGap(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ ok: true });
  });

  /* ---------------------------------- practice ---------------------------------- */
  r.get('/agents/:id/practice', viewer, (req, res) => {
    res.json({ scenarios: svc.practice.scenarios(), results: svc.practice.latest(req.ws!.id, String(req.params.id)) });
  });
  r.post(
    '/agents/:id/practice/run',
    member,
    limitsFor(svc).costly,
    h(async (req, res) => {
      const b = parse(z.object({ scenarioId: z.string().max(40).optional(), title: z.string().trim().max(80).optional(), message: z.string().trim().max(1000).optional() }), req.body ?? {});
      res.json({ result: await svc.practice.run(req.ws!.id, String(req.params.id), b, req.user!.id) });
    }),
  );

  /* ---------------------------------- follow-ups ---------------------------------- */
  r.get('/followups/summary', viewer, (req, res) => res.json(svc.followups.summary(req.ws!.id)));

  return r;
}
