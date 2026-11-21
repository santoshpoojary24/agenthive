import crypto from 'node:crypto';

/**
 * Time-based one-time passwords (RFC 6238) as used by Google Authenticator, Microsoft Authenticator, Authy, 1Password…
 * SHA-1, 6 digits, 30-second steps: the combination every authenticator app supports.
 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_SECONDS = 30;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Not a valid setup key.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh 160-bit secret, as the base32 text people type into an authenticator app. */
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const off = h[h.length - 1]! & 0xf;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const totpStep = (nowMs = Date.now()) => Math.floor(nowMs / 1000 / STEP_SECONDS);
export const totpCode = (secretB32: string, nowMs = Date.now()) => hotp(base32Decode(secretB32), totpStep(nowMs));

/**
 * Checks a code, allowing one step either side for clock drift. Returns the step the code belongs to, or null.
 * `afterStep` makes a code single-use: anything at or before the last accepted step is refused (replay protection).
 */
export function verifyTotp(secretB32: string, code: string, opts: { nowMs?: number; afterStep?: number } = {}): number | null {
  const clean = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const secret = base32Decode(secretB32);
  const now = totpStep(opts.nowMs);
  let found: number | null = null;
  // Check every candidate so the time taken does not reveal which one matched.
  for (const step of [now - 1, now, now + 1]) {
    const ok = crypto.timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(clean));
    if (ok && step > (opts.afterStep ?? 0) && (found === null || step > found)) found = step;
  }
  return found;
}

export function otpauthUrl(args: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(args.issuer)}:${encodeURIComponent(args.account)}`;
  return `otpauth://totp/${label}?secret=${args.secret}&issuer=${encodeURIComponent(args.issuer)}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}

/* ------------------------------- recovery codes ------------------------------- */

const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // no 0/o/1/l/i
export function newRecoveryCode(): string {
  const bytes = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
/** Lets people type a code with or without the dash, in any case. */
export const normalizeRecoveryCode = (c: string) => String(c ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export const looksLikeRecoveryCode = (c: string) => normalizeRecoveryCode(c).length === 10;
