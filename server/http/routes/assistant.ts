import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { actorOf, h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';
import { limitsFor } from '../limits.ts';

const AiProvider = z.enum(['google', 'agnes', 'blaze', 'cohere', 'nvidia', 'openrouter', 'requesty', 'xkiro']);

/** The Assistant (admins only, because it builds automations and hires employees on their behalf): describe what you want in plain words, get a draft automation. Conversations are private to each person. */
export function assistantRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  // The Assistant acts with the powers of the person asking: it can create automations and hire employees, which are admin actions.
  const admin = mw.workspace('admin');
  const viewer = mw.workspace('viewer');

  r.get('/assistant/status', viewer, (req, res) => {
    res.json({ aiConfigured: svc.llm.isConfigured(req.ws!.id), ...svc.assistant.suggestions(req.ws!.id) });
  });
  r.get('/assistant/conversations', admin, (req, res) => res.json({ conversations: svc.assistant.listConversations(req.ws!.id, req.user!.id) }));
  r.post(
    '/assistant/conversations',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ automationId: z.string().max(64).optional(), title: z.string().max(80).optional(), aiProvider: AiProvider.nullable().optional(), aiModel: z.string().trim().max(160).nullable().optional() }), req.body ?? {});
      res.status(201).json({ conversation: svc.assistant.createConversation(req.ws!.id, req.user!.id, b) });
    }),
  );
  r.get('/assistant/conversations/:id', admin, (req, res) => res.json(svc.assistant.getConversation(req.ws!.id, req.user!.id, String(req.params.id))));
  r.patch(
    '/assistant/conversations/:id',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ aiProvider: AiProvider.nullable().optional(), aiModel: z.string().trim().max(160).nullable().optional() }), req.body ?? {});
      res.json({ conversation: svc.assistant.setAiModel(req.ws!.id, req.user!.id, String(req.params.id), b) });
    }),
  );
  r.delete('/assistant/conversations/:id', admin, (req, res) => {
    svc.assistant.deleteConversation(req.ws!.id, req.user!.id, String(req.params.id));
    res.json({ ok: true });
  });
  r.post(
    '/assistant/conversations/:id/messages',
    admin,
    limitsFor(svc).costly,
    h(async (req, res) => {
      const b = parse(z.object({ text: z.string().min(1).max(4000), aiProvider: AiProvider.nullable().optional(), aiModel: z.string().trim().max(160).nullable().optional() }), req.body);
      res.status(202).json(svc.assistant.send(req.ws!.id, { id: req.user!.id, name: req.user!.name }, String(req.params.id), b.text, actorOf(req), { aiProvider: b.aiProvider, aiModel: b.aiModel }));
    }),
  );
  return r;
}
