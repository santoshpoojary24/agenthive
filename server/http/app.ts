import compression from 'compression';
import { servePrecompressed } from './precompressed.ts';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { newId } from '../lib/crypto.ts';
import { maskPath } from '../lib/logger.ts';
import type { Services } from '../container.ts';
import { createAuthMiddleware, errorHandler, originCheck } from './middleware.ts';
import { limitsFor } from './limits.ts';
import { adminRoutes } from './routes/admin.ts';
import { agentRoutes } from './routes/agents.ts';
import { appRoutes } from './routes/apps.ts';
import { authRoutes } from './routes/auth.ts';
import { consentRoutes, legalRoutes } from './routes/compliance.ts';
import { automationHookRoutes, healthRoutes, oauthCallbackRoutes, webhookRoutes } from './routes/public.ts';
import { assistantRoutes } from './routes/assistant.ts';
import { peopleRoutes } from './routes/people.ts';
import { learningRoutes } from './routes/learning.ts';
import { bookingRoutes } from './routes/booking.ts';
import { alertRoutes, tapRoutes } from './routes/alerts.ts';
import { agencyRoutes, packRoutes } from './routes/agency.ts';
import { workRoutes } from './routes/work.ts';
import { voicePublicRoutes, voiceRoutes } from './routes/voice.ts';
import { publicBookingRoutes } from './routes/public-booking.ts';
import { mediaRoutes } from './routes/media.ts';
import { engineerRoutes } from './routes/engineer.ts';
import { devicePublicRoutes, deviceUserRoutes, devTokenRoutes, whoamiRoutes } from './routes/dev.ts';
import { EMBED_JS } from './embed-script.ts';
import { workspaceListRoutes, workspaceRoutes } from './routes/workspace.ts';

