import { AgentHiveApi, ApiError, type DevicePoll, type DeviceStart, type FetchLike } from './api.ts';

export interface DeviceFlowHooks {
  /** Show the person the code and open the browser. Called once, right after the code is made. */
  onCode(start: DeviceStart): void | Promise<void>;
  /** Wait this many milliseconds (replaced in tests so they do not really wait). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  fetch?: FetchLike;
}

export type DeviceResult = Extract<DevicePoll, { status: 'approved' }>;

const realSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    });
  });

/**
 * Signs in without a password: ask for a code, let the person approve it in the browser, then collect the token.
 * Resolves with the approved sign-in, or throws an ApiError with a plain message (declined, expired, unreachable).
 * Cancelling (the signal) throws an AbortError.
 */
export async function runDeviceFlow(base: string, deviceName: string, hooks: DeviceFlowHooks): Promise<DeviceResult> {
  const sleep = hooks.sleep ?? realSleep;
  const start = await AgentHiveApi.startDevice(base, deviceName, hooks.fetch);
  await hooks.onCode(start);
  let waitMs = Math.max(1, start.intervalSec) * 1000;
  const deadline = Date.now() + start.expiresInSec * 1000;
  for (;;) {
    await sleep(waitMs, hooks.signal);
    if (hooks.signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    let poll: DevicePoll;
    try {
      poll = await AgentHiveApi.pollDevice(base, start.deviceCode, hooks.fetch);
    } catch (e) {
      // One bad moment on the network should not end the sign-in; asking too often (429) means slow down.
      if (e instanceof ApiError && (e.code === 'unreachable' || e.status === 429)) {
        waitMs = Math.min(waitMs + 2000, 15_000);
        if (Date.now() > deadline) throw new ApiError(0, 'expired', 'The sign-in code expired. Start again.');
        continue;
      }
      throw e;
    }
    switch (poll.status) {
      case 'approved':
        return poll;
      case 'denied':
        throw new ApiError(0, 'denied', 'The sign-in was declined in the browser.');
      case 'expired':
        throw new ApiError(0, 'expired', 'The sign-in code expired. Start again.');
      case 'slow_down':
        waitMs = Math.min(waitMs + 2000, 15_000);
        break;
      default:
        if (Date.now() > deadline) throw new ApiError(0, 'expired', 'The sign-in code expired. Start again.');
    }
  }
}
