import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** What the operating system's key store (Electron safeStorage) offers. Injected, so this file does not need Electron. */
export interface Cipher {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}
export interface AppSecret {
  secret: string;
  created: boolean;
  /** 'os' when the OS key store protects it; 'file-permissions' when only the file's permissions do (no key store on this machine). */
  protection: 'os' | 'file-permissions';
}
export class SecretUnreadable extends Error {
  constructor(readonly file: string) {
    super('The saved key could not be unlocked.');
    this.name = 'SecretUnreadable';
  }
}

const ENC = 'app-secret.enc';
const PLAIN = 'app-secret.txt';
const valid = (s: string) => s.length >= 32 && !/\s/.test(s);

/**
 * The key that locks every token AgentHive stores on this computer (APP_SECRET). It is made once and kept in the OS key store when
 * there is one. If the file exists but cannot be unlocked, this throws instead of making a new key: a new key would silently make
 * every saved app connection unreadable.
 */
export function loadOrCreateAppSecret(dir: string, cipher: Cipher, random: (n: number) => Buffer = randomBytes): AppSecret {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const enc = path.join(dir, ENC);
  const plain = path.join(dir, PLAIN);
  const canEncrypt = cipher.available();

  if (fs.existsSync(enc)) {
    if (!canEncrypt) throw new SecretUnreadable(enc);
    let s: string;
    try {
      s = cipher.decrypt(fs.readFileSync(enc));
    } catch {
      throw new SecretUnreadable(enc);
    }
    if (!valid(s)) throw new SecretUnreadable(enc);
    return { secret: s, created: false, protection: 'os' };
  }
  if (fs.existsSync(plain)) {
    const s = fs.readFileSync(plain, 'utf8').trim();
    if (!valid(s)) throw new SecretUnreadable(plain);
    if (canEncrypt) {
      // The machine now has a key store: move the key into it.
      fs.writeFileSync(enc, cipher.encrypt(s), { mode: 0o600 });
      fs.rmSync(plain, { force: true });
      return { secret: s, created: false, protection: 'os' };
    }
    return { secret: s, created: false, protection: 'file-permissions' };
  }
  const secret = random(48).toString('base64');
  if (canEncrypt) {
    fs.writeFileSync(enc, cipher.encrypt(secret), { mode: 0o600 });
    return { secret, created: true, protection: 'os' };
  }
  fs.writeFileSync(plain, secret, { mode: 0o600 });
  return { secret, created: true, protection: 'file-permissions' };
}

/** Keeps the unreadable key file aside (it is never deleted) so a new key can be made. Saved app connections must be added again. */
export function setAsideAppSecret(dir: string, now = Date.now()): string[] {
  const moved: string[] = [];
  for (const name of [ENC, PLAIN]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) {
      const to = `${f}.unreadable-${now}`;
      fs.renameSync(f, to);
      moved.push(to);
    }
  }
  return moved;
}
