import './lib/silence.ts';
import './lib/network.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { createServices } from './container.ts';
import { createApp } from './http/app.ts';
import { runSecurityChecks } from './services/security-check.ts';
import { attachVoice } from './voice/sockets.ts';
import { tuneServer } from './http/proxy-timeouts.ts';
import { startKeepAwake, type KeepAwake } from './lib/keep-awake.ts';

const config = loadConfig();
const svc = createServices(config);
const { log } = svc;

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/server/index.js -> dist/web ; server/index.ts (dev) -> dist/web
const webRoot = [path.resolve(here, '..', 'web'), path.resolve(here, '..', 'dist', 'web')].find((p) => fs.existsSync(path.join(p, 'index.html')));

const app = createApp(svc, { webRoot });
let keepAwake: KeepAwake | null = null; // set once the server is listening
const server = app.listen(config.port, config.host, () => {
  log.info('AgentHive is running', { url: config.appUrl ?? `http://localhost:${config.port}`, env: config.env, port: config.port });
  if (config.env === 'production' && !config.appUrl) {
    log.warn('APP_URL is not set. OAuth sign-in and webhook URLs will be derived from request headers; set APP_URL to your public https address.');
  }
  if (config.appUrl && !config.appUrl.startsWith('https://') && config.env === 'production') {
    log.warn('APP_URL is not https. Instagram, WhatsApp, Google and Slack require https for callbacks and webhooks.');
  }
  for (const c of runSecurityChecks(config, svc.db, { metaSecretSet: Boolean(svc.settings.get('meta.app_secret')) })) {
    if (c.level !== 'ok') log[c.level === 'bad' ? 'error' : 'warn'](`security: ${c.title}. ${c.fix ?? ''}`.trim());
  }
  if (!config.gemini.apiKey) log.info('No server-wide GEMINI_API_KEY: each workspace adds its own key in Settings → AI.');
  svc.start();
  keepAwake = startKeepAwake({ log });
});
const voiceSockets = attachVoice(server, svc);
tuneServer(server);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info('shutting down', { signal });
  const force = setTimeout(() => process.exit(1), 20_000);
  force.unref();
  keepAwake?.stop();
  voiceSockets.close();
  server.close();
  server.closeIdleConnections(); // idle keep-alive connections would otherwise hold the shutdown open
  try {
    await svc.shutdown();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: (e as Error)?.stack ?? String(e) }));
process.on('uncaughtException', (e) => {
  log.error('uncaught exception', { error: e.stack ?? String(e) });
  void shutdown('uncaughtException');
});
