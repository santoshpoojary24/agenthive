import { pathToFileURL } from 'node:url';

/** Messages the setup page may send. Anything else is ignored. */
export const CHANNELS = { state: 'desktop:state', useCloud: 'desktop:use-cloud', useLocal: 'desktop:use-local', retry: 'desktop:retry', changeMode: 'desktop:change-mode', openLog: 'desktop:open-log' } as const;

/** Only the app's own page, loaded from the app's own files, may talk to the main process. */
export function isTrustedSender(frameUrl: string | undefined | null, pagePath: string): boolean {
  if (!frameUrl) return false;
  try {
    const u = new URL(frameUrl);
    u.hash = '';
    u.search = '';
    return u.href === pathToFileURL(pagePath).href;
  } catch {
    return false;
  }
}

export function parseUseCloud(payload: unknown): { url: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const url = (payload as { url?: unknown }).url;
  return typeof url === 'string' && url.length > 0 && url.length <= 300 ? { url } : null;
}
