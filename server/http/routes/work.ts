import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import type { Services } from '../../container.ts';
import { actorOf, h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';
import { limitsFor } from '../limits.ts';

const TemplateParams = z.object({
  connectionId: z.string().max(64).optional(),
  targetConnectionId: z.string().max(64).optional(),
  agentId: z.string().max(64).optional(),
  requireApproval: z.boolean().optional(),
  connections: z.record(z.string().regex(/^[a-z_]{1,24}$/), z.string().max(64)).optional(),
  inputs: z.record(z.string().regex(/^[a-zA-Z_]{1,24}$/), z.string().max(700)).optional(),
});

/** Inbox, approvals, knowledge and automations. */
export function workRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');
  const admin = mw.workspace('admin');

  /* ----------------------------------- inbox ----------------------------------- */
  r.get(
    '/inbox',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ status: z.enum(['open', 'resolved']).optional(), handler: z.enum(['ai', 'human']).optional(), q: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).default(60) }), req.query);
      res.json({ conversations: svc.inbox.list(req.ws!.id, q), unread: svc.inbox.unreadCount(req.ws!.id) });
    }),
  );
  /** One line per connected messaging app: receiving, waiting for a first message, or stuck (and why). */
  r.get('/inbox/channels', viewer, (req, res) => res.json({ channels: svc.connections.channelHealth(req.ws!.id) }));
  r.get('/inbox/:id', viewer, (req, res) => res.json(svc.inbox.get(req.ws!.id, String(req.params.id))));
  r.post('/inbox/:id/read', viewer, (req, res) => {
    svc.inbox.markRead(req.ws!.id, String(req.params.id));
    res.json({ ok: true });
  });
  r.patch(
    '/inbox/:id',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ handler: z.enum(['ai', 'human']).optional(), status: z.enum(['open', 'resolved']).optional() }), req.body);
      const id = String(req.params.id);
      if (b.handler) svc.inbox.setHandler(req.ws!.id, id, b.handler, actorOf(req));
      if (b.status) svc.inbox.setStatus(req.ws!.id, id, b.status);
      res.json(svc.inbox.get(req.ws!.id, id));
    }),
  );
  /** A person answers a customer directly. This also stops the AI from replying in that thread. */
  r.post(
    '/inbox/:id/reply',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ text: z.string().trim().min(1).max(4000), draftId: z.string().max(64).optional() }), req.body);
      const id = String(req.params.id);
      svc.inbox.get(req.ws!.id, id);
      svc.inbox.setHandler(req.ws!.id, id, 'human', actorOf(req));
      await svc.inbox.sendReply(req.ws!.id, id, b.text, { type: 'human', id: req.user!.id, name: req.user!.name }, null, { draftId: b.draftId });
      res.json(svc.inbox.get(req.ws!.id, id));
    }),
  );

  /** Sends a "Not delivered" reply again (the same message, so the thread shows no duplicate). */
  r.post(
    '/inbox/:id/messages/:messageId/resend',
    member,
    h(async (req, res) => {
      const id = String(req.params.id);
      svc.inbox.get(req.ws!.id, id);
      await svc.inbox.resendFailed(req.ws!.id, id, String(req.params.messageId), { type: 'human', id: req.user!.id, name: req.user!.name });
      res.json(svc.inbox.get(req.ws!.id, id));
    }),
  );

  /* --------------------------------- approvals --------------------------------- */
  r.get(
    '/approvals',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'expired']).optional() }), req.query);
      res.json({ approvals: svc.approvals.list(req.ws!.id, q.status), pending: svc.approvals.pendingCount(req.ws!.id) });
    }),
  );
  r.post(
    '/approvals/:id/decide',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().max(2000).optional() }), req.body);
      const out = await svc.approvals.decide(req.ws!.id, String(req.params.id), b.decision, actorOf(req), b.note);
      res.json({ approval: out });
    }),
  );

  /* --------------------------------- knowledge --------------------------------- */
  r.get('/knowledge', viewer, (req, res) => res.json({ docs: svc.knowledge.list(req.ws!.id), stats: svc.knowledge.stats(req.ws!.id) }));
  r.get('/knowledge/search', viewer, h(async (req, res) => {
    const q = parse(z.object({ q: z.string().trim().min(1).max(300) }), req.query);
    res.json({ hits: await svc.knowledge.search(req.ws!.id, q.q, { topK: 6 }) });
  }));
  r.get('/knowledge/:id', viewer, (req, res) => {
    const d = svc.knowledge.get(req.ws!.id, String(req.params.id));
    res.json({ doc: { id: d.id, name: d.name, source: d.source, sourceUrl: d.source_url, content: String(d.content).slice(0, 60000), charCount: d.char_count, createdAt: d.created_at } });
  });
  r.post(
    '/knowledge',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ name: z.string().trim().min(1).max(200), content: z.string().min(3).max(400_000), source: z.enum(['text', 'upload']).default('text') }), req.body);
      const out = await svc.knowledge.addText(req.ws!.id, { name: b.name, content: b.content, source: b.source, userId: req.user!.id });
      svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: 'knowledge.added', target: { type: 'doc', id: out.id }, detail: { name: b.name } });
      res.status(201).json(out);
    }),
  );
  r.post(
    '/knowledge/url',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ url: z.string().trim().max(500) }), req.body);
      const out = await svc.knowledge.addUrl(req.ws!.id, b.url, req.user!.id);
      svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: 'knowledge.added', target: { type: 'doc', id: out.id }, detail: { url: b.url } });
      res.status(201).json(out);
    }),
  );
  r.put(
    '/knowledge/:id',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ name: z.string().trim().min(1).max(200).optional(), content: z.string().min(3).max(400_000).optional() }), req.body);
      const out = await svc.knowledge.update(req.ws!.id, String(req.params.id), b);
      svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: 'knowledge.edited', target: { type: 'doc', id: out.id } });
      res.json(out);
    }),
  );
  r.delete('/knowledge/:id', member, (req, res) => {
    svc.knowledge.remove(req.ws!.id, String(req.params.id));
    svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: 'knowledge.removed', target: { type: 'doc', id: String(req.params.id) } });
    res.json({ ok: true });
  });

  /* -------------------------------- automations -------------------------------- */
  r.get('/automation-catalog', viewer, (_req, res) => res.json(svc.automations.catalog()));
  r.get('/automations', viewer, (req, res) => res.json({ automations: svc.automations.list(req.ws!.id), stats: svc.automations.stats(req.ws!.id) }));
  r.post(
    '/automations',
    admin,
    h(async (req, res) => {
      const b = parse(
        z.object({
          name: z.string().trim().max(120).optional(),
          description: z.string().max(1000).optional(),
          graph: z.unknown().optional(),
          template: z.object({ key: z.string().max(60), params: TemplateParams.optional() }).optional(),
          activate: z.boolean().optional(),
        }),
        req.body ?? {},
      );
      const created = svc.automations.create(req.ws!.id, req.user!.id, b, actorOf(req));
      const out = b.activate ? svc.automations.setStatus(req.ws!.id, created.id, 'active', actorOf(req), requestBase(req, svc.config)) : created;
      res.status(201).json({ automation: out });
    }),
  );
  r.get('/automations/:id', viewer, (req, res) => {
    const automation: any = svc.automations.get(req.ws!.id, String(req.params.id), requestBase(req, svc.config));
    // The webhook address is a key: whoever has it can start the automation. People who can only look do not get it,
    // and neither does an editor connection (a token that leaks from a laptop should not be able to start anything).
    if ((req.ws!.role === 'viewer' || req.apiToken) && automation.webhook) automation.webhook = { url: '', requiresSecret: automation.webhook.requiresSecret };
    res.json({ automation });
  });
  r.patch(
    '/automations/:id',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ name: z.string().max(120).optional(), description: z.string().max(1000).optional(), graph: z.unknown().optional() }), req.body);
      res.json({ automation: svc.automations.update(req.ws!.id, String(req.params.id), b, actorOf(req)) });
    }),
  );
  r.delete('/automations/:id', admin, (req, res) => {
    svc.automations.remove(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ ok: true });
  });
  r.post(
    '/automations/:id/status',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ status: z.enum(['active', 'paused', 'draft']) }), req.body);
      res.json({ automation: svc.automations.setStatus(req.ws!.id, String(req.params.id), b.status, actorOf(req), requestBase(req, svc.config)) });
    }),
  );
  r.post(
    '/automations/:id/run',
    member,
    limitsFor(svc).costly,
    h(async (req, res) => {
      const b = parse(z.object({ mode: z.enum(['live', 'test']).default('test'), payload: z.unknown().optional(), graph: z.unknown().optional() }), req.body ?? {});
      if (b.mode === 'live' && req.ws!.role === 'viewer') throw new AppError(403, 'forbidden', 'Viewers cannot run automations.');
      // A workflow someone typed in just now (rather than the saved one) can touch connected apps even in a test run, so
      // only people who are allowed to build workflows may run one.
      if (b.graph !== undefined && req.ws!.role !== 'admin' && req.ws!.role !== 'owner') throw new AppError(403, 'forbidden', 'Only admins can try out a workflow that is not saved yet.');
      if (!svc.llm.isConfigured(req.ws!.id) && JSON.stringify(b.graph ?? svc.automations.get(req.ws!.id, String(req.params.id)).graph).includes('action.agent')) {
        throw new AppError(503, 'ai_not_configured', 'Add a Gemini API key in Settings → AI first: this workflow uses an AI employee.');
      }
      const out = svc.automations.runNow(req.ws!.id, String(req.params.id), b, actorOf(req));
      // wait briefly so quick runs return their result immediately
      const run = await svc.engine.waitForRun(out.runId, 2500);
      res.status(202).json({ runId: out.runId, status: run?.status ?? 'queued' });
    }),
  );
  r.post(
    '/automations/:id/webhook/rotate',
    admin,
    h(async (req, res) => res.json({ automation: svc.automations.rotateWebhook(req.ws!.id, String(req.params.id), actorOf(req), requestBase(req, svc.config)) })),
  );
  r.post(
    '/automations/:id/webhook/secret',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ enabled: z.boolean() }), req.body);
      const out = svc.automations.setWebhookSecret(req.ws!.id, String(req.params.id), b.enabled, actorOf(req));
      res.json({ secret: out.secret, automation: svc.automations.get(req.ws!.id, String(req.params.id), requestBase(req, svc.config)) });
    }),
  );

  r.get(
    '/runs',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ automationId: z.string().max(64).optional(), status: z.string().max(20).optional(), before: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
      res.json({ runs: svc.automations.listRuns(req.ws!.id, q) });
    }),
  );
  r.get('/runs/:id', viewer, (req, res) => res.json({ run: svc.automations.getRun(req.ws!.id, String(req.params.id)) }));
  r.post('/runs/:id/cancel', member, (req, res) => {
    svc.automations.cancelRun(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ run: svc.automations.getRun(req.ws!.id, String(req.params.id)) });
  });

  return r;
}
