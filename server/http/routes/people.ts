import { Router } from 'express';
import { badRequest } from '../../lib/errors.ts';
import { z } from 'zod';
import type { Services } from '../../container.ts';
import { actorOf, h, parse } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Time = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, for example 09:30');
const Hours = z.object({ open: Time, close: Time }).nullable();
/** A phone number with the country code. Spaces, dashes and brackets are tidied away. */
const Phone = z.string().trim().max(30);
const E164 = z
  .string()
  .trim()
  .max(30)
  .transform((v) => v.replace(/[\s()-]/g, ''))
  .refine((v) => /^\+[1-9]\d{7,14}$/.test(v), 'Write the number with the country code, like +919876543210.');

const SettingsPatch = z.object({
  routing: z.object({ slaMinutes: z.number().int().min(1).max(1440), aiResumeHours: z.number().int().min(0).max(720) }).partial().optional(),
  copilot: z.object({ autoSuggest: z.boolean() }).partial().optional(),
  followups: z.object({ enabled: z.boolean(), afterHours: z.number().min(1).max(23), max: z.number().int().min(1).max(3), agentId: z.string().max(64).nullable() }).partial().optional(),
  booking: z
    .object({
      enabled: z.boolean(),
      hours: z.object({ mon: Hours, tue: Hours, wed: Hours, thu: Hours, fri: Hours, sat: Hours, sun: Hours }),
      slotMinutes: z.number().int().min(10).max(240),
      bufferMinutes: z.number().int().min(0).max(120),
      services: z.array(z.object({ name: z.string().trim().min(1).max(60), minutes: z.number().int().min(10).max(480) })).min(1).max(20),
      reminderHours: z.number().min(0).max(72),
      calendarConnectionId: z.string().max(64).nullable(),
    })
    .partial()
    .optional(),
  handoff: z.object({ phones: z.array(z.object({ name: z.string().trim().min(1).max(60), number: E164 })).max(5) }).partial().optional(),
  recap: z
    .object({
      email: z.string().trim().max(200).refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'That does not look like an email address.'),
      whatsapp: z
        .string()
        .trim()
        .max(30)
        .transform((v) => v.replace(/[\s()+-]/g, ''))
        .refine((v) => v === '' || /^[1-9]\d{7,14}$/.test(v), 'Write the WhatsApp number with the country code, like +919876543210.'),
    })
    .partial()
    .optional(),
  calls: z.object({ quietStart: Time, quietEnd: Time }).partial().optional(),
  brand: z.object({ name: z.string().trim().max(40), color: z.string().regex(/^(#[0-9a-fA-F]{6})?$/, 'Use a colour like #4f46e5') }).partial().optional(),
});

/** Customer profiles ("People") and the workspace-wide feature switches. */
export function peopleRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');
  const admin = mw.workspace('admin');

  r.get(
    '/people',
    viewer,
    h(async (req, res) => {
      const q = parse(z.object({ q: z.string().max(100).optional(), tag: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(300).default(100) }), req.query);
      res.json({ people: svc.people.list(req.ws!.id, q) });
    }),
  );
  r.get('/people/suggestions', viewer, (req, res) => res.json({ suggestions: svc.people.suggestMerges(req.ws!.id) }));
  r.get('/people/:id', viewer, (req, res) => res.json(svc.people.get(req.ws!.id, String(req.params.id))));
  r.patch(
    '/people/:id',
    member,
    h(async (req, res) => {
      const b = parse(
        z.object({
          name: z.string().trim().min(1).max(120).optional(),
          phone: Phone.nullable().optional(),
          email: z.string().trim().max(200).nullable().optional(),
          notes: z.string().max(4000).optional(),
          tags: z.array(z.string().max(30)).max(20).optional(),
          vip: z.boolean().optional(),
          doNotContact: z.boolean().optional(),
        }),
        req.body,
      );
      res.json(svc.people.update(req.ws!.id, String(req.params.id), b, actorOf(req)));
    }),
  );
  r.post(
    '/people/:id/merge',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ fromId: z.string().min(1).max(64) }), req.body);
      res.json(svc.people.merge(req.ws!.id, String(req.params.id), b.fromId, actorOf(req)));
    }),
  );

  r.get('/settings/features', viewer, (req, res) => res.json(svc.wsSettings.get(req.ws!.id)));
  r.put(
    '/settings/features',
    admin,
    h(async (req, res) => {
      const patch = parse(SettingsPatch, req.body);
      // an agent chosen for follow-ups must belong to this workspace
      if (patch.followups?.agentId) {
        try {
          svc.agents.row(req.ws!.id, patch.followups.agentId);
        } catch {
          throw badRequest('That employee does not exist in this workspace.');
        }
      }
      // a calendar chosen for bookings must be this workspace's own Google Calendar
      if (patch.booking?.calendarConnectionId) {
        const c = svc.connections.rowById(patch.booking.calendarConnectionId);
        if (!c || c.workspace_id !== req.ws!.id || c.provider !== 'calendar') throw badRequest('Pick one of your connected Google Calendars.');
      }
      const saved = svc.wsSettings.patch(req.ws!.id, patch as any);
      svc.audit.log({ workspaceId: req.ws!.id, actor: actorOf(req), action: 'settings.features_changed', detail: { sections: Object.keys(patch) } });
      res.json(saved);
    }),
  );
  return r;
}
