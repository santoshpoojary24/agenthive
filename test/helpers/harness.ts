import '../../server/lib/silence.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../../server/config.ts';
import { createServices, type Services } from '../../server/container.ts';
import { createApp } from '../../server/http/app.ts';
import { sha256Hex } from '../../server/lib/crypto.ts';
import { createLogger } from '../../server/lib/logger.ts';
import type { Fetcher } from '../../server/lib/http.ts';
import { FakeWorld } from '../fakes/world.ts';
import { ScriptedLlm } from '../fakes/llm.ts';
import { FakeLiveServer } from '../fakes/live.ts';
import { attachVoice, type VoiceSockets } from '../../server/voice/sockets.ts';

export const META_APP_SECRET = 'meta-app-secret-for-tests-0123456789';

export class Client {
  jar = new Map<string, string>();
  constructor(public readonly base: string) {}

  async raw(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = { ...headers };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    let payload: BodyInit | undefined;
    if (body !== undefined) {
      payload = typeof body === 'string' || Buffer.isBuffer(body) ? (body as BodyInit) : JSON.stringify(body);
      if (!h['content-type'] && typeof body !== 'string' && !Buffer.isBuffer(body)) h['content-type'] = 'application/json';
    }
    const res = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = decodeURIComponent(pair.slice(i + 1));
      const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
      if (maxAge && Number(maxAge.split('=')[1]) <= 0) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }

  async call<T = any>(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T; headers: Headers }> {
    const res = await this.raw(method, url, body, headers);
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }
  get = <T = any>(url: string) => this.call<T>('GET', url);
  post = <T = any>(url: string, body?: unknown) => this.call<T>('POST', url, body ?? {});
  put = <T = any>(url: string, body?: unknown) => this.call<T>('PUT', url, body ?? {});
  patch = <T = any>(url: string, body?: unknown) => this.call<T>('PATCH', url, body ?? {});
  del = <T = any>(url: string) => this.call<T>('DELETE', url);
}

