import express, { Router } from 'express';
import { z } from 'zod';
import { parseJson } from '../../db/index.ts';
import { AppError, badRequest, errMessage, notFound } from '../../lib/errors.ts';
import { safeEqual } from '../../lib/crypto.ts';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { maskPath } from '../../lib/logger.ts';
import { addressProblem } from '../../services/connections.ts';
import type { Services } from '../../container.ts';
import { dialTwiml, sayTwiml, socketBase, streamTwiml, verifyTwilioSignature, whisperTwiml, type LineStyle, type SipReply } from '../../voice/phone.ts';
import { LANGUAGES, VOICES } from '../../voice/voices.ts';
import { actorOf, h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const SettingsBody = z.object({
  enabled: z.boolean().optional(),
  voice: z.string().max(40).optional(),
  languageCode: z.string().max(12).nullable().optional(),
  greeting: z.string().max(500).optional(),
  maxMinutes: z.number().int().min(1).max(60).optional(),
});

/** Signed-in routes: settings, the Talk button, call history, phone lines. */
export function voiceRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router({ mergeParams: true });
  const viewer = mw.workspace('viewer');
  const member = mw.workspace('member');
  const admin = mw.workspace('admin');

  r.get(
    '/voice/overview',
    viewer,
    h(async (req, res) => {
      const ws = req.ws!.id;
      const agents = svc.agents.list(ws).map((a: any) => {
        const s = svc.voice.settings(ws, a.id);
        return { id: a.id, name: a.name, title: a.title, avatarColor: a.avatarColor, status: a.status, enabled: s.enabled, voice: s.voice };
      });
      res.json({
        aiReady: svc.llm.isConfigured(ws),
        addressProblem: addressProblem(svc.config.appUrl),
        liveModel: svc.config.gemini.liveModel,
        voices: VOICES,
        languages: LANGUAGES,
        lines: svc.voice.lines(ws),
        agents,
      });
    }),
  );

  r.get('/agents/:id/voice', viewer, (req, res) => res.json({ settings: svc.voice.settings(req.ws!.id, String(req.params.id)) }));
  r.put(
    '/agents/:id/voice',
    admin,
    h(async (req, res) => {
      const b = parse(SettingsBody, req.body ?? {});
      res.json({ settings: svc.voice.saveSettings(req.ws!.id, String(req.params.id), b, actorOf(req)) });
    }),
  );

  /** The Talk button: a call from this browser to the AI employee, for testing and for team members who prefer to speak. */
  r.post(
    '/agents/:id/voice/ticket',
    member,
    h(async (req, res) => {
      const call = svc.voice.prepare({ workspaceId: req.ws!.id, agentId: String(req.params.id), channel: 'web', direction: 'inbound', userId: req.user!.id });
      res.status(201).json({ callId: call.id, path: `/voice/stream/web?ticket=${encodeURIComponent(call.ticket)}`, maxMinutes: svc.voice.settings(req.ws!.id, String(req.params.id)).maxMinutes });
    }),
  );

  r.get('/voice/calls', viewer, (req, res) => {
    const q = req.query;
    res.json({ calls: svc.voice.list(req.ws!.id, { limit: Number(q.limit) || 50, agentId: q.agentId ? String(q.agentId) : undefined, channel: q.channel ? String(q.channel) : undefined }) });
  });
  r.get('/voice/calls/:id', viewer, (req, res) => res.json({ call: svc.voice.get(req.ws!.id, String(req.params.id)) }));
  r.post('/voice/calls/:id/hangup', admin, (req, res) => {
    const ok = svc.voice.hangUp(req.ws!.id, String(req.params.id));
    if (!ok) throw notFound('Live call');
    res.json({ ok: true });
  });

  r.put(
    '/voice/lines/:id',
    admin,
    h(async (req, res) => {
      const b = parse(z.object({ agentId: z.string().max(64).nullable() }), req.body ?? {});
      svc.voice.assignLine(req.ws!.id, String(req.params.id), b.agentId, actorOf(req));
      res.json({ lines: svc.voice.lines(req.ws!.id) });
    }),
  );

  /** The address to paste into the phone provider. For voice lines it contains a secret, so only admins see it. */
  r.get('/voice/lines/:id/setup', admin, (req, res) => {
    const row = svc.connections.row(req.ws!.id, String(req.params.id));
    if (row.provider !== 'twilio' && row.provider !== 'voiceline') throw badRequest('That app is not a phone line.');
    const base = requestBase(req, svc.config).replace(/\/+$/, '');
    const creds = svc.connections.credentials(row);
    const meta = svc.connections.meta(row);
    const url = row.provider === 'twilio' ? `${base}/voice/in/${row.id}` : `${base}/voice/in/${row.id}/${creds.accessToken}`;
    res.json({
      provider: row.provider,
      url,
      method: 'POST',
      style: meta.style ?? 'twilio',
      automatic: Boolean(meta.voiceWebhookSet),
      addressProblem: addressProblem(svc.config.appUrl),
    });
  });

  /** Calls a person back. Always started by a signed-in admin, never by the AI on its own, and rate limited. */
  r.post(
    '/voice/lines/:id/call',
    admin,
    h(async (req, res) => {
      const ws = req.ws!.id;
      const b = parse(z.object({ to: z.string().trim().max(24), agentId: z.string().max(64).optional(), purpose: z.string().trim().max(500).optional() }), req.body ?? {});
      const out = await svc.outbound.place({ workspaceId: ws, source: 'manual', lineId: String(req.params.id), to: b.to, agentId: b.agentId, purpose: b.purpose, userId: req.user!.id, actor: actorOf(req) });
      res.status(202).json({ callId: out.callId });
    }),
  );

  return r;
}

