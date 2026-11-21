import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { actorOf, h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-11-16');

/** Appointments: the list, free times, and the team's own booking / cancelling. */
export function bookingRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');
  const admin = mw.workspace('admin');

  r.get(
    '/bookings',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ range: z.enum(['upcoming', 'past']).default('upcoming'), limit: z.coerce.number().int().min(1).max(300).default(100) }), req.query);
      const cfg = svc.wsSettings.section(req.ws!.id, 'booking');
      res.json({
        bookings: svc.booking.list(req.ws!.id, q),
        summary: svc.booking.summary(req.ws!.id),
        enabled: cfg.enabled,
        services: cfg.services,
      });
    }),
  );

  r.get(
    '/bookings/slots',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ date: Day.optional(), days: z.coerce.number().int().min(1).max(21).default(1), service: z.string().max(60).optional() }), req.query);
      const out = await svc.booking.slots(req.ws!.id, { service: q.service, fromDate: q.date, days: q.days });
      res.json({ timezone: out.timezone, service: out.service, slots: out.slots, calendarError: out.calendarError ?? null });
    }),
  );

  r.post(
    '/bookings',
    member,
    h(async (req, res) => {
      const b = parse(
        z.object({
          name: z.string().trim().min(1).max(120),
          phone: z.string().trim().max(30).nullable().optional(),
          email: z.string().trim().max(200).nullable().optional(),
          service: z.string().trim().max(60).optional(),
          startAt: z.string().min(10).max(40),
          notes: z.string().max(1000).optional(),
          personId: z.string().max(64).nullable().optional(),
        }),
        req.body,
      );
      const booking = await svc.booking.book(req.ws!.id, { ...b, bookedBy: 'team' }, actorOf(req));
      res.status(201).json({ booking });
    }),
  );

  r.patch(
    '/bookings/:id',
    member,
    h(async (req, res) => {
      const b = parse(z.object({ status: z.enum(['booked', 'completed', 'no_show']).optional(), startAt: z.string().min(10).max(40).optional() }), req.body);
      const id = String(req.params.id);
      let booking = svc.booking.get(req.ws!.id, id);
      if (b.startAt) booking = await svc.booking.reschedule(req.ws!.id, id, b.startAt, actorOf(req));
      if (b.status) booking = svc.booking.setStatus(req.ws!.id, id, b.status, actorOf(req));
      res.json({ booking });
    }),
  );

  r.post(
    '/bookings/:id/cancel',
    member,
    h(async (req, res) => {
      res.json({ booking: await svc.booking.cancel(req.ws!.id, String(req.params.id), actorOf(req)) });
    }),
  );

  /* ----------------------- "Use on your website": links and embed ----------------------- */
  const shareView = (req: import('express').Request) => ({ share: svc.bookingShare.describe(req.ws!.id), baseUrl: requestBase(req, svc.config).replace(/\/+$/, '') });
  r.get('/booking-share', admin, (req, res) => res.json(shareView(req)));
  r.put(
    '/booking-share',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ enabled: z.boolean().optional(), origins: z.array(z.string().max(200)).max(10).optional() }), req.body);
      svc.bookingShare.configure(req.ws!.id, b, actorOf(req));
      res.json(shareView(req));
    }),
  );
  r.post(
    '/booking-share/rotate',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ which: z.enum(['page', 'feed']) }), req.body);
      svc.bookingShare.rotate(req.ws!.id, b.which, actorOf(req));
      res.json(shareView(req));
    }),
  );
  return r;
}
