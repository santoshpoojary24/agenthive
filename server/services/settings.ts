import type { Config } from '../config.ts';
import { randomToken, SecretBox } from '../lib/crypto.ts';
import { type Db, nowIso } from '../db/index.ts';

/** Platform-level secrets such as OAuth client ids. Environment variables win over values saved in the admin UI. */
export const PLATFORM_KEYS = [
  'google.client_id',
  'google.client_secret',
  'meta.app_id',
  'meta.app_secret',
  'meta.verify_token',
  'slack.client_id',
  'slack.client_secret',
  'github.client_id',
  'github.client_secret',
  'notion.client_id',
  'notion.client_secret',
  'razorpay.key_id',
  'razorpay.key_secret',
  'razorpay.webhook_secret',
] as const;
export type PlatformKey = (typeof PLATFORM_KEYS)[number];

export class PlatformSettings {
  constructor(private readonly db: Db, private readonly box: SecretBox, private readonly config: Config) {}

  get(key: PlatformKey): string | undefined {
    const fromEnv = this.config.platform[key];
    if (fromEnv) return fromEnv;
    const row = this.db.get<{ value_enc: string }>('SELECT value_enc FROM system_settings WHERE key = ?', key);
    if (!row) return undefined;
    try {
      return this.box.decrypt(row.value_enc, `setting:${key}`);
    } catch {
      return undefined;
    }
  }

  source(key: PlatformKey): 'env' | 'admin' | 'unset' {
    if (this.config.platform[key]) return 'env';
    return this.db.get('SELECT 1 AS x FROM system_settings WHERE key = ?', key) ? 'admin' : 'unset';
  }

  set(key: PlatformKey, value: string): void {
    if (!value) return this.unset(key);
    this.db.run(
      `INSERT INTO system_settings (key, value_enc, updated_at) VALUES (?,?,?)
       ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
      key,
      this.box.encrypt(value, `setting:${key}`),
      nowIso(),
    );
  }

  unset(key: PlatformKey): void {
    this.db.run('DELETE FROM system_settings WHERE key = ?', key);
  }

  /** Webhook verify token shared with Meta. Generated once so the operator never has to invent one. */
  metaVerifyToken(): string {
    const existing = this.get('meta.verify_token');
    if (existing) return existing;
    const token = randomToken(24);
    this.set('meta.verify_token', token);
    return token;
  }

  /** Safe summary for the admin UI: never returns secret values. */
  summary(): Record<string, { configured: boolean; source: 'env' | 'admin' | 'unset'; preview?: string }> {
    const out: Record<string, { configured: boolean; source: 'env' | 'admin' | 'unset'; preview?: string }> = {};
    for (const k of PLATFORM_KEYS) {
      const v = this.get(k);
      const isId = k.endsWith('client_id') || k.endsWith('app_id') || k.endsWith('key_id');
      out[k] = { configured: Boolean(v), source: this.source(k), preview: v && isId ? v : v ? `••••${v.slice(-4)}` : undefined };
    }
    return out;
  }
}
