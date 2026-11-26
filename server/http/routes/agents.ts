import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import type { Services } from '../../container.ts';
import { actorOf, h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';
import { limitsFor } from '../limits.ts';

const Tier = z.enum(['smart', 'balanced', 'economy']);
const AiProvider = z.string().trim().min(1).max(64).regex(/^[a-z0-9_-]+$/i, 'Invalid AI provider ID');
const AgentBody = z.object({
  name: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(80),
  roleKey: z.string().max(40).nullable().optional(),
  persona: z.string().max(3000).optional(),
  instructions: z.string().max(8000).optional(),
  goals: z.string().max(3000).optional(),
  tone: z.string().max(200).optional(),
  language: z.string().max(100).optional(),
  tier: Tier.nullable().optional(),
  aiProvider: AiProvider.nullable().optional(),
  aiModel: z.string().trim().max(160).nullable().optional(),
  avatarColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  status: z.enum(['active', 'paused']).optional(),
  autonomy: z.enum(['ask', 'auto']).optional(),
  monthlyBudgetUsd: z.number().min(0).max(100000).nullable().optional(),
  reportsTo: z.string().max(64).nullable().optional(),
  canDelegate: z.boolean().optional(),
});

export function agentRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');
  const { costly } = limitsFor(svc);
  const admin = mw.workspace('admin');

  const needAi = (ws: string) => {
    svc.usage.assertCanSpend(ws);
    if (!svc.llm.isConfigured(ws)) throw new AppError(503, 'ai_not_configured', 'Add a Gemini API key in Settings → AI so your AI employees can think.');
  };

  r.get('/agent-templates', viewer, (_req, res) => res.json({ templates: svc.agents.templates() }));
  r.get('/agents', viewer, (req, res) => res.json({ agents: svc.agents.list(req.ws!.id) }));
  r.post(
    '/agents',
    admin,
    h(async (req, res) => {
      res.status(201).json({ agent: svc.agents.create(req.ws!.id, parse(AgentBody, req.body), actorOf(req)) });
    }),
  );
  r.get('/agents/:id', viewer, (req, res) => {
    const id = String(req.params.id);
    res.json({ agent: svc.agents.get(req.ws!.id, id), access: svc.agents.listAccess(req.ws!.id, id), memory: svc.agents.listMemory(req.ws!.id, id) });
  });
  r.patch(
    '/agents/:id',
    admin,
    h(async (req, res) => {
      res.json({ agent: svc.agents.update(req.ws!.id, String(req.params.id), parse(AgentBody.partial(), req.body), actorOf(req)) });
    }),
  );
  r.delete('/agents/:id', admin, (req, res) => {
    svc.agents.remove(req.ws!.id, String(req.params.id), actorOf(req));
    svc.automations.pauseDependents(req.ws!.id, 'agent', String(req.params.id));
    res.json({ ok: true });
  });

  /* ------------------------------- app access ------------------------------- */
  r.put(
    '/agents/:id/access/:connectionId',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ allowedActions: z.array(z.string().max(80)).max(100).nullable().optional(), approvalMode: z.enum(['inherit', 'always', 'never']).optional() }), req.body ?? {});
      svc.agents.setAccess(req.ws!.id, String(req.params.id), String(req.params.connectionId), b, actorOf(req));
      res.json({ access: svc.agents.listAccess(req.ws!.id, String(req.params.id)) });
    }),
  );
  r.delete('/agents/:id/access/:connectionId', admin, (req, res) => {
    svc.agents.revokeAccess(req.ws!.id, String(req.params.id), String(req.params.connectionId), actorOf(req));
    res.json({ access: svc.agents.listAccess(req.ws!.id, String(req.params.id)) });
  });

  /* --------------------------------- memory --------------------------------- */
  r.put(
    '/agents/:id/memory',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ key: z.string().trim().min(1).max(120), content: z.string().trim().min(1).max(2000) }), req.body);
      svc.agents.get(req.ws!.id, String(req.params.id));
      svc.agents.remember(req.ws!.id, String(req.params.id), b.key, b.content);
      res.json({ memory: svc.agents.listMemory(req.ws!.id, String(req.params.id)) });
    }),
  );
  r.delete('/agents/:id/memory/:key', member, (req, res) => {
    svc.agents.forget(req.ws!.id, String(req.params.id), String(req.params.key));
    res.json({ memory: svc.agents.listMemory(req.ws!.id, String(req.params.id)) });
  });

  /* --------------------------------- tasks --------------------------------- */
  r.get(
    '/tasks',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ agentId: z.string().max(64).optional(), status: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
      res.json({ tasks: svc.agents.listTasks(req.ws!.id, { ...q, forUserId: req.user!.id }) });
    }),
  );
  r.get('/tasks/:id', viewer, (req, res) => res.json({ task: svc.agents.getTask(req.ws!.id, String(req.params.id), req.user!.id) }));
  r.post('/tasks/:id/cancel', member, (req, res) => {
    svc.agents.cancelTask(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ task: svc.agents.getTask(req.ws!.id, String(req.params.id), req.user!.id) });
  });
  r.post(
    '/agents/:id/tasks',
    member,
    costly,
    h(async (req, res) => {
      needAi(req.ws!.id);
      const b = parse(z.object({ title: z.string().trim().max(200).optional(), instructions: z.string().trim().min(3).max(8000), dryRun: z.boolean().optional() }), req.body);
      const agentId = String(req.params.id);
      const dry = Boolean(b.dryRun);
      const taskId = svc.agents.createTask(req.ws!.id, {
        agentId,
        title: b.title || b.instructions.slice(0, 80),
        instructions: b.instructions,
        source: 'manual',
        userId: req.user!.id,
        context: dry ? { dryRun: true } : undefined,
        enqueue: !dry,
      });
      svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: dry ? 'task.test_started' : 'task.created', target: { type: 'task', id: taskId } });
      // A test run answers right away so people can see what the employee would do.
      if (dry) await svc.agents.executeTask(taskId);
      res.status(dry ? 200 : 202).json({ task: svc.agents.getTask(req.ws!.id, taskId) });
    }),
  );

  /* ---------------------------------- chat ---------------------------------- */
  r.get('/agents/:id/chat', viewer, (req, res) => res.json({ messages: svc.agents.chatHistory(req.ws!.id, String(req.params.id), req.user!.id) }));
  r.post(
    '/agents/:id/chat',
    member,
    costly,
    h(async (req, res) => {
      needAi(req.ws!.id);
      const b = parse(z.object({ text: z.string().trim().min(1).max(4000) }), req.body);
      const out = await svc.agents.chat(req.ws!.id, String(req.params.id), req.user!.id, b.text);
      res.json(out);
    }),
  );
  r.delete('/agents/:id/chat', member, (req, res) => {
    svc.agents.clearChat(req.ws!.id, String(req.params.id), req.user!.id);
    res.json({ ok: true });
  });

  return r;
}
