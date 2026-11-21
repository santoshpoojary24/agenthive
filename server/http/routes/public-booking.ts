import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { tooMany } from '../../lib/errors.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { h, parse } from '../middleware.ts';

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Token = /^[A-Za-z0-9_-]{20,64}$/;

/**
 * What anyone who has the booking link can do: see the services, see the free times, and ask for one. Nothing here can
 * read or change anything else, and nothing here ever returns another customer's details.
 */
export function publicBookingRoutes(svc: Services): Router {
  const r = Router();
  const looks = new RateLimiter(60_000, 120);
  const books = new RateLimiter(3_600_000, svc.config.publicBookingRatePerHour);
  const booksPerLink = new RateLimiter(3_600_000, 80);
  const feeds = new RateLimiter(60_000, 60);
  const limit = (rl: RateLimiter, what: string): RequestHandler => (req, _res, next) => (rl.take(req.ip ?? 'x') ? next() : next(tooMany(`Too many ${what}. Please wait a little and try again.`)));

  // Read-only answers may be fetched from the owner's own website; the data is the same for everyone who has the link.
  r.use((req, res, next) => {
    if (req.method === 'GET') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    next();
  });

  r.get(
    '/booking/:token',
    limit(looks, 'requests'),
    h(async (req, res) => {
      res.json(svc.bookingShare.pageInfo(String(req.params.token)));
    }),
  );

  r.get(
    '/booking/:token/slots',
    limit(looks, 'requests'),
    h(async (req, res) => {
      const q = parse(z.object({ date: Day.optional(), days: z.coerce.number().int().min(1).max(14).default(7), service: z.string().max(60).optional() }), req.query);
      res.json(await svc.bookingShare.slots(String(req.params.token), q));
    }),
  );

  r.post(
    '/booking/:token/book',
    limit(books, 'booking attempts'),
    h(async (req, res) => {
      const token = String(req.params.token);
      const b = parse(
        z.object({
          name: z.string().trim().min(1, 'Please enter your name.').max(120),
          phone: z.string().trim().max(30).nullable().optional(),
          email: z.string().trim().max(200).nullable().optional(),
          service: z.string().trim().max(60).optional(),
          startAt: z.string().min(10).max(40),
          notes: z.string().max(500).optional(),
          /** A box real people never see. Bots fill every box. */
          website: z.string().max(300).optional(),
        }),
        req.body,
      );
      if (Token.test(token) && !booksPerLink.take(token)) throw tooMany('Online booking is very busy right now. Please try again later.');
      if (b.website) {
        // Pretend it worked: telling a bot it was caught only teaches it.
        res.status(201).json({ booking: { service: b.service ?? '', startAt: b.startAt, endAt: b.startAt, when: '' } });
        return;
      }
      res.status(201).json(await svc.bookingShare.book(token, b));
    }),
  );

  r.get(
    '/booking-feed/:key',
    limit(feeds, 'requests'),
    h(async (req, res) => {
      res.json(svc.bookingShare.feed(String(req.params.key)));
    }),
  );
  return r;
}
