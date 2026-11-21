import express, { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';
import type { TapView } from '../../services/alerts.ts';

/** The signed-in person's own phone link: set up, test and remove. */
export function alertRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const member = mw.workspace('member');

  r.get('/phone-alerts', member, (req, res) => res.json(svc.alerts.status(req.ws!.id, req.user!.id)));
  r.post(
    '/phone-alerts/code',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ connectionId: z.string().max(64).optional() }), req.body ?? {});
      res.status(201).json(svc.alerts.createCode(req.ws!.id, req.user!.id, b.connectionId));
    }),
  );
  r.post(
    '/phone-alerts/test',
    member,
    h(async (req, res) => {
      await svc.alerts.sendTest(req.ws!.id, req.user!.id);
      res.json({ ok: true });
    }),
  );
  r.delete(
    '/phone-alerts',
    member,
    h(async (req, res) => {
      svc.alerts.unlink(req.ws!.id, req.user!.id);
      res.json({ ok: true });
    }),
  );
  return r;
}

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const CSS = `
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--ink:#1c1b19;--muted:#6b6862;--line:#e3e0da;--ok:#15803d;--no:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1d1b;--ink:#f1efe9;--muted:#a19d94;--line:#34322e;--ok:#4ade80;--no:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:30rem;margin:0 auto;padding:1.25rem 1rem 3rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:1.25rem}
.biz{margin:0 0 .25rem;color:var(--muted);font-size:.875rem}h1{margin:0 0 .75rem;font-size:1.35rem;line-height:1.25}
.title{margin:0 0 .5rem;font-weight:600}.summary{margin:0 0 1rem;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted)}
.row{display:flex;gap:.75rem;margin-top:1.25rem}.row button{flex:1;min-height:3.25rem;border-radius:12px;border:1px solid var(--line);font:inherit;font-weight:600;cursor:pointer;background:var(--card);color:var(--ink)}
.row .ok{background:var(--ok);border-color:var(--ok);color:#fff}.row .no{color:var(--no);border-color:var(--no)}
.small{margin:1rem 0 0;color:var(--muted);font-size:.8125rem}.state{font-size:1.1rem}
`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><div class="card">${body}</div></main></body></html>`;
}

function render(view: TapView, token: string): { status: number; html: string } {
  switch (view.state) {
    case 'invalid':
      return { status: 404, html: page('Link not found', `<h1>This link is not valid</h1><p class="small">It may have been mistyped, or your phone was unlinked. Open AgentHive on your computer to decide.</p>`) };
    case 'expired':
      return { status: 410, html: page('Link expired', `<h1>This link has expired</h1><p class="small">Links stop working after a day. Open AgentHive to approve or reject this request.</p>`) };
    case 'used':
      return { status: 410, html: page('Link already used', `<h1>This link was already used</h1><p class="small">Each link works once. Open AgentHive to see what happened.</p>`) };
    case 'decided':
      return { status: 200, html: page('Already decided', `<p class="biz">${esc(view.businessName)}</p><h1>Already ${esc(view.decision)}</h1><p class="title">${esc(view.title)}</p><p class="small">Nothing more to do.</p>`) };
    case 'open':
      return {
        status: 200,
        html: page(
          'Needs your OK',
          `<p class="biz">${esc(view.businessName)}</p><h1>${esc(view.agentName ? `${view.agentName} needs your OK` : 'Your AI team needs your OK')}</h1>` +
            `<p class="title">${esc(view.title)}</p>${view.summary ? `<p class="summary">${esc(view.summary)}</p>` : ''}` +
            `<form method="post" action="/a/${esc(encodeURIComponent(token))}/decide"><div class="row"><button class="no" type="submit" name="decision" value="rejected">Reject</button><button class="ok" type="submit" name="decision" value="approved">Approve</button></div></form>` +
            `<p class="small">Nothing happens until you press a button. This link works once.</p>`,
        ),
      };
  }
}

/**
 * The public one-tap page. Opening it never changes anything (chat apps pre-fetch links); only a button press does.
 * The token in the address is the only credential, so the page is never cached, never indexed and never leaks it in a Referer.
 */
export function tapRoutes(svc: Services): Router {
  const r = Router();
  const limiter = new RateLimiter(600_000, 60);
  const plain = (res: Response, status: number, html: string) => {
    res
      .status(status)
      .set({
        'Cache-Control': 'no-store, max-age=0',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      })
      .type('html')
      .send(html);
  };
  const guard = (req: Request, res: Response): boolean => {
    if (!limiter.take(req.ip || 'unknown')) {
      plain(res, 429, page('Slow down', '<h1>Too many tries</h1><p class="small">Please wait a few minutes and try again.</p>'));
      return false;
    }
    return true;
  };

  r.get('/:token', (req, res) => {
    if (!guard(req, res)) return;
    const token = String(req.params.token ?? '');
    const out = render(svc.alerts.view(token), token);
    plain(res, out.status, out.html);
  });

  r.post(
    '/:token/decide',
    express.urlencoded({ extended: false, limit: '2kb' }),
    h(async (req, res) => {
      if (!guard(req, res)) return;
      if (req.headers['sec-fetch-site'] === 'cross-site') return void plain(res, 403, page('Not allowed', '<h1>Not allowed</h1>'));
      const token = String(req.params.token ?? '');
      const decision = req.body?.decision === 'approved' ? 'approved' : req.body?.decision === 'rejected' ? 'rejected' : null;
      if (!decision) return void plain(res, 400, page('Choose one', '<h1>Choose Approve or Reject</h1>'));
      const out = await svc.alerts.decide(token, decision);
      plain(
        res,
        out.ok ? 200 : 410,
        page(out.ok ? 'Done' : 'Not done', `<p class="state">${out.ok ? (decision === 'approved' ? '✓ ' : '✕ ') : ''}${esc(out.message)}</p><p class="small">You can close this page.</p>`),
      );
    }),
  );
  return r;
}