export function createApp(svc: Services, opts: { webRoot?: string } = {}): express.Express {
  const { config, log } = svc;
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          fontSrc: ["'self'", 'data:'],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'", 'https://api.razorpay.com'],
          frameSrc: ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          workerSrc: ["'self'"],
          manifestSrc: ["'self'"],
          mediaSrc: ["'self'", 'blob:'],
          // On https, anything that still points at http is upgraded instead of being sent in the clear.
          ...(config.cookieSecure ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      crossOriginEmbedderPolicy: false,
      // Allow popups opened by Razorpay Netbanking/3DS checkout to retain opener communication while keeping inbound isolation.
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      hsts: config.cookieSecure ? { maxAge: 63072000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  // Switch off browser features nothing here uses. The microphone stays available to this site for the voice screens.
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), accelerometer=(), gyroscope=(), magnetometer=(), microphone=(self), interest-cohort=()');
    next();
  });

  // Text answers (pages, scripts, JSON) are compressed: far less to download on a slow phone connection.
  app.use(compression({ threshold: 1024 }));

  app.use((req, res, next) => {
    req.rid = (req.headers['x-request-id'] as string)?.slice(0, 64) || newId('req', 10);
    res.setHeader('x-request-id', req.rid);
    const start = Date.now();
    const dbBefore = svc.db.stats();
    res.on('finish', () => {
      if (req.path === '/healthz' || req.path === '/readyz' || /\.(js|css|svg|png|ico|woff2?)$/.test(req.path)) return;
      const ms = Date.now() - start;
      const dbAfter = svc.db.stats();
      const fields = { rid: req.rid, method: req.method, path: maskPath(req.originalUrl), status: res.statusCode, ms, dbQueries: dbAfter.queries - dbBefore.queries, dbMs: Math.round(dbAfter.ms - dbBefore.ms), user: req.user?.id };
      // A request that takes over 1.5 seconds is called out, with how much of it was the database, so a slow page can be traced.
      if (ms > 1500) log.warn('slow request', fields);
      else log.info('http', fields);
    });
    next();
  });

  app.use(healthRoutes(svc));
  // Raw-body routes must be mounted before any JSON parser.
  app.use('/webhooks', webhookRoutes(svc));
  app.use('/hooks', automationHookRoutes(svc));
  app.use('/voice', voicePublicRoutes(svc));
  app.use('/a', tapRoutes(svc));

  const mw = createAuthMiddleware(svc);
  const api = express.Router();
  // Nothing from the API (accounts, chats, customers) is ever kept in a browser or proxy cache.
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  api.use(express.json({ limit: '1mb' }));
  api.use(originCheck(config));
  // The public booking page and feed: no sign-in, so they are mounted before anything that looks for a session.
  api.use('/public', publicBookingRoutes(svc));
  // Connecting an editor: the tool has no account yet, so these two are public (and rate limited by address).
  api.use('/device', devicePublicRoutes(svc));
  api.use('/legal', legalRoutes(svc, mw));
  api.use(mw.attach);
  api.use(limitsFor(svc).api);
  api.use('/consent', consentRoutes(svc, mw));
  api.use('/auth', authRoutes(svc, mw));
  api.use('/device', deviceUserRoutes(svc, mw));
  api.use('/dev', whoamiRoutes(svc, mw));
  api.use('/oauth', oauthCallbackRoutes(svc));
  api.use('/workspaces', workspaceListRoutes(svc, mw));
  api.use('/agency', agencyRoutes(svc, mw));
  api.use('/admin', adminRoutes(svc, mw));
  const ws = express.Router({ mergeParams: true });
  ws.use(workspaceRoutes(svc, mw));
  ws.use(agentRoutes(svc, mw));
  ws.use(appRoutes(svc, mw));
  ws.use(workRoutes(svc, mw));
  ws.use(peopleRoutes(svc, mw));
  ws.use(learningRoutes(svc, mw));
  ws.use(bookingRoutes(svc, mw));
  ws.use(alertRoutes(svc, mw));
  ws.use(packRoutes(svc, mw));
  ws.use(assistantRoutes(svc, mw));
  ws.use(voiceRoutes(svc, mw));
  ws.use(mediaRoutes(svc, mw));
  ws.use(engineerRoutes(svc, mw));
  ws.use(devTokenRoutes(svc, mw));
  api.use('/w/:wid', ws);
  api.use((_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'That API endpoint does not exist.' } }));
  app.use('/api', api);

  // The website snippet. It is loaded by other people's websites, so it must be allowed to cross origins.
  app.get('/embed.js', (_req, res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/javascript').send(EMBED_JS);
  });

  // Downloadable artifacts (VS Code VSIX extension & voice gateway) — always served directly with fallback roots,
  // even if DATA_DIR points to a Render persistent disk or before a fresh Vite build.
  const webRootCandidates = [
    opts.webRoot,
    path.resolve(config.dataDir, '..', 'dist', 'web'),
    path.resolve(process.cwd(), 'dist', 'web'),
  ].filter((d): d is string => Boolean(d));
  const webRoot = webRootCandidates.find((d) => fs.existsSync(path.join(d, 'index.html'))) ?? webRootCandidates[0]!;

  const DOWNLOADABLE: Record<string, { type: string }> = {
    'agenthive-vscode.vsix': { type: 'application/vsix' },
    'agenthive-gateway.mjs': { type: 'application/javascript' },
  };
  app.get('/downloads/:file', (req, res) => {
    const file = path.basename(String(req.params.file || ''));
    const meta = DOWNLOADABLE[file];
    if (!meta) return res.status(404).type('text/plain').send('Download not found.');
    const candidates = [
      path.join(webRoot, 'downloads', file),
      path.resolve(process.cwd(), 'dist', 'web', 'downloads', file),
      path.resolve(process.cwd(), 'web', 'public', 'downloads', file),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) return res.status(404).type('text/plain').send('Download file is missing on server.');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    res.type(meta.type);
    return res.sendFile(found);
  });

  // Single-page app
  if (fs.existsSync(path.join(webRoot, 'index.html'))) {
    // The service worker must never be cached for long, or a fixed worker would not reach people.
    app.get('/sw.js', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
      res.type('application/javascript');
      res.sendFile(path.join(webRoot, 'sw.js'));
    });
    app.get('/manifest.webmanifest', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.type('application/manifest+json');
      res.sendFile(path.join(webRoot, 'manifest.webmanifest'));
    });
    app.use('/assets', servePrecompressed(path.join(webRoot, 'assets'), 'public, max-age=31536000, immutable'));
    app.use('/assets', express.static(path.join(webRoot, 'assets'), { immutable: true, maxAge: '1y', fallthrough: true }));
    app.use(express.static(webRoot, { index: false, maxAge: '1h' }));
    // The booking page is the one page meant to be shown inside other websites. Only the sites the owner listed (or any site, when
    // none are listed) may frame it, and only while the link is valid. Every other page of this app stays unframeable.
    app.get('/book/:token', (req, res) => {
      const ancestors = svc.bookingShare.frameAncestors(String(req.params.token));
      const csp = String(res.getHeader('Content-Security-Policy') ?? '');
      res.setHeader('Content-Security-Policy', csp.replace("frame-ancestors 'none'", `frame-ancestors ${ancestors ? ancestors.join(' ') : "'self'"}`));
      res.removeHeader('X-Frame-Options');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webRoot, 'index.html'));
    });
    app.get(/^\/(?!api\/|hooks\/|webhooks\/|voice\/|a\/|downloads\/).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webRoot, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => res.status(200).type('text/plain').send('AgentHive API is running. The web app has not been built yet (run `npm run build`).'));
  }

  app.use(errorHandler(log));
  return app;
}
