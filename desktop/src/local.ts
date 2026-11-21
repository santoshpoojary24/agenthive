import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** Where the server program is: next to the app when installed, or in the project's own build while developing. */
export function resolveServerEntry(o: { packaged: boolean; resourcesPath: string; devRoot: string; exists?: (p: string) => boolean }): string | null {
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  const candidates = o.packaged ? [path.join(o.resourcesPath, 'server', 'dist', 'server', 'index.js')] : [path.join(o.devRoot, 'dist', 'server', 'index.js')];
  return candidates.find(exists) ?? null;
}

const PASS = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'SYSTEMROOT', 'windir', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

/**
 * The settings the local server is started with. It gets a short list of ordinary variables from the person's session (so it can find
 * its temp folder and use their proxy) and nothing else: a stray API key or password in their shell never reaches it.
 */
export function buildServerEnv(base: NodeJS.ProcessEnv, o: { port: number; dataDir: string; secret: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS) if (base[k] !== undefined) env[k] = base[k];
  return {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(o.port),
    DATA_DIR: o.dataDir,
    APP_SECRET: o.secret,
    APP_URL: `http://127.0.0.1:${o.port}`,
    COOKIE_SECURE: 'false',
    TRUST_PROXY: 'false',
    ALLOW_SIGNUP: 'true',
    LOG_LEVEL: 'info',
  };
}

/** The saved port if it is free, otherwise the next free one above it. */
export async function choosePort(preferred: number, isFree: (p: number) => Promise<boolean> = portIsFree): Promise<number> {
  for (let p = preferred; p < preferred + 50 && p <= 65535; p++) if (await isFree(p)) return p;
  throw new Error('No free port was found for AgentHive on this computer.');
}
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
