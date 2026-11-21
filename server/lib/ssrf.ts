import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { badRequest } from './errors.ts';

/** An IPv6 address as eight 16-bit numbers, or null if it cannot be read. */
function expandIPv6(ip: string): number[] | null {
  let v = ip.toLowerCase().split('%')[0] ?? '';
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (dotted) {
    if (!net.isIPv4(dotted[1]!)) return null;
    const [a, b, c, d] = dotted[1]!.split('.').map(Number) as [number, number, number, number];
    v = v.slice(0, v.length - dotted[1]!.length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const halves = v.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const parts = [...head, ...Array(fill).fill('0'), ...tail];
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

/** True for loopback, private, link-local, CGNAT, multicast, metadata and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const g = expandIPv6(ip);
    if (!g) return true;
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
    if (zeros(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if (zeros(5) && g[5] === 0xffff) return isPrivateAddress(v4(g[6], g[7])); // ::ffff:a.b.c.d (IPv4 inside IPv6)
    if (zeros(6)) return true; // ::a.b.c.d, the old IPv4-compatible form
    if (g[0] === 0x64 && g[1] === 0xff9b) return g.slice(2, 6).some((x) => x !== 0) ? true : isPrivateAddress(v4(g[6], g[7])); // NAT64: 64:ff9b::/96 maps onto IPv4, 64:ff9b:1::/48 is local-use
    if (g[0] === 0x2002) return isPrivateAddress(v4(g[1], g[2])); // 6to4 carries an IPv4 address too
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo and documentation ranges
    if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (retired but not public)
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true;
}

const BLOCKED_HOSTS = /(^localhost$|\.localhost$|\.local$|\.internal$|\.lan$|^metadata\.google\.internal$)/i;

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivate?: boolean;
  allowHttp?: boolean;
}

export interface SafeFetchResult {
  status: number;
  headers: Record<string, string>;
  text: string;
  /** The body exactly as received (use this for videos and other files; `text` is only right for text). */
  bytes: Buffer;
  url: string;
  json<T = unknown>(): T;
}

export function validateUrlShape(raw: string, opts: { allowHttp?: boolean; allowPrivate?: boolean } = {}): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest('That is not a valid URL.');
  }
  if (u.protocol !== 'https:' && !(opts.allowHttp && u.protocol === 'http:')) {
    throw badRequest('Only https:// URLs are allowed.');
  }
  if (u.username || u.password) throw badRequest('URLs with embedded credentials are not allowed.');
  if (!opts.allowPrivate) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (BLOCKED_HOSTS.test(host)) throw badRequest('That address is not allowed (internal hostname).');
    if (net.isIP(host) && isPrivateAddress(host)) throw badRequest('That address is not allowed (private network).');
  }
  return u;
}

/**
 * Outbound request guard for user-controlled URLs (HTTP node, URL ingestion, outgoing webhooks).
 * Validates the *resolved* address at connect time, so DNS rebinding cannot reach internal hosts.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}, redirects = 0): Promise<SafeFetchResult> {
  const allowPrivate = Boolean(opts.allowPrivate);
  const u = validateUrlShape(rawUrl, { allowHttp: opts.allowHttp, allowPrivate });
  const isHttps = u.protocol === 'https:';
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const lib = isHttps ? https : http;

  return new Promise<SafeFetchResult>((resolve, reject) => {
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: opts.method || 'GET',
        headers: { 'user-agent': 'AgentHive/1.0', accept: '*/*', ...(opts.headers || {}) },
        timeout: opts.timeoutMs ?? 15_000,
        lookup: (hostname, options, cb) => {
          dns.lookup(hostname, { ...(options as object), all: true }, (err, addresses) => {
            if (err) return (cb as any)(err);
            const list = addresses as unknown as { address: string; family: number }[];
            const bad = !allowPrivate && list.find((a) => isPrivateAddress(a.address));
            if (bad) return (cb as any)(new Error('Blocked: the host resolves to a private network address.'));
            const first = list[0];
            if ((options as any)?.all) return (cb as any)(null, list);
            (cb as any)(null, first.address, first.family);
          });
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= (opts.maxRedirects ?? 3)) return reject(badRequest('Too many redirects.'));
          const next = new URL(res.headers.location, u).toString();
          const method = status === 303 || ((status === 301 || status === 302) && opts.method === 'POST') ? 'GET' : opts.method;
          // Credentials meant for one site must not follow a redirect to another: keep only harmless headers across origins.
          const sameOrigin = new URL(next).origin === u.origin;
          const headers = sameOrigin ? opts.headers : Object.fromEntries(Object.entries(opts.headers ?? {}).filter(([k]) => /^(accept|accept-language|content-type|user-agent)$/i.test(k)));
          return safeFetch(next, { ...opts, headers, method, body: method === 'GET' ? undefined : opts.body }, redirects + 1).then(resolve, reject);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            req.destroy(new Error('Response too large.'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
          resolve({ status, headers, text, bytes, url: u.toString(), json: <T>() => JSON.parse(text) as T });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out.')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
