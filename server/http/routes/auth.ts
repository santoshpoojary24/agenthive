import { Router, type Request } from 'express';
import { z } from 'zod';
import { RateLimiter } from '../../lib/rate-limit.ts';
import { badRequest, forbidden, notFound, tooMany } from '../../lib/errors.ts';
import { checkPassword } from '../../lib/password-policy.ts';
import { publicUser } from '../../services/auth.ts';
import { normalizeE164 } from '../../services/auth-otp.ts';
import { safeReturn } from '../../services/oauth.ts';
import type { Services } from '../../container.ts';
import { actorOf, h, oauthCookieName, parse, parseCookies, requestBase, sessionCookieName, setCookie, twoFactorCookieName, visitorCookieName } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

const Email = z.string().trim().min(3).max(200);
const Signup = z.object({
  email: Email,
  phone: z.string().min(9).max(16).optional(),
  password: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(100),
  challengeId: z.string().min(1).max(200),
  emailCode: z.string().regex(/^\d{6}$/),
  phoneCode: z.string().regex(/^\d{6}$/).optional(),
  invite: z.string().max(200).optional(),
  consentAccepted: z.boolean().optional(),
  consentLanguage: z.enum(['en', 'hi']).optional(),
  consentPurposes: z
    .object({
      preferences: z.boolean().optional(),
      analytics: z.boolean().optional(),
      ai_processing: z.boolean().optional(),
      communications: z.boolean().optional(),
    })
    .optional(),
});
const Login = z.object({ email: Email, password: z.string().min(1).max(200) });

