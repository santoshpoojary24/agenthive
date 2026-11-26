import { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../lib/errors.ts';
import { runSecurityChecks } from '../../services/security-check.ts';
import { PLATFORM_KEYS, type PlatformKey } from '../../services/settings.ts';
import type { Services } from '../../container.ts';
import { actorOf, h, parse, requestBase } from '../middleware.ts';
import type { createAuthMiddleware } from '../middleware.ts';

/** Catch the usual copy-and-paste mistakes (an email in an ID box, a space in a secret) before they cause a confusing failure later. */
export function checkPlatformValue(key: PlatformKey, value: string): void {
  if (/\s/.test(value)) throw badRequest('That value contains a space or line break. Copy it again without extra characters.');
  if (value.includes('@') && !key.endsWith('verify_token')) throw badRequest('That looks like an email address. This box needs the ID or secret from the provider’s developer page, not an email or password.');
  if (key === 'meta.app_id' && !/^\d{8,20}$/.test(value)) throw badRequest('The Instagram app ID is a number with 15 or 16 digits (for example 1234567890123456). Find it in Meta for Developers → your app → Instagram → API setup with Instagram login.');
  if (key === 'meta.app_secret' && !/^[0-9a-f]{24,64}$/i.test(value)) throw badRequest('The Instagram app secret is a code of 32 letters and numbers. Use the “Show” button next to “Instagram app secret” in Meta for Developers.');
  if (key === 'google.client_id' && !/\.apps\.googleusercontent\.com$/.test(value)) throw badRequest('A Google client ID ends with “.apps.googleusercontent.com”. Copy it from Google Cloud Console → APIs & Services → Credentials.');
  if (key === 'razorpay.key_id' && !/^rzp_test_[A-Za-z0-9]{6,}$/.test(value)) {
    throw badRequest('Enter a Razorpay Test Mode Key ID starting with “rzp_test_”. Live keys (rzp_live_) are blocked so only test payments run.');
  }
}

/** Server-wide settings. Only the first user (platform admin) can see these. */
export function adminRoutes(svc: Services, mw: ReturnType<typeof createAuthMiddleware>): Router {
  const r = Router();
  r.use(mw.requireAdmin);

  /** Plain-language checks of how this server is set up. */
  r.get('/security-check', (_req, res) => {
    const checks = runSecurityChecks(svc.config, svc.db, { metaSecretSet: Boolean(svc.settings.get('meta.app_secret')) });
    res.json({ checks, problems: checks.filter((c) => c.level !== 'ok').length });
  });

  r.get('/platform', (req, res) => {
    const base = requestBase(req, svc.config);
    res.json({
      settings: svc.settings.summary(),
      oauthSetup: svc.oauth.setupInfo(base),
      webhooks: svc.webhooks.health(base),
      recentWebhookEvents: svc.webhooks.recentEvents(25),
      queue: svc.queue.stats(),
      users: svc.auth.userCount(),
      serverAiKey: Boolean(svc.config.gemini.apiKey),
      publicUrlConfigured: Boolean(svc.config.appUrl),
      env: svc.config.env,
    });
  });

  r.put(
    '/platform',
    h(async (req, res) => {
      const b = parse(z.object({ values: z.record(z.string(), z.string().max(500).nullable()) }), req.body);
      const allowed = new Set<string>(PLATFORM_KEYS);
      for (const [key, value] of Object.entries(b.values)) {
        if (!allowed.has(key)) throw badRequest(`Unknown setting “${key}”.`);
        if (value && value.trim()) checkPlatformValue(key as PlatformKey, value.trim());
        if (value === null || value.trim() === '') svc.settings.unset(key as PlatformKey);
        else svc.settings.set(key as PlatformKey, value.trim());
      }
      svc.audit.log({ actor: actorOf(req), action: 'platform.settings_changed', detail: Object.keys(b.values) });
      res.json({ settings: svc.settings.summary() });
    }),
  );
  return r;
}
