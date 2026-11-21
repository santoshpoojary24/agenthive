// Which addresses the app may talk to and open. Pure functions, so the rules can be tested without Electron.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
export const isLoopbackHost = (host: string) => LOOPBACK.has(host.toLowerCase()) || host.toLowerCase().endsWith('.localhost');

export type ParsedServer = { ok: true; origin: string } | { ok: false; reason: string };

/**
 * Turns what a person typed ("agents.mycompany.com", "https://agents.mycompany.com/login") into the server's address, or says
 * why it can not be used. Only the origin is kept. A plain-http address is accepted only for this computer.
 */
export function parseServerUrl(input: string): ParsedServer {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, reason: 'Type the address of your AgentHive server.' };
  if (/\s/.test(raw)) return { ok: false, reason: 'An address cannot contain spaces.' };
  let text = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]*:\d+(\/|$)/.test(text) && !/^(localhost|\[)/i.test(text)) return { ok: false, reason: 'Use an https:// address.' };
    const hostPart = text.split(/[/?#]/)[0]!.replace(/:\d+$/, '');
    text = `${isLoopbackHost(hostPart) ? 'http' : 'https'}://${text}`;
  }
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: 'That does not look like a web address.' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'Use an https:// address.' };
  if (u.username || u.password) return { ok: false, reason: 'Leave the user name and password out of the address.' };
  if (!u.hostname) return { ok: false, reason: 'That does not look like a web address.' };
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) return { ok: false, reason: 'Use https:// so your sign-in and customers’ messages are protected on the way.' };
  if (u.hostname !== 'localhost' && !u.hostname.includes('.') && !u.hostname.includes(':')) return { ok: false, reason: 'That does not look like a web address (it needs a dot, like agents.example.com).' };
  return { ok: true, origin: u.origin };
}

/** Sign-in pages of the apps people connect. The window may follow a link there and back; nothing else leaves the app. */
export const SIGN_IN_HOSTS = ['accounts.google.com', 'google.com', 'github.com', 'slack.com', 'instagram.com', 'facebook.com', 'notion.so', 'x.com', 'twitter.com', 'login.microsoftonline.com', 'api.notion.com'];

const hostMatches = (host: string, base: string) => host === base || host.endsWith(`.${base}`);
export const isSignInHost = (host: string) => SIGN_IN_HOSTS.some((b) => hostMatches(host.toLowerCase(), b));

export type NavDecision = 'allow' | 'external' | 'deny';

/** What to do when the window is about to go to `rawUrl`: stay (allow), hand it to the person's browser (external), or refuse. */
export function navigationPolicy(rawUrl: string, serverOrigin: string): NavDecision {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return 'deny';
  }
  if (u.protocol === 'mailto:' || u.protocol === 'tel:') return 'external';
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'deny'; // file:, javascript:, data:, chrome:, devtools: ...
  if (u.username || u.password) return 'deny';
  if (u.origin === serverOrigin) return 'allow';
  if (u.protocol === 'https:' && isSignInHost(u.hostname)) return 'allow';
  return 'external';
}

/** Only the app's own server may use the microphone, notifications and the clipboard. Everything else is refused. */
export const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);
export function permissionAllowed(permission: string, requestingUrl: string, serverOrigin: string): boolean {
  if (!ALLOWED_PERMISSIONS.has(permission)) return false;
  try {
    return new URL(requestingUrl).origin === serverOrigin;
  } catch {
    return false;
  }
}

/** A link may be opened in the person's browser only if it is an ordinary web or mail link. */
export function safeExternalUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') return u.href;
  } catch {
    /* fall through */
  }
  return null;
}
