import { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../lib/errors.ts';
import { camel } from '../../lib/rows.ts';
import type { Services } from '../../container.ts';
import { limitsFor } from '../limits.ts';
import { actorOf, h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Tier = z.enum(['smart', 'balanced', 'economy']);
const AiProvider = z.string().trim().min(1).max(64).regex(/^[a-z0-9_-]+$/i, 'Invalid AI provider ID');
const WorkspaceBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  businessType: z.string().max(80).optional(),
  description: z.string().max(2000).optional(),
  website: z.string().max(300).optional(),
  timezone: z.string().max(80).optional(),
  aiTier: Tier.optional(),
  monthlyBudgetUsd: z.number().min(0).max(100000).optional(),
});

/** /api/workspaces: list + create */
export function workspaceListRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  r.use(mw.requireUser);
  r.get('/', (req, res) => res.json({ workspaces: svc.workspaces.listForUser(req.user!.id) }));
  r.post(
    '/',
    h(async (req, res) => {
      const b = parse(WorkspaceBody, req.body);
      res.status(201).json({ workspace: svc.workspaces.create(req.user!.id, b, actorOf(req)) });
    }),
  );
  return r;
}

/** /api/w/:wid: everything about one workspace */
export function workspaceRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const admin = mw.workspace('admin');
  const owner = mw.workspace('owner');
  const viewer = mw.workspace('viewer');

  r.get(
    '/',
    viewer,
    h(async (req, res) => {
      const id = req.ws!.id;
      const counts = {
        inboxUnread: svc.inbox.unreadCount(id),
        approvalsPending: svc.approvals.pendingCount(id),
        notificationsUnread: svc.notifications.unreadCount(id, req.user!.id),
      };
      res.json({ workspace: svc.workspaces.get(id, req.ws!.role), counts });
    }),
  );

  r.patch(
    '/',
    admin,
    h(async (req, res) => {
      res.json({ workspace: svc.workspaces.update(req.ws!.id, parse(WorkspaceBody, req.body), actorOf(req)) });
    }),
  );

  r.delete(
    '/',
    owner,
    h(async (req, res) => {
      const b = parse(z.object({ confirmName: z.string() }), req.body);
      if (b.confirmName.trim() !== svc.workspaces.row(req.ws!.id).name) throw badRequest('Type the workspace name exactly to confirm.');
      await svc.workspaces.remove(req.ws!.id, actorOf(req));
      res.json({ ok: true });
    }),
  );

  r.post('/pause', admin, (req, res) => res.json({ workspace: svc.workspaces.setPaused(req.ws!.id, true, actorOf(req)) }));
  r.post('/resume', admin, (req, res) => res.json({ workspace: svc.workspaces.setPaused(req.ws!.id, false, actorOf(req)) }));

  r.put(
    '/ai-key',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ key: z.string().max(300).nullable() }), req.body);
      res.json({ workspace: await svc.workspaces.setGeminiKey(req.ws!.id, b.key, actorOf(req)) });
    }),
  );

  r.get(
    '/ai/providers',
    admin,
    h(async (req, res) => {
      res.json(await svc.llm.providerStatus(req.ws!.id));
    }),
  );

  r.get(
    '/ai/models',
    viewer,
    h(async (req, res) => {
      res.json(await svc.llm.modelCatalog(req.ws!.id));
    }),
  );

  r.put(
    '/ai/provider',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ provider: AiProvider.nullable(), model: z.string().trim().max(160).nullable().optional() }), req.body);
      res.json({ workspace: svc.workspaces.setAiProvider(req.ws!.id, b.provider, actorOf(req), b.model) });
    }),
  );

  // Tests every configured provider key. Admin-only and throttled because test requests may incur provider charges.
  const aiTestHits = new Map<string, number[]>();
  r.post(
    '/ai/test',
    admin,
    h(async (req, res) => {
      const id = req.ws!.id;
      const now = Date.now();
      const recent = (aiTestHits.get(id) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= 3) throw badRequest('Wait a minute before testing again.');
      aiTestHits.set(id, [...recent, now]);
      res.json({ result: await svc.llm.diagnose(id) });
    }),
  );

  r.post(
    '/ai/discover',
    admin,
    h(async (req, res) => {
      const id = req.ws!.id;
      const now = Date.now();
      const recent = (aiTestHits.get(id) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= 3) throw badRequest('Wait a minute before scanning models again.');
      aiTestHits.set(id, [...recent, now]);
      res.json({ result: await svc.llm.discoverWorkingModels(id) });
    }),
  );

  // Workspace-level encrypted external & custom API keys
  r.get('/ai/keys', admin, (req, res) => {
    res.json({ keys: svc.llm.listExternalKeys(req.ws!.id) });
  });

  r.post(
    '/ai/keys',
    admin,
    h(async (req, res) => {
      const b = parse(
        z.object({
          providerId: AiProvider.optional(),
          name: z.string().trim().min(1).max(80),
          baseUrl: z.string().trim().min(8).max(300),
          apiKey: z.string().trim().min(4).max(500),
          defaultModel: z.string().trim().max(160).nullable().optional(),
        }),
        req.body,
      );
      const key = svc.llm.addExternalKey(req.ws!.id, b, actorOf(req).id);
      res.status(201).json({ key });
    }),
  );

  r.delete(
    '/ai/keys/:keyId',
    admin,
    (req, res) => {
      svc.llm.removeExternalKey(req.ws!.id, String(req.params.keyId));
      res.json({ ok: true });
    },
  );

  // API Key & Model Playground (supports both saved providers and ad-hoc external keys)
  const PlaygroundBase = {
    providerId: AiProvider.nullable().optional(),
    providerType: z.enum(['openai', 'google']).optional(),
    baseUrl: z.string().trim().max(300).nullable().optional(),
    apiKey: z.string().trim().max(500).nullable().optional(),
    model: z.string().trim().max(160).nullable().optional(),
  };

  const costly = limitsFor(svc).costly;

  r.post(
    '/ai/playground/probe',
    admin,
    costly,
    h(async (req, res) => {
      const b = parse(z.object(PlaygroundBase), req.body);
      res.json({ result: await svc.llm.playgroundProbe(req.ws!.id, b) });
    }),
  );

  r.post(
    '/ai/playground/run',
    admin,
    costly,
    h(async (req, res) => {
      const b = parse(
        z.object({
          ...PlaygroundBase,
          system: z.string().max(2000).nullable().optional(),
          prompt: z.string().trim().min(1).max(8000),
          temperature: z.number().min(0).max(2).optional(),
          maxOutputTokens: z.number().int().min(16).max(4096).optional(),
          json: z.boolean().optional(),
          testTools: z.boolean().optional(),
        }),
        req.body,
      );
      res.json({ result: await svc.llm.playgroundRun(req.ws!.id, b) });
    }),
  );

  /* ------------------------------- home overview ------------------------------- */
  r.get(
    '/overview',
    viewer,
    h(async (req, res) => {
      const id = req.ws!.id;
      const db = svc.db;
      const today = new Date(Date.now() - 24 * 3600_000).toISOString();
      const num = (sql: string, ...a: any[]) => db.get<{ n: number }>(sql, ...a)?.n ?? 0;
      const agents = num('SELECT COUNT(*) AS n FROM agents WHERE workspace_id = ? AND is_manager = 0', id);
      const connections = num('SELECT COUNT(*) AS n FROM connections WHERE workspace_id = ?', id);
      const docs = num('SELECT COUNT(*) AS n FROM knowledge_docs WHERE workspace_id = ?', id);
      const activeAutomations = num(`SELECT COUNT(*) AS n FROM automations WHERE workspace_id = ? AND status = 'active'`, id);
      const channels = num(`SELECT COUNT(*) AS n FROM connections WHERE workspace_id = ? AND provider IN ('instagram','whatsapp','telegram')`, id);
      const aiKey = svc.llm.isConfigured(id);
      res.json({
        setup: [
          { key: 'ai', title: 'Connect your AI', hint: 'Add a Gemini API key so your team can think.', done: aiKey, to: 'settings/ai' },
          { key: 'team', title: 'Hire your first AI employee', hint: 'Pick a role: support, sales, ops…', done: agents > 0, to: 'team' },
          { key: 'knowledge', title: 'Teach them about your business', hint: 'Paste FAQs, prices and policies.', done: docs > 0, to: 'knowledge' },
          { key: 'app', title: 'Connect an app', hint: 'Instagram, WhatsApp, Gmail…', done: connections > 0, to: 'apps' },
          { key: 'automation', title: 'Turn on an automation', hint: 'e.g. AI replies to customer messages.', done: activeAutomations > 0, to: 'automations' },
        ],
        numbers: {
          tasks24h: num('SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND created_at > ?', id, today),
          repliesSent24h: num(`SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ? AND direction = 'out' AND sender = 'agent' AND status = 'sent' AND created_at > ?`, id, today),
          runs24h: num(`SELECT COUNT(*) AS n FROM automation_runs WHERE workspace_id = ? AND mode = 'live' AND created_at > ?`, id, today),
          failedRuns24h: num(`SELECT COUNT(*) AS n FROM automation_runs WHERE workspace_id = ? AND mode = 'live' AND status = 'failed' AND created_at > ?`, id, today),
          channels,
          activeAutomations,
        },
        usage: svc.usage.summary(id),
        pendingApprovals: svc.approvals.list(id, 'pending', 5),
        recentTasks: svc.agents.listTasks(id, { limit: 8, forUserId: req.user!.id }),
        recentConversations: svc.inbox.list(id, { limit: 6 }),
        runs: svc.automations.listRuns(id, { limit: 6 }),
        ai: { configured: aiKey, source: svc.llm.keySource(id) },
      });
    }),
  );

  /* ------------------------ "Your company" hub: one line per area ------------------------ */
  r.get(
    '/company',
    viewer,
    h(async (req, res) => {
      const id = req.ws!.id;
      const db = svc.db;
      const now = new Date().toISOString();
      const week = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
      const num = (sql: string, ...a: any[]) => db.get<{ n: number }>(sql, ...a)?.n ?? 0;
      res.json({
        inboxUnread: svc.inbox.unreadCount(id),
        approvalsPending: svc.approvals.pendingCount(id),
        customers: num('SELECT COUNT(*) AS n FROM people WHERE workspace_id = ?', id),
        bookingsUpcoming: num(`SELECT COUNT(*) AS n FROM bookings WHERE workspace_id = ? AND status = 'booked' AND start_at >= ?`, id, now),
        team: num('SELECT COUNT(*) AS n FROM agents WHERE workspace_id = ? AND is_manager = 0', id),
        calls7d: num('SELECT COUNT(*) AS n FROM voice_calls WHERE workspace_id = ? AND started_at >= ?', id, week),
        missedCalls7d: num(`SELECT COUNT(*) AS n FROM voice_calls WHERE workspace_id = ? AND status = 'missed' AND started_at >= ?`, id, week),
        knowledgeDocs: num('SELECT COUNT(*) AS n FROM knowledge_docs WHERE workspace_id = ?', id),
      });
    }),
  );

  /* ----------------------------------- team ----------------------------------- */
  r.get('/members', viewer, (req, res) => res.json({ members: svc.workspaces.listMembers(req.ws!.id), invites: svc.workspaces.listInvites(req.ws!.id) }));
  r.patch(
    '/members/:uid',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ role: z.enum(['owner', 'admin', 'member', 'viewer']) }), req.body);
      svc.workspaces.changeRole(req.ws!.id, req.ws!.role, String(req.params.uid), b.role, actorOf(req));
      res.json({ members: svc.workspaces.listMembers(req.ws!.id) });
    }),
  );
  r.delete(
    '/members/:uid',
    viewer,
    h(async (req, res) => {
      const target = String(req.params.uid);
      // anyone may leave; removing others needs admin
      if (target !== req.user!.id && !['owner', 'admin'].includes(req.ws!.role)) throw badRequest('Only admins can remove other people.');
      svc.workspaces.removeMember(req.ws!.id, req.ws!.role, target, actorOf(req));
      res.json({ ok: true });
    }),
  );
  r.post(
    '/invites',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ email: z.string().max(200), role: z.enum(['admin', 'member', 'viewer']).default('member') }), req.body);
      const inv = svc.workspaces.invite(req.ws!.id, req.user!.id, b.email, b.role, actorOf(req));
      const link = `${requestBase(req, svc.config).replace(/\/+$/, '')}/invite/${inv.token}`;
      res.status(201).json({ invite: { id: inv.id, email: inv.email, role: inv.role, expiresAt: inv.expiresAt }, link });
    }),
  );
  r.delete('/invites/:id', admin, (req, res) => {
    svc.workspaces.revokeInvite(req.ws!.id, String(req.params.id), actorOf(req));
    res.json({ ok: true });
  });

  /* ------------------------------ notifications etc ------------------------------ */
  r.get('/notifications', viewer, (req, res) => res.json({ notifications: svc.notifications.list(req.ws!.id, req.user!.id, 50).map(camel), unread: svc.notifications.unreadCount(req.ws!.id, req.user!.id) }));
  r.post(
    '/notifications/read',
    viewer,
    h(async (req, res) => {
      const b = parse(z.object({ id: z.string().max(64).optional() }), req.body ?? {});
      svc.notifications.markRead(req.ws!.id, req.user!.id, b.id);
      res.json({ ok: true });
    }),
  );
  r.get(
    '/activity',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional(), prefix: z.string().max(40).optional() }), req.query);
      res.json({ entries: svc.audit.list(req.ws!.id, { limit: q.limit, beforeId: q.before, actionPrefix: q.prefix }) });
    }),
  );
  r.get('/usage', viewer, (req, res) => res.json(svc.usage.summary(req.ws!.id)));

  /* ------------------------------ Razorpay billing & live credits ------------------------------ */
  r.get('/billing', viewer, (req, res) => res.json(svc.billing.summary(req.ws!.id)));

  r.get('/billing/stream', viewer, (req, res) => {
    const id = req.ws!.id;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.flushHeaders?.();
    const initial = svc.usage.creditState(id);
    res.write(`event: credits\ndata: ${JSON.stringify({ ...initial, deltaUsd: 0, kind: 'snapshot', at: new Date().toISOString() })}\n\n`);
    const off = svc.usage.onCreditChange(id, (ev) => {
      res.write(`event: credits\ndata: ${JSON.stringify(ev)}\n\n`);
    });
    const hb = setInterval(() => res.write(': ping\n\n'), 20_000);
    hb.unref?.();
    req.on('close', () => {
      clearInterval(hb);
      off();
    });
  });

  r.post(
    '/billing/razorpay/order',
    admin,
    h(async (req, res) => {
      const b = parse(
        z.object({
          amountInr: z.number().min(10).max(100_000),
          fxRatePerUsd: z.number().positive().max(100_000).optional(),
        }),
        req.body,
      );
      res.status(201).json(await svc.billing.createRazorpayOrder(req.ws!.id, req.user!.id, b, actorOf(req)));
    }),
  );

  r.post(
    '/billing/razorpay/verify',
    admin,
    h(async (req, res) => {
      const b = parse(
        z.object({
          orderId: z.string().min(4).max(80),
          providerPaymentId: z.string().max(100).optional(),
          razorpaySignature: z.string().max(256).optional(),
          testCheckoutToken: z.string().max(256).optional(),
          method: z.string().max(64).optional(),
          simulateFailure: z.boolean().optional(),
          failureReason: z.string().max(200).optional(),
        }),
        req.body,
      );
      res.json(await svc.billing.verifyRazorpayPayment(req.ws!.id, actorOf(req), b));
    }),
  );

  return r;
}