export function authRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  const cookie = sessionCookieName(svc.config);
  // Wrong passwords are counted (and paused) per account and per address by the sign-in guard. This only stops floods.
  const loginIpLimiter = new RateLimiter(15 * 60_000, svc.config.loginRatePer15Min);
  const signupLimiter = new RateLimiter(60 * 60_000, svc.config.signupRatePerHour);

  const twoFactorCookie = twoFactorCookieName(svc.config);
  const secondStepIpLimiter = new RateLimiter(15 * 60_000, svc.config.twoFactorRatePer15Min);
  const sensitiveLimiter = new RateLimiter(15 * 60_000, 20);
  const otpSendIpLimiter = new RateLimiter(15 * 60_000, svc.config.otpSendRatePer15Min);
  const otpVerifyIpLimiter = new RateLimiter(15 * 60_000, svc.config.otpVerifyRatePer15Min);
  const limitOtpSend = (req: Request) => {
    if (!otpSendIpLimiter.take(req.ip || 'x')) throw tooMany('Too many verification code requests. Wait a few minutes and try again.');
  };
  const limitOtpVerify = (req: Request) => {
    if (!otpVerifyIpLimiter.take(req.ip || 'x')) throw tooMany('Too many verification attempts. Wait a few minutes and try again.');
  };
  const reauthenticate = async (userId: string, sessionId: string, currentPassword?: string) => {
    const user = svc.auth.getUser(userId);
    if (!user) throw notFound('Account');
    if (user.password_hash) await svc.auth.verifyCurrentPassword(userId, currentPassword);
    else svc.security.requireRecentSignIn(userId, sessionId);
    return user;
  };

  const startSession = (req: any, res: any, userId: string) => {
    // A new sign-in never reuses a session token that arrived with the request.
    svc.auth.destroySession(parseCookies(req.headers.cookie)[cookie]);
    const s = svc.auth.createSession(userId, { ip: req.ip, userAgent: req.headers['user-agent'] });
    setCookie(res, svc.config, cookie, s.token, { maxAgeSec: svc.config.sessionTtlDays * 86400 });
    svc.compliance.linkVisitorToUser(parseCookies(req.headers.cookie)[visitorCookieName()], userId);
  };
  const limitSensitive = (userId: string) => {
    if (!sensitiveLimiter.take(userId)) throw tooMany('Too many attempts. Wait a few minutes and try again.');
  };
  const me = (userId: string, sessionUser: any) => ({ user: sessionUser, workspaces: svc.workspaces.listForUser(userId) });

  /** Public facts the sign-in page needs. */
  r.get('/config', (_req, res) => {
    res.json({
      signupOpen: svc.auth.signupOpen(),
      firstRun: svc.auth.userCount() === 0,
      googleLogin: Boolean(svc.settings.get('google.client_id') && svc.settings.get('google.client_secret')),
    });
  });

  r.get('/me', mw.attach, (req, res) => {
    if (!req.user) return res.json({ user: null, workspaces: [] });
    res.json(me(req.user.id, req.user));
  });

  r.post(
    '/signup/send-otp',
    h(async (req, res) => {
      limitOtpSend(req);
      const b = parse(z.object({ email: Email, phone: z.string().min(9).max(16).optional(), invite: z.string().max(200).optional() }), req.body);
      const invite = b.invite ? svc.workspaces.previewInvite(b.invite) : undefined;
      if (!svc.auth.signupOpen() && !invite) throw forbidden('Sign-ups are closed on this server. Ask an admin for an invite.');
      const receipt = await svc.authOtp.issue({
        purpose: 'signup',
        email: b.email,
        phone: b.phone,
      });
      res.json(receipt);
    }),
  );

  r.post(
    '/signup',
    h(async (req, res) => {
      if (!signupLimiter.take(req.ip || 'x')) throw tooMany('Too many sign-ups from this network. Try again later.');
      const b = parse(Signup, req.body);
      limitOtpVerify(req);
      let phone: string | undefined;
      if (b.phone?.trim()) {
        phone = normalizeE164(b.phone) ?? undefined;
        if (!phone) throw badRequest('Enter a phone number in international format, including the + and country code.');
      }
      svc.auth.validateSignupCredentials(b.email, b.password, b.name);
      svc.authOtp.verify({
        challengeId: b.challengeId,
        purpose: 'signup',
        email: b.email,
        phone,
        emailCode: b.emailCode,
        phoneCode: b.phoneCode,
      });
      const invite = b.invite ? svc.workspaces.previewInvite(b.invite) : undefined;
      const user = await svc.auth.signup({ email: b.email, phone, password: b.password, name: b.name, inviteEmail: invite?.email });
      if (b.invite) svc.workspaces.acceptInvite(b.invite, user);
      startSession(req, res, user.id);
      if (b.consentAccepted) {
        const visitorId = parseCookies(req.headers.cookie)[visitorCookieName()];
        const rec = svc.compliance.recordConsent({
          visitorId,
          userId: user.id,
          action: 'grant',
          purposes: b.consentPurposes
            ? {
                essential: true,
                preferences: Boolean(b.consentPurposes.preferences),
                analytics: Boolean(b.consentPurposes.analytics),
                ai_processing: Boolean(b.consentPurposes.ai_processing),
                communications: Boolean(b.consentPurposes.communications),
              }
            : { essential: true, preferences: true, analytics: true, ai_processing: true, communications: true },
          source: 'signup',
          language: b.consentLanguage ?? 'en',
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        });
        setCookie(res, svc.config, visitorCookieName(), rec.visitorId, { maxAgeSec: 365 * 86400 });
      }
      res.status(201).json(me(user.id, publicUser(user)));
    }),
  );

  r.post(
    '/login',
    h(async (req, res) => {
      const b = parse(Login, req.body);
      if (!loginIpLimiter.take(req.ip || 'x')) throw tooMany('Too many sign-in attempts. Wait a few minutes and try again.');
      const user = await svc.auth.login(b.email, b.password, req.ip);
      if (svc.security.twoFactorEnabled(user.id)) {
        // Right password, but the second step is still owed: no session yet, only a five-minute ticket.
        return res.json({ needsTwoFactor: true, challenge: svc.security.createChallenge(user.id, req.ip) });
      }
      startSession(req, res, user.id);
      svc.auth.recordSignIn(user, req.ip, 'password');
      res.json(me(user.id, publicUser(user)));
    }),
  );

  /** Second step of signing in: a code from the authenticator app, or a recovery code. */
  r.post(
    '/login/2fa',
    h(async (req, res) => {
      if (!secondStepIpLimiter.take(req.ip || 'x')) throw tooMany('Too many attempts. Wait a few minutes and try again.');
      const b = parse(z.object({ challenge: z.string().max(200).optional(), code: z.string().min(1).max(40) }), req.body);
      const token = b.challenge || parseCookies(req.headers.cookie)[twoFactorCookie];
      const out = svc.security.completeChallenge(token, b.code, req.ip);
      startSession(req, res, out.user.id);
      setCookie(res, svc.config, twoFactorCookie, '', { maxAgeSec: 0, path: '/api/auth' });
      svc.auth.recordSignIn(out.user, req.ip, out.how);
      res.json({ ...me(out.user.id, publicUser(out.user)), recoveryCodesLeft: out.how === 'recovery_code' ? out.recoveryCodesLeft : undefined });
    }),
  );

  r.post('/logout', (req, res) => {
    svc.auth.destroySession(parseCookies(req.headers.cookie)[cookie]);
    setCookie(res, svc.config, cookie, '', { maxAgeSec: 0 });
    res.json({ ok: true });
  });

  r.patch(
    '/profile',
    mw.requireUser,
    h(async (req, res) => {
      const b = parse(z.object({ name: z.string().trim().min(1).max(100).optional() }), req.body);
      res.json({ user: svc.auth.updateProfile(req.user!.id, b) });
    }),
  );

  r.post(
    '/phone/send-otp',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      limitOtpSend(req);
      const b = parse(z.object({ phone: z.string().min(9).max(16).optional(), currentPassword: z.string().max(200).optional() }), req.body ?? {});
      const user = await reauthenticate(req.user!.id, req.user!.sessionId, b.currentPassword);
      let phone: string | undefined;
      if (b.phone?.trim()) {
        phone = normalizeE164(b.phone) ?? undefined;
        if (!phone) throw badRequest('Enter a phone number in international format, including the + and country code.');
      }
      res.json(await svc.authOtp.issue({ purpose: 'phone_setup', userId: user.id, email: user.email, phone }));
    }),
  );

  r.post(
    '/phone/verify',
    mw.requireUser,
    h(async (req, res) => {
      limitOtpVerify(req);
      const b = parse(
        z.object({
          challengeId: z.string().min(1).max(200),
          phone: z.string().min(9).max(16).optional(),
          emailCode: z.string().regex(/^\d{6}$/),
          phoneCode: z.string().regex(/^\d{6}$/).optional(),
        }),
        req.body,
      );
      const user = svc.auth.getUser(req.user!.id);
      if (!user) throw notFound('Account');
      let phone: string | undefined;
      if (b.phone?.trim()) {
        phone = normalizeE164(b.phone) ?? undefined;
        if (!phone) throw badRequest('The phone number on this verification request is invalid.');
      }
      svc.authOtp.verify({
        challengeId: b.challengeId,
        purpose: 'phone_setup',
        userId: user.id,
        email: user.email,
        phone,
        emailCode: b.emailCode,
        phoneCode: b.phoneCode,
      });
      svc.auth.updateVerifiedContacts(user.id, phone);
      res.json({ user: publicUser(svc.auth.getUser(user.id)!) });
    }),
  );

  r.post(
    '/password/send-otp',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      limitOtpSend(req);
      const b = parse(z.object({ currentPassword: z.string().max(200).optional() }), req.body);
      const user = await reauthenticate(req.user!.id, req.user!.sessionId, b.currentPassword);
      if (!user.email_verified_at) {
        throw badRequest('Verify your email in Profile before changing your password.');
      }
      res.json(await svc.authOtp.issue({ purpose: 'password_change', userId: user.id, email: user.email, phone: user.phone ?? undefined }));
    }),
  );

  r.post(
    '/password',
    mw.requireUser,
    h(async (req, res) => {
      limitOtpVerify(req);
      const b = parse(
        z.object({
          currentPassword: z.string().max(200).optional(),
          newPassword: z.string().min(1).max(200),
          challengeId: z.string().min(1).max(200),
          emailCode: z.string().regex(/^\d{6}$/),
          phoneCode: z.string().regex(/^\d{6}$/).optional(),
        }),
        req.body,
      );
      const user = svc.auth.getUser(req.user!.id);
      if (!user?.email_verified_at) throw badRequest('Verify your email in Profile before changing your password.');
      svc.security.requireRecentSignIn(req.user!.id, req.user!.sessionId);
      await svc.auth.validatePasswordChange(user.id, b.currentPassword, b.newPassword);
      svc.authOtp.verify({
        challengeId: b.challengeId,
        purpose: 'password_change',
        userId: user.id,
        email: user.email,
        phone: user.phone ?? undefined,
        emailCode: b.emailCode,
        phoneCode: b.phoneCode,
      });
      await svc.auth.changePassword(req.user!.id, b.currentPassword, b.newPassword, req.user!.sessionId);
      res.json({ ok: true });
    }),
  );

  /**
   * Forgot password, step 1: email a six-digit code. The answer is the same whether or not the address has an account
   * (an unknown address gets a receipt that works like a real one but no email), so this cannot be used to find out who is a customer.
   */
  r.post(
    '/password/forgot',
    h(async (req, res) => {
      limitOtpSend(req);
      const b = parse(z.object({ email: Email }), req.body);
      const user = svc.auth.findByEmail(b.email);
      const receipt = await svc.authOtp.issue({ purpose: 'password_reset', email: b.email, deliver: Boolean(user) });
      if (user) svc.auth.noteResetRequested(user, req.ip);
      res.json(receipt);
    }),
  );

  /**
   * Forgot password, step 2: the code from the email and a new password. Nobody is signed in by this; it signs every device out,
   * and the person signs in again (with their authenticator code too, if they use one).
   */
  r.post(
    '/password/reset',
    h(async (req, res) => {
      limitOtpVerify(req);
      const b = parse(
        z.object({
          email: Email,
          challengeId: z.string().min(1).max(200),
          emailCode: z.string().regex(/^\d{6}$/),
          newPassword: z.string().min(1).max(200),
        }),
        req.body,
      );
      const user = svc.auth.findByEmail(b.email);
      // A weak password is refused before the code is checked, so a typo does not use up one of the five tries.
      const problem = checkPassword(b.newPassword, { email: b.email.trim().toLowerCase(), name: user?.name });
      if (problem) throw badRequest(problem);
      svc.authOtp.verify({ challengeId: b.challengeId, purpose: 'password_reset', email: b.email, emailCode: b.emailCode });
      if (user) await svc.auth.resetPassword(user.id, b.newPassword, req.ip);
      res.json({ ok: true });
    }),
  );

  r.get('/sessions', mw.requireUser, (req, res) => res.json({ sessions: svc.auth.listSessions(req.user!.id, req.user!.sessionId) }));
  r.post('/sessions/revoke-others', mw.requireUser, (req, res) => {
    const revoked = svc.auth.revokeOtherSessions(req.user!.id, req.user!.sessionId);
    if (revoked) svc.audit.log({ actor: actorOf(req), action: 'security.sessions_revoked', target: { type: 'user', id: req.user!.id }, detail: { count: revoked }, ip: req.ip });
    res.json({ revoked });
  });
  r.delete('/sessions/:ref', mw.requireUser, (req, res) => {
    const ref = String(req.params.ref);
    const current = svc.auth.listSessions(req.user!.id, req.user!.sessionId).find((s) => s.ref === ref)?.current;
    if (!svc.auth.revokeSession(req.user!.id, ref, req.user!)) throw notFound('Session');
    if (current) setCookie(res, svc.config, cookie, '', { maxAgeSec: 0 });
    res.json({ ok: true, signedOut: Boolean(current) });
  });

  /* --------------------------- Security page: two-step sign-in --------------------------- */
  r.get('/security', mw.requireUser, (req, res) => res.json(svc.security.overview(req.user!.id, req.user!.sessionId)));
  r.post(
    '/2fa/setup',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      svc.security.requireRecentSignIn(req.user!.id, req.user!.sessionId);
      const b = parse(z.object({ password: z.string().max(200).optional() }), req.body);
      res.json(await svc.security.beginSetup(req.user!.id, b.password));
    }),
  );
  r.post(
    '/2fa/enable',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      svc.security.requireRecentSignIn(req.user!.id, req.user!.sessionId);
      const b = parse(z.object({ code: z.string().min(1).max(20) }), req.body);
      res.json(svc.security.enable(req.user!.id, b.code, req.ip));
    }),
  );
  r.post(
    '/2fa/disable',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      svc.security.requireRecentSignIn(req.user!.id, req.user!.sessionId);
      const b = parse(z.object({ password: z.string().max(200).optional(), code: z.string().min(1).max(40) }), req.body);
      await svc.security.disable(req.user!.id, b.password, b.code, req.user!.sessionId, req.ip);
      res.json({ ok: true });
    }),
  );
  r.post(
    '/2fa/recovery-codes',
    mw.requireUser,
    h(async (req, res) => {
      limitSensitive(req.user!.id);
      svc.security.requireRecentSignIn(req.user!.id, req.user!.sessionId);
      const b = parse(z.object({ password: z.string().max(200).optional(), code: z.string().min(1).max(40) }), req.body);
      res.json(await svc.security.regenerateRecoveryCodes(req.user!.id, b.password, b.code, req.ip));
    }),
  );

  /* --------------------------- permanent account deletion --------------------------- */
  const handleDeleteAccount = h(async (req, res) => {
    limitSensitive(req.user!.id);
    const b = parse(
      z.object({
        confirmEmail: Email,
        password: z.string().max(200).optional(),
        code: z.string().max(40).optional(),
      }),
      req.body ?? {},
    );
    const visitorId = parseCookies(req.headers.cookie)[visitorCookieName()];
    const receipt = await svc.accountDeletion.deleteAccount({
      userId: req.user!.id,
      sessionId: req.user!.sessionId,
      confirmEmail: b.confirmEmail,
      password: b.password,
      code: b.code,
      visitorId,
      ip: req.ip,
    });
    setCookie(res, svc.config, cookie, '', { maxAgeSec: 0 });
    setCookie(res, svc.config, visitorCookieName(), '', { maxAgeSec: 0 });
    setCookie(res, svc.config, twoFactorCookie, '', { maxAgeSec: 0, path: '/api/auth' });
    res.json(receipt);
  });
  r.delete('/account', mw.requireUser, handleDeleteAccount);
  r.post('/account/delete', mw.requireUser, handleDeleteAccount);

  /* ------------------------------ invites ------------------------------ */
  r.get('/invites/:token', h(async (req, res) => res.json(svc.workspaces.previewInvite(String(req.params.token)))));
  r.post(
    '/invites/:token/accept',
    mw.requireUser,
    h(async (req, res) => {
      const out = svc.workspaces.acceptInvite(String(req.params.token), req.user!);
      res.json({ ...out, workspaces: svc.workspaces.listForUser(req.user!.id) });
    }),
  );

  /* ------------------------------ Google sign-in ------------------------------ */
  r.get(
    '/google/start',
    h(async (req, res) => {
      const returnTo = safeReturn(typeof req.query.returnTo === 'string' ? req.query.returnTo : '/');
      const { url, state } = svc.oauth.startLogin({ returnTo, requestBase: requestBase(req, svc.config) });
      setCookie(res, svc.config, oauthCookieName(svc.config), state, { maxAgeSec: 600, path: '/api/oauth' });
      res.redirect(url);
    }),
  );

  return r;
}