/** Called by the phone provider, not by people: it must prove who it is (Twilio's signature, or the secret in a voice line's address). */
export function voicePublicRoutes(svc: Services): Router {
  const r = Router();
  r.use(express.urlencoded({ extended: false, limit: '64kb' }));
  r.use(express.json({ limit: '16kb' })); // the self-hosted SIP gateway asks in JSON
  const limiter = new RateLimiter(60_000, 240);
  r.use((req, res, next) => (limiter.take(req.ip || 'x') ? next() : res.status(429).type('text/plain').send('Too many requests')));
  const xml = (res: express.Response, body: string) => res.type('text/xml').send(body);
  const publicBase = (req: express.Request) => requestBase(req, svc.config).replace(/\/+$/, '');
  const log = svc.log.child({ c: 'voice' });

  const lineFor = (req: express.Request) => {
    const row = svc.connections.rowById(String(req.params.connectionId ?? ''));
    if (!row || (row.provider !== 'twilio' && row.provider !== 'voiceline')) return null;
    const creds = svc.connections.credentials(row);
    const ok =
      row.provider === 'twilio'
        ? verifyTwilioSignature(creds.accessToken, `${publicBase(req)}${req.originalUrl}`, (req.body ?? {}) as Record<string, unknown>, String(req.headers['x-twilio-signature'] ?? '') || undefined)
        : safeEqual(String(req.params.secret ?? ''), creds.accessToken);
    return ok ? row : null;
  };

  r.post(
    '/in/:connectionId/:secret?',
    h(async (req, res) => {
      const row = lineFor(req);
      if (!row) {
        log.warn('call webhook refused', { path: maskPath(req.originalUrl) });
        return void res.status(403).type('text/plain').send('Forbidden');
      }
      const meta = svc.connections.meta(row);
      const sip = row.provider === 'voiceline' && meta.style === 'sip';
      const style: LineStyle = row.provider === 'voiceline' && meta.style === 'telnyx' ? 'telnyx' : 'twilio';
      const channel = meta.callChannel === 'whatsapp' ? 'whatsapp' : 'phone';
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Phone companies send From / To / CallSid; our SIP gateway sends from / to / callId. Text only, and short.
      const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
      const from = text(body.From) ?? text(body.Caller) ?? text(body.from);
      const to = text(body.To) ?? text(body.Called) ?? text(body.to);
      const externalId = text(body.CallSid) ?? text(body.CallControlId) ?? text(body.call_control_id) ?? text(body.callId);
      const agentId = (meta.voiceAgentId as string | undefined) ?? null;
      const reply = (twiml: string, sipReply: SipReply) => (sip ? res.json(sipReply) : xml(res, twiml));
      const missed = (reason: string, say: string, code: 480 | 486 = 480) => {
        svc.voice.recordMissed({ workspaceId: row.workspace_id, agentId, connectionId: row.id, channel, from, to, externalId, reason });
        return reply(sayTwiml(say), { action: 'reject', code, reason: say });
      };
      if (!agentId) return missed('No AI employee is chosen for this line. Open Team → an employee → Voice and choose it.', 'Sorry, this line is not set up to take calls yet. Goodbye.');
      try {
        const call = svc.voice.prepare({ workspaceId: row.workspace_id, agentId, channel, direction: 'inbound', connectionId: row.id, from, to, externalId });
        const url = `${socketBase(publicBase(req))}/voice/stream/phone?ticket=${encodeURIComponent(call.ticket)}`;
        reply(streamTwiml(url, style), { action: 'stream', url, callId: call.id });
      } catch (e) {
        log.warn('call not answered', { error: errMessage(e) });
        missed(errMessage(e), 'Sorry, we cannot take your call right now. Please try again a little later.', e instanceof AppError && e.code === 'voice_busy' ? 486 : 480);
      }
    }),
  );

  /** Twilio asks for instructions when a call we placed is answered. */
  r.post(
    '/out/:callId',
    h(async (req, res) => {
      const call = svc.db.get<{ id: string; connection_id: string | null; direction: string }>('SELECT id, connection_id, direction FROM voice_calls WHERE id = ?', String(req.params.callId));
      req.params.connectionId = call?.connection_id ?? '';
      const row = call && call.direction === 'outbound' ? lineFor(req) : null;
      if (!call || !row) return void res.status(403).type('text/plain').send('Forbidden');
      const ticket = svc.voice.ticketFor(call.id);
      if (!ticket) return xml(res, sayTwiml('Sorry, this call is no longer available. Goodbye.'));
      xml(res, streamTwiml(`${socketBase(publicBase(req))}/voice/stream/phone?ticket=${encodeURIComponent(ticket)}`, 'twilio'));
    }),
  );

  r.post(
    '/status/:connectionId',
    h(async (req, res) => {
      const row = lineFor(req);
      if (!row) return void res.status(403).type('text/plain').send('Forbidden');
      const b = (req.body ?? {}) as Record<string, string>;
      if (b.CallSid && b.CallStatus) svc.voice.providerStatus(row.id, b.CallSid, b.CallStatus);
      res.status(204).end();
    }),
  );

  /**
   * Passing a live call to a person. Twilio asks for these after the AI moved the call: first the instructions (ring the
   * team), then what each colleague hears before being connected, whether they accepted, and how it ended.
   */
  const handoffCall = (req: express.Request) => {
    const row = lineFor(req);
    if (!row) return null;
    const call = svc.db.get<{ id: string; workspace_id: string; from_number: string | null; handoff_json: string | null }>('SELECT id, workspace_id, from_number, handoff_json FROM voice_calls WHERE id = ? AND connection_id = ?', String(req.params.callId ?? ''), row.id);
    return call ? { row, call } : null;
  };
  const setHandoff = (callId: string, patch: Record<string, unknown>) =>
    svc.db.run(`UPDATE voice_calls SET handoff_json = json_patch(COALESCE(handoff_json, '{}'), ?) WHERE id = ?`, JSON.stringify(patch), callId);
  const handoffUrl = (req: express.Request, ...more: string[]) => [`${publicBase(req)}/voice/handoff/${req.params.connectionId}/${req.params.callId}`, ...more].join('/');

  r.post(
    '/handoff/:connectionId/:callId',
    h(async (req, res) => {
      const found = handoffCall(req);
      if (!found) return void res.status(403).type('text/plain').send('Forbidden');
      const phones = svc.wsSettings.section(found.call.workspace_id, 'handoff').phones;
      if (!phones.length) {
        setHandoff(found.call.id, { result: 'no_numbers' });
        return xml(res, sayTwiml('Sorry, nobody is available to take your call right now. We will call you back. Goodbye.'));
      }
      setHandoff(found.call.id, { result: 'ringing', rangAt: new Date().toISOString() });
      xml(res, dialTwiml({ numbers: phones.map((p) => p.number), whisperUrl: handoffUrl(req, 'whisper'), actionUrl: handoffUrl(req, 'done') }));
    }),
  );

  r.post(
    '/handoff/:connectionId/:callId/whisper',
    h(async (req, res) => {
      const found = handoffCall(req);
      if (!found) return void res.status(403).type('text/plain').send('Forbidden');
      const info = parseJson<{ summary?: string }>(found.call.handoff_json, {});
      const business = svc.db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', found.call.workspace_id)?.name ?? 'your business';
      const sentence = `A caller is on the line for ${business}. ${info.summary ?? 'They asked for a person.'}`.slice(0, 400);
      xml(res, whisperTwiml(sentence, handoffUrl(req, 'accept')));
    }),
  );

  r.post(
    '/handoff/:connectionId/:callId/accept',
    h(async (req, res) => {
      if (!handoffCall(req)) return void res.status(403).type('text/plain').send('Forbidden');
      const digit = String(((req.body ?? {}) as Record<string, string>).Digits ?? '');
      // An empty answer lets Twilio connect the two people. Anything else hangs up on that colleague only.
      xml(res, digit === '1' ? '<?xml version="1.0" encoding="UTF-8"?><Response/>' : '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    }),
  );

  r.post(
    '/handoff/:connectionId/:callId/done',
    h(async (req, res) => {
      const found = handoffCall(req);
      if (!found) return void res.status(403).type('text/plain').send('Forbidden');
      const status = String(((req.body ?? {}) as Record<string, string>).DialCallStatus ?? '');
      const phones = svc.wsSettings.section(found.call.workspace_id, 'handoff').phones;
      if (status === 'completed' || status === 'answered') {
        setHandoff(found.call.id, { result: 'answered' });
        svc.db.run('UPDATE voice_calls SET transferred_to = ? WHERE id = ?', phones.map((p) => p.name).join(', ').slice(0, 200) || 'the team', found.call.id);
        return xml(res, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      }
      setHandoff(found.call.id, { result: 'nobody_answered' });
      svc.notifications.create({
        workspaceId: found.call.workspace_id,
        kind: 'voice',
        title: `Nobody took a transferred call${found.call.from_number ? ` from ${found.call.from_number}` : ''}`,
        body: `${parseJson<{ summary?: string }>(found.call.handoff_json, {}).summary ?? 'The caller asked for a person.'}\nPlease call them back${found.call.from_number ? ` on ${found.call.from_number}` : ''}.`,
        link: `/calls?open=${found.call.id}`,
      });
      xml(res, sayTwiml('Sorry, nobody on the team could pick up just now. We have your number and will call you back soon. Goodbye.'));
    }),
  );

  return r;
}
