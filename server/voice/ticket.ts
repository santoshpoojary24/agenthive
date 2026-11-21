import crypto from 'node:crypto';
import { safeEqual } from '../lib/crypto.ts';

const key = (secret: string) => crypto.createHash('sha256').update(`voice-ticket:${secret}`).digest();

/** A short-lived pass for one call to open its audio socket. The browser and the phone provider cannot send cookies or headers we control, so the pass travels in the socket address. */
export function signTicket(secret: string, callId: string, ttlSec = 180): string {
  const body = Buffer.from(JSON.stringify({ c: callId, e: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url');
  const sig = crypto.createHmac('sha256', key(secret)).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/** Returns the call id if the pass is genuine and not expired. */
export function verifyTicket(secret: string, ticket: string): string | null {
  const [body, sig] = String(ticket ?? '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', key(secret)).update(body).digest('base64url');
  if (!safeEqual(sig, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { c?: string; e?: number };
    if (!p.c || !p.e || p.e < Date.now() / 1000) return null;
    return p.c;
  } catch {
    return null;
  }
}
