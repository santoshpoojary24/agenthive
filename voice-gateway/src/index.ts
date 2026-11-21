import { Gateway } from './gateway.ts';
import type { Log } from './bridge.ts';
import { parseAllow } from './net.ts';

const HELP = `AgentHive voice gateway: answers SIP calls with an AI employee. No phone company is involved.

Settings (environment variables):
  LINE_URL     required. The address shown in AgentHive under Team → an AI employee → Voice (a line whose format is "sip").
  SIP_PORT     UDP port to listen on for calls. Default 5090.
  SIP_HOST     Address to listen on. Default 0.0.0.0.
  SIP_ALLOW    Who may call: comma-separated IPv4 addresses or ranges. Default 127.0.0.1 (this computer only).
               Example: SIP_ALLOW=203.0.113.7,10.0.0.0/8
  PUBLIC_IP    The address callers should send audio to. Set it when this machine is behind NAT.
  RTP_PORTS    UDP range for call audio, "from-to". Default 20000-20199. Open it in your firewall.
  MAX_CALLS    Calls at the same time. Default 5.
  WS_BASE      Only if this gateway reaches AgentHive by another address than its public one, for example ws://10.0.0.5:3000.
  LOG_LEVEL    debug, info (default), warn or error.

Run:  node agenthive-gateway.mjs
`;

const env = process.env;
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}

const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const want = levels[(env.LOG_LEVEL as keyof typeof levels) ?? 'info'] ?? 20;
const log: Log = (level, msg, fields) => {
  if (levels[level] < want) return;
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }));
};

function fail(message: string): never {
  console.error(`\n${message}\n\nRun with --help to see every setting.\n`);
  process.exit(1);
}

const lineUrl = (env.LINE_URL ?? '').trim();
if (!lineUrl) fail('LINE_URL is not set. Copy the address from AgentHive: Team → an AI employee → Voice → the line → “Show the webhook address”.');
try {
  const u = new URL(lineUrl);
  if (!/^https?:$/.test(u.protocol) || !/^\/voice\/in\/[^/]+\/[^/]+$/.test(u.pathname)) throw new Error('shape');
} catch {
  fail('LINE_URL does not look like an AgentHive line address. It should look like https://your-agenthive.example/voice/in/<line>/<secret>. Make sure the line’s format is “sip”.');
}

const allow = (env.SIP_ALLOW ?? '127.0.0.1').split(',').map((s) => s.trim()).filter(Boolean);
try {
  parseAllow(allow);
} catch (e) {
  fail(`SIP_ALLOW: ${(e as Error).message}`);
}

const ports = /^(\d{1,5})-(\d{1,5})$/.exec(env.RTP_PORTS ?? '20000-20199');
if (!ports || Number(ports[1]) >= Number(ports[2]) || Number(ports[2]) > 65535 || Number(ports[1]) < 1024) fail('RTP_PORTS must look like 20000-20199 (from 1024 up, first number smaller).');
const num = (name: string, fallback: number, min: number, max: number) => {
  const v = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) fail(`${name} must be a whole number from ${min} to ${max}.`);
  return v;
};

const gw = new Gateway({
  lineUrl,
  sipHost: env.SIP_HOST || '0.0.0.0',
  sipPort: num('SIP_PORT', 5090, 1, 65535),
  allow,
  publicIp: env.PUBLIC_IP?.trim() || undefined,
  rtpPorts: [Number(ports![1]), Number(ports![2])],
  maxCalls: num('MAX_CALLS', 5, 1, 200),
  wsBase: env.WS_BASE?.trim() || undefined,
  log,
});

try {
  await gw.start();
} catch (e) {
  fail(`Could not start: ${(e as Error).message}${(e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? ' (another program is using that port)' : ''}`);
}

let stopping = false;
const shutdown = (sig: string) => {
  if (stopping) return;
  stopping = true;
  log('info', 'stopping', { signal: sig });
  void gw.stop().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log('error', 'unhandled error', { error: e instanceof Error ? e.message : String(e) }));
