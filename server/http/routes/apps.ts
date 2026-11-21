import { Router } from 'express';
import { z } from 'zod';
import { AppError, errMessage } from '../../lib/errors.ts';
import { getConnector } from '../../connectors/registry.ts';
import type { Services } from '../../container.ts';
import { actorOf, h, oauthCookieName, parse, requestBase, setCookie } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

export function appRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const admin = mw.workspace('admin');

  /** Catalog + what is connected + which AI employees can use each connection. */
  r.get('/apps', viewer, (req, res) => {
    const ws = req.ws!.id;
    const connections = svc.connections.list(ws).map((c) => ({ ...c, agents: svc.agents.accessForConnection(ws, c.id).map((a) => a.agentId) }));
    res.json({ catalog: svc.connections.catalog(), connections });
  });

  /** Start one-click sign-in. The browser then opens `url`. */
  r.post(
    '/apps/:provider/oauth',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ returnTo: z.string().max(300).optional() }), req.body ?? {});
      const { url, state } = svc.oauth.startConnect({
        provider: String(req.params.provider),
        workspaceId: req.ws!.id,
        userId: req.user!.id,
        returnTo: b.returnTo ?? `/w/${req.ws!.id}/apps`,
        requestBase: requestBase(req, svc.config),
      });
      setCookie(res, svc.config, oauthCookieName(svc.config), state, { maxAgeSec: 600, path: '/api/oauth' });
      res.json({ url });
    }),
  );

  /** Connect by pasting credentials (fallback when one-click is not available). */
  r.post(
    '/apps/:provider/token',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ fields: z.record(z.string(), z.string().max(4000)) }), req.body);
      const out = await svc.connections.connectWithToken(req.ws!.id, req.user!.id, String(req.params.provider), b.fields, actorOf(req));
      res.status(201).json(out);
    }),
  );

  r.delete(
    '/apps/:id',
    admin,
    h(async (req, res) => {
      const id = String(req.params.id);
      await svc.connections.disconnect(req.ws!.id, id, actorOf(req));
      const paused = svc.automations.pauseDependents(req.ws!.id, 'connection', id);
      res.json({ ok: true, pausedAutomations: paused });
    }),
  );

  /** Decide exactly which AI employees may use this app. */
  r.put(
    '/apps/:id/agents',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ agentIds: z.array(z.string().max(64)).max(100) }), req.body);
      svc.agents.setConnectionAgents(req.ws!.id, String(req.params.id), b.agentIds, actorOf(req));
      res.json({ agents: svc.agents.accessForConnection(req.ws!.id, String(req.params.id)) });
    }),
  );
  r.get('/apps/:id/access', viewer, (req, res) => res.json({ agents: svc.agents.accessForConnection(req.ws!.id, String(req.params.id)) }));

  /** Quick health check: runs the first harmless read action. */
  r.post(
    '/apps/:id/check',
    admin,
    h(async (req, res) => {
      const conn = svc.connections.row(req.ws!.id, String(req.params.id));
      const def = getConnector(conn.provider);
      if (def?.diagnose) {
        const d = await svc.connections.diagnose(req.ws!.id, conn.id);
        return res.json({ ok: d.ok, checked: true, note: d.note, steps: d.steps });
      }
      const probe = def?.actions.find((a) => a.risk === 'read' && !(a.params.required ?? []).length);
      if (!probe) return res.json({ ok: true, checked: false, note: 'Connected. This app has no quick test, but it will tell you if anything is wrong when it is used.' });
      try {
        await svc.connections.runAction(conn.id, probe.key, {});
        res.json({ ok: true, checked: true, note: `Working: “${probe.title}” succeeded.` });
      } catch (e) {
        res.json({ ok: false, checked: true, note: e instanceof AppError ? e.message : errMessage(e) });
      }
    }),
  );

  return r;
}
