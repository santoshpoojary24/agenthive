import crypto from 'node:crypto';

/** Prefixed, URL-safe random id, e.g. agt_3k9f... (no ambiguous chars). */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export function newId(prefix: string, length = 16): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${prefix}_${out}`;
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256Hex = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
export const hmacSha256Hex = (secret: string | Buffer, data: string | Buffer) =>
  crypto.createHmac('sha256', secret).update(data).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // still do a comparison so timing does not leak length equality
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

/* ------------------------------ secrets at rest ------------------------------ */

export class SecretBox {
  private readonly key: Buffer;
  constructor(appSecret: string) {
    // HKDF so any sufficiently long APP_SECRET becomes a uniform 256-bit key
    this.key = Buffer.from(crypto.hkdfSync('sha256', appSecret, 'agenthive-salt-v1', 'agenthive-secretbox', 32));
  }

  encrypt(plaintext: string, aad = ''): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
  }

  decrypt(payload: string, aad = ''): string {
    const [v, iv, tag, ct] = payload.split('.');
    if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Unsupported secret format');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    if (aad) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  }

  encryptJson(value: unknown, aad = ''): string {
    return this.encrypt(JSON.stringify(value), aad);
  }
  decryptJson<T = unknown>(payload: string, aad = ''): T {
    return JSON.parse(this.decrypt(payload, aad)) as T;
  }
}

/* --------------------------------- passwords --------------------------------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`);
    });
  });
}

export function verifyPassword(password: string, stored: string): Promise<boolean> {
  return new Promise((resolve) => {
    const [alg, N, r, p, salt, hash] = stored.split('$');
    if (alg !== 'scrypt' || !salt || !hash) return resolve(false);
    const expected = Buffer.from(hash, 'base64url');
    crypto.scrypt(
      password,
      Buffer.from(salt, 'base64url'),
      expected.length,
      { N: Number(N), r: Number(r), p: Number(p) },
      (err, key) => resolve(!err && crypto.timingSafeEqual(key, expected)),
    );
  });
}

/** PKCE verifier + S256 challenge */
export function pkcePair() {
  const verifier = randomToken(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}