export interface Harness {
  svc: Services;
  config: Config;
  world: FakeWorld;
  llm: ScriptedLlm;
  /** Pretend Gemini Live. */
  live: FakeLiveServer;
  baseUrl: string;
  client: () => Client;
  /** Sign up a fresh user and return a signed-in client. */
  signup: (email?: string, name?: string) => Promise<{ client: Client; user: any }>;
  signupOtp: (client: Client, email: string, phone?: string, invite?: string) => Promise<{ challengeId: string; emailCode: string }>;
  phoneSetupOtp: (client: Client, email: string, phone?: string, currentPassword?: string) => Promise<{ challengeId: string; emailCode: string }>;
  passwordOtp: (client: Client, email: string, phone?: string, currentPassword?: string) => Promise<{ challengeId: string; emailCode: string }>;
  brevoCodes: (email: string, phone?: string) => { emailCode: string };
  /** Sign up + create a workspace (and give it an AI key). */
  workspace: (opts?: { name?: string; email?: string }) => Promise<{ client: Client; user: any; wid: string; w: (p: string) => string }>;
  waitFor: <T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, timeoutMs?: number) => Promise<T>;
  idle: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createHarness(opts: { schedulerTickMs?: number; overrides?: Partial<Config>; webRoot?: string; realGemini?: boolean; realProviders?: boolean; fetcher?: Fetcher } = {}): Promise<Harness> {
  const world = await new FakeWorld().start();
  const llm = new ScriptedLlm();
  const live = await new FakeLiveServer().start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-test-'));
  let seq = 0;
  const config = loadConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv, {
    dataDir,
    appSecret: crypto.randomBytes(32).toString('base64url'),
    allowPrivateNetwork: true,
    allowSignup: true,
    signupRatePerHour: 100_000,
    loginRatePer15Min: 100_000,
    twoFactorRatePer15Min: 100_000,
    otpSendRatePer15Min: 100_000,
    otpVerifyRatePer15Min: 100_000,
    publicBookingRatePerHour: 100_000,
    brevo: { apiKey: 'test-brevo-key', senderEmail: 'noreply@example.com', senderName: 'AgentHive Test', smsSender: 'AGENTHIVE' },
    platform: { 'meta.app_secret': META_APP_SECRET },
    gemini: { apiKey: 'test-key-not-used', models: { smart: 'gemini-4-argon', balanced: 'gemini-3.8-flash', economy: 'gemini-3.5-flash-lite' }, fallbackModels: ['gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'], embeddingModel: 'x', liveModel: 'gemini-3.8-live', videoModel: 'gemini-omni-1.1-flash', liveUrl: live.url() },
    ...opts.overrides,
    endpoints: { ...world.endpoints(), ...(opts.overrides?.endpoints ?? {}) },
  });
  const fetcher: Fetcher | undefined = opts.fetcher
    ? (input, init) => {
        const requestUrl = input instanceof Request ? input.url : String(input);
        const request = new URL(requestUrl);
        const brevoBase = new URL(config.endpoints.brevoApi);
        if (request.origin === brevoBase.origin && request.pathname.startsWith(`${brevoBase.pathname}/`)) return globalThis.fetch(input, init);
        return opts.fetcher!(input, init);
      }
    : undefined;
  const svc = createServices(config, {
    // realGemini: use the real Gemini client, pointed at the fake Google server, so the fallback logic runs for real.
    llmFactory: opts.realGemini || opts.realProviders ? undefined : (key) => (key ? llm : null),
    fetcher,
    log: createLogger({ silent: true }),
    schedulerTickMs: opts.schedulerTickMs ?? 60_000,
    queuePollMs: 50,
  });
  const app = createApp(svc, { webRoot: opts.webRoot ?? path.join(dataDir, 'no-web') });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const sockets: VoiceSockets = attachVoice(server, svc);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  svc.config.appUrl = baseUrl; // webhook + OAuth URLs
  svc.start();

  const client = () => new Client(baseUrl);
  const brevoCodes = (email: string, _phone?: string) => {
    const emailDelivery = world.to('brevo', '/smtp/email').reverse().find((call) => call.body?.to?.[0]?.email === email.toLowerCase());
    const emailCode = String(emailDelivery?.body?.textContent ?? '').match(/\b\d{6}\b/)?.[0];
    if (!emailCode) throw new Error('test Brevo fake did not capture verification code');
    return { emailCode };
  };
  const signupOtp = async (c: Client, email: string, phone?: string, invite?: string) => {
    releaseOtpCooldown(email);
    const sent = await c.post('/api/auth/signup/send-otp', { email, ...(phone ? { phone } : {}), invite });
    if (sent.status !== 200) throw new Error(`signup OTP send failed: ${JSON.stringify(sent.body)}`);
    return { challengeId: sent.body.challengeId as string, ...brevoCodes(email, phone) };
  };
  const phoneSetupOtp = async (c: Client, email: string, phone?: string, currentPassword?: string) => {
    releaseOtpCooldown(email);
    const sent = await c.post('/api/auth/phone/send-otp', { ...(phone ? { phone } : {}), currentPassword });
    if (sent.status !== 200) throw new Error(`phone verification OTP send failed: ${JSON.stringify(sent.body)}`);
    return { challengeId: sent.body.challengeId as string, ...brevoCodes(email, phone) };
  };
  const passwordOtp = async (c: Client, email: string, phone?: string, currentPassword?: string) => {
    releaseOtpCooldown(email);
    const sent = await c.post('/api/auth/password/send-otp', { currentPassword });
    if (sent.status !== 200) throw new Error(`password OTP send failed: ${JSON.stringify(sent.body)}`);
    return { challengeId: sent.body.challengeId as string, ...brevoCodes(email, phone) };
  };
  const releaseOtpCooldown = (email: string) => {
    const key = sha256Hex(`${config.appSecret}:otp-destination:email:${email.trim().toLowerCase()}`);
    svc.db.run('UPDATE auth_otp_send_limits SET last_sent_at = ? WHERE destination_hash = ?', new Date(Date.now() - 31_000).toISOString(), key);
  };
  const signup = async (email?: string, name = 'Test User') => {
    const userNo = ++seq;
    email ??= `user${userNo}@example.com`;
    const c = client();
    const phone = `+1555${String(userNo).padStart(7, '0')}`;
    const otp = await signupOtp(c, email, phone);
    const r = await c.post('/api/auth/signup', { email, phone, password: 'a-very-good-password', name, ...otp });
    if (r.status !== 201) throw new Error(`signup failed: ${JSON.stringify(r.body)}`);
    return { client: c, user: r.body.user };
  };
  const workspace = async (o: { name?: string; email?: string } = {}) => {
    const { client: c, user } = await signup(o.email);
    const r = await c.post('/api/workspaces', { name: o.name ?? 'Acme Candles', businessType: 'Handmade candles', timezone: 'Asia/Kolkata', monthlyBudgetUsd: 5 });
    if (r.status !== 201) throw new Error(`workspace failed: ${JSON.stringify(r.body)}`);
    const wid = r.body.workspace.id as string;
    return { client: c, user, wid, w: (p: string) => `/api/w/${wid}${p}` };
  };
  const waitFor = async <T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, timeoutMs = 8000): Promise<T> => {
    const start = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v as T;
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${what}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  return {
    svc,
    config,
    world,
    llm,
    live,
    baseUrl,
    client,
    signup,
    signupOtp,
    phoneSetupOtp,
    passwordOtp,
    brevoCodes,
    workspace,
    waitFor,
    idle: () => svc.queue.idle(15_000),
    close: async () => {
      sockets.close();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
      await svc.shutdown();
      await world.stop();
      await live.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Sign a Meta webhook body the way Meta does. */
export const metaSignature = (body: string | Buffer, secret = META_APP_SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
