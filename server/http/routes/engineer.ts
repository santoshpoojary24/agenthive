import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import type { Actor } from '../../services/engineer/service.ts';
import { limitsFor } from '../limits.ts';
import { h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Context = z
  .object({
    tree: z.array(z.string().max(300)).max(600).optional(),
    files: z.array(z.object({ path: z.string().max(300), content: z.string().max(40_000) })).max(10).optional(),
    note: z.string().max(500).optional(),
  })
  .optional();
const AiProvider = z.string().trim().min(1).max(64).regex(/^[a-z0-9_-]+$/i, 'Invalid AI provider ID');
const Create = z.object({ prompt: z.string().min(2).max(8000), title: z.string().max(100).optional(), source: z.enum(['web', 'vscode']).optional(), context: Context, aiProvider: AiProvider.nullable().optional(), aiModel: z.string().trim().max(160).nullable().optional(), profileId: z.string().trim().max(64).nullable().optional() });
const ProfileBody = z.object({
  name: z.string().trim().min(1).max(60),
  specialty: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  stack: z.string().max(200).optional(),
  instructions: z.string().max(3000).optional(),
  avatarColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  aiProvider: AiProvider.nullable().optional(),
  aiModel: z.string().trim().max(160).nullable().optional(),
});
const WorkflowStep = z.object({
  id: z.string().trim().min(1).max(48),
  name: z.string().trim().min(1).max(60),
  role: z.enum(['Manager', 'Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer']),
  enabled: z.boolean(),
  specialty: z.string().max(140).optional(),
  instructions: z.string().max(2000).optional(),
  profileId: z.string().trim().max(64).nullable().optional(),
  aiProvider: AiProvider.nullable().optional(),
  aiModel: z.string().trim().max(160).nullable().optional(),
});
const WorkflowBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  steps: z.array(WorkflowStep).min(1).max(15),
});
const Answers = z.object({ answers: z.array(z.object({ id: z.string().max(40), answer: z.string().max(1000) })).max(8) });
const Message = z.object({ text: z.string().min(2).max(8000) });
const Poll = z.object({ after: z.coerce.number().int().min(0).default(0), wait: z.coerce.number().int().min(0).max(30).default(0) });

/**
 * The AI Engineer: a chat where a developer says what to build and a team of AI roles builds it. The website and the
 * VS Code extension use exactly these routes (docs/ENGINEER_API.md). Everyone in the workspace can read the chats;
 * only the person who started one (or an owner or admin) can steer it.
 */
export function engineerRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const member = mw.workspace('member');
  const costly = limitsFor(svc).costly;
  const actor = (req: any): Actor => ({ id: req.user.id, name: req.user.name, admin: req.ws.role === 'owner' || req.ws.role === 'admin' });

  r.get('/engineer/profiles', member, (req, res) => res.json(svc.engineer.listProfiles(req.ws!.id)));
  r.post('/engineer/profiles', member, (req, res) => {
    const profile = svc.engineer.createProfile(req.ws!.id, actor(req), parse(ProfileBody, req.body));
    res.status(201).json({ profile });
  });
  r.patch('/engineer/profiles/:profileId', member, (req, res) => {
    const profile = svc.engineer.updateProfile(req.ws!.id, String(req.params.profileId), parse(ProfileBody.partial(), req.body));
    res.json({ profile });
  });
  r.delete('/engineer/profiles/:profileId', member, (req, res) => {
    svc.engineer.deleteProfile(req.ws!.id, String(req.params.profileId));
    res.json({ ok: true });
  });

  r.get('/engineer/workflow', member, (req, res) => res.json(svc.engineer.getWorkflow(req.ws!.id)));
  r.put('/engineer/workflow', member, (req, res) => res.json(svc.engineer.saveWorkflow(req.ws!.id, actor(req), parse(WorkflowBody, req.body))));
  r.delete('/engineer/workflow', member, (req, res) => res.json(svc.engineer.resetWorkflow(req.ws!.id, actor(req))));

  r.get('/engineer/sessions', member, (req, res) => res.json({ sessions: svc.engineer.list(req.ws!.id, req.user!.id) }));

  r.post('/engineer/sessions', member, costly, (req, res) => {
    const body = parse(Create, req.body);
    // A chat started from an editor token is always labelled as coming from the editor.
    const session = svc.engineer.create(req.ws!.id, actor(req), { ...body, source: req.apiToken ? 'vscode' : body.source });
    res.status(201).json({ session });
  });

  r.get('/engineer/sessions/:id', member, (req, res) => res.json(svc.engineer.get(req.ws!.id, String(req.params.id), req.user!.id)));
  r.patch('/engineer/sessions/:id', member, (req, res) => {
    const b = parse(z.object({ aiProvider: AiProvider.nullable().optional(), aiModel: z.string().trim().max(160).nullable().optional() }), req.body ?? {});
    res.json({ session: svc.engineer.setAiModel(req.ws!.id, String(req.params.id), actor(req), b) });
  });

  r.get(
    '/engineer/sessions/:id/events',
    member,
    h(async (req, res) => {
      const q = parse(Poll, req.query);
      res.json(await svc.engineer.events(req.ws!.id, String(req.params.id), q.after, q.wait));
    }),
  );

  r.get('/engineer/sessions/:id/files', member, (req, res) => res.json({ files: svc.engineer.files(req.ws!.id, String(req.params.id)) }));

  r.get('/engineer/sessions/:id/zip', member, (req, res) => {
    const { filename, buffer } = svc.engineer.zip(req.ws!.id, String(req.params.id));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(buffer);
  });

  r.post('/engineer/sessions/:id/answers', member, costly, (req, res) => res.json({ session: svc.engineer.answer(req.ws!.id, String(req.params.id), actor(req), parse(Answers, req.body).answers) }));
  r.post('/engineer/sessions/:id/messages', member, costly, (req, res) => res.json({ session: svc.engineer.message(req.ws!.id, String(req.params.id), actor(req), parse(Message, req.body).text) }));
  r.post('/engineer/sessions/:id/retry', member, costly, (req, res) => res.json({ session: svc.engineer.retry(req.ws!.id, String(req.params.id), actor(req)) }));
  r.post('/engineer/sessions/:id/cancel', member, (req, res) => res.json({ session: svc.engineer.cancel(req.ws!.id, String(req.params.id), actor(req)) }));
  r.delete('/engineer/sessions/:id', member, (req, res) => {
    svc.engineer.remove(req.ws!.id, String(req.params.id), actor(req));
    res.json({ ok: true });
  });

  return r;
}
