import type { RequestHandler } from 'express';
import type { Services } from '../container.ts';
import { RateLimiter } from '../lib/rate-limit.ts';
import { tooMany } from '../lib/errors.ts';

const shared = new WeakMap<Services, { costly: RequestHandler; api: RequestHandler }>();

/**
 * Two safety valves, one set per server:
 *  - `costly` guards every request that makes the AI model (and so a bill) run: chatting with an employee, test runs,
 *    the Assistant, practice, copilot drafts, running an automation. A busy person never reaches these numbers, but a
 *    stolen session or a runaway script is stopped long before the month's budget is.
 *  - `api` is a very high ceiling on everything else, to blunt floods and scraping.
 * Both must run after sign-in so the person (not only the address) is what gets counted.
 */
export function limitsFor(svc: Services) {
  let l = shared.get(svc);
  if (l) return l;
  const perUser = new RateLimiter(10 * 60_000, 60);
  const perWorkspace = new RateLimiter(10 * 60_000, 300);
  const costly: RequestHandler = (req, _res, next) => {
    const who = req.user?.id ?? req.ip ?? 'x';
    if (!perUser.take(who)) return next(tooMany('You are doing that very quickly. Wait a minute and try again. This protects your AI budget.'));
    if (req.ws && !perWorkspace.take(req.ws.id)) return next(tooMany('Your team has made a lot of AI requests in the last few minutes. Wait a little and try again.'));
    next();
  };
  const everything = new RateLimiter(60_000, 1500);
  const api: RequestHandler = (req, _res, next) => (everything.take(req.user?.id ?? req.ip ?? 'x') ? next() : next(tooMany('Too many requests. Please slow down.')));
  l = { costly, api };
  shared.set(svc, l);
  return l;
}
