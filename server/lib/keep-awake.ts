import { describeNetworkError } from './http.ts';
import type { Logger } from './logger.ts';

/**
 * Keeps a free Render web service from going to sleep.
 *
 * Render puts a free service to sleep after 15 minutes without inbound traffic. While the service is running it can create
 * that traffic itself: every few minutes it asks for its own public address, the request travels through Render's
 * network like any visitor's, and the 15-minute clock starts again. The page it asks for, /healthz, does no database work.
 *
 * What this cannot do: wake a service that is already asleep (nothing is running to send the request) or stop Render from
 * restarting it. After a deploy or a restart it simply starts doing its job again. An outside uptime checker on /healthz
 * covers that gap, see docs/SPEED.md.
 *
 * It is on when Render's own RENDER_EXTERNAL_URL is set. KEEP_AWAKE=0 switches it off (paid plans never sleep),
 * KEEP_AWAKE=1 turns it on for another host (using APP_URL), KEEP_AWAKE_URL overrides the address and
 * KEEP_AWAKE_MINUTES the interval (1 to 14, default 10).
 */

export const DEFAULT_MINUTES = 10;
const OFF = new Set(['0', 'false', 'off', 'no']);
const ON = new Set(['1', 'true', 'on', 'yes']);
const ATTEMPT_TIMEOUT_MS = 20_000;
const FIRST_PING_MS = 30_000;

export interface KeepAwakeTarget {
  /** The page that is requested, always the public address. */
  url: string;
  intervalMs: number;
}

/** Decides from the environment whether to run and where to ask. Returns null when it should stay off. */
export function keepAwakeTarget(env: NodeJS.ProcessEnv = process.env): KeepAwakeTarget | null {
  const flag = (env.KEEP_AWAKE ?? '').trim().toLowerCase();
  if (OFF.has(flag)) return null;
  const base = (env.KEEP_AWAKE_URL || (ON.has(flag) ? env.APP_URL : '') || env.RENDER_EXTERNAL_URL || '').trim();
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const minutes = Number(env.KEEP_AWAKE_MINUTES);
  const clamped = Number.isFinite(minutes) && minutes > 0 ? Math.min(14, Math.max(1, minutes)) : DEFAULT_MINUTES;
  return { url: `${url.origin}/healthz`, intervalMs: Math.round(clamped * 60_000) };
}

export interface KeepAwakeStatus {
  url: string;
  intervalMs: number;
  pings: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
  /** Failed pings in a row; 0 after any success. */
  failuresInARow: number;
}

export interface KeepAwake {
  status(): KeepAwakeStatus;
  stop(): void;
}

export interface KeepAwakeOptions {
  env?: NodeJS.ProcessEnv;
  log: Logger;
  fetcher?: typeof fetch;
  /** Tests only: ask sooner and more often than a real host would. */
  timing?: { firstMs?: number; intervalMs?: number };
}

/** Starts the keeper when the environment asks for it. Returns null (and does nothing) otherwise. */
export function startKeepAwake(opts: KeepAwakeOptions): KeepAwake | null {
  const target = keepAwakeTarget(opts.env ?? process.env);
  if (!target) return null;
  const { log } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const intervalMs = opts.timing?.intervalMs ?? target.intervalMs;
  const firstMs = opts.timing?.firstMs ?? Math.min(FIRST_PING_MS, intervalMs);
  const state: KeepAwakeStatus = { url: target.url, intervalMs, pings: 0, lastOkAt: null, lastFailAt: null, failuresInARow: 0 };
  const host = new URL(target.url).host;
  const minutes = Math.round(intervalMs / 60_000);
  const every = minutes === 1 ? 'minute' : `${minutes} minutes`;
  const stopper = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const ping = async () => {
    const started = Date.now();
    state.pings++;
    try {
      const res = await fetcher(target.url, {
        headers: { 'user-agent': 'AgentHive-keep-awake', accept: 'application/json' },
        signal: AbortSignal.any([stopper.signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]),
        redirect: 'manual',
      });
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) throw new HttpAnswer(res.status);
      const recovered = state.failuresInARow >= 3;
      const first = state.lastOkAt === null;
      state.lastOkAt = Date.now();
      state.failuresInARow = 0;
      if (recovered) log.info('keep-awake: the public address answers again');
      else if (first) log.info(`keep-awake: working. ${host} answered in ${Date.now() - started} ms; it will ask again every ${every} so the free instance does not sleep.`);
      else log.debug('keep-awake: ok', { ms: Date.now() - started });
    } catch (e) {
      if (stopped) return;
      state.lastFailAt = Date.now();
      state.failuresInARow++;
      const why = e instanceof HttpAnswer ? e.message : describeNetworkError(e, host, ATTEMPT_TIMEOUT_MS).reason;
      // One failure is noise; a few in a row mean the service cannot reach itself, which is worth saying (then now and then).
      if (state.failuresInARow === 3 || (state.failuresInARow > 3 && state.failuresInARow % 10 === 0)) {
        log.warn(`keep-awake: ${state.failuresInARow} requests to its own public address failed (${why}). The instance may sleep after 15 quiet minutes. Point an outside uptime checker at ${target.url} as a backup.`);
      } else {
        log.debug('keep-awake: request failed', { why });
      }
    }
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(async () => {
      await ping();
      schedule(intervalMs);
    }, delay);
    timer.unref(); // never the reason the process stays alive
  };
  schedule(firstMs);
  log.info(`keep-awake: on. ${host}/healthz is requested every ${every} (set KEEP_AWAKE=0 to switch this off).`);

  return {
    status: () => ({ ...state }),
    stop() {
      stopped = true;
      stopper.abort();
      if (timer) clearTimeout(timer);
    },
  };
}

class HttpAnswer extends Error {
  constructor(status: number) {
    super(`it answered with HTTP ${status}`);
  }
}
