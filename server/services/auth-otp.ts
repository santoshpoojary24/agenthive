import { randomInt, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { nowIso } from '../db/index.ts';
import { newId, sha256Hex } from '../lib/crypto.ts';
import { resolveBrevoSender, sendBrevoEmail, hasBrevoSmtpFallback } from '../lib/brevo.ts';
import { type Fetcher, UpstreamError } from '../lib/http.ts';
import { badRequest, tooMany, unavailable } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';

export type AuthOtpPurpose = 'signup' | 'phone_setup' | 'password_change' | 'password_reset';

interface ChallengeRow {
  id: string;
  purpose: AuthOtpPurpose;
  user_id: string | null;
  email: string;
  phone: string;
  email_code_hash: string;
  phone_code_hash: string;
  email_attempts: number;
  phone_attempts: number;
  email_verified_at: string | null;
  phone_verified_at: string | null;
  expires_at: string;
  consumed_at: string | null;
}

export interface AuthOtpReceipt {
  challengeId: string;
  expiresAt: string;
  maskedEmail: string;
  maskedPhone?: string;
  channel: 'email';
}

const CODE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_SENDS_PER_DESTINATION_PER_HOUR = 5;
const SEND_COOLDOWN_MS = 30_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeE164(input: string): string | null {
  const phone = input.trim();
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

function normalizeOptionalPhone(input?: string): string {
  const raw = input?.trim();
  if (!raw) return '';
  const phone = normalizeE164(raw);
  if (!phone) throw badRequest('Enter a phone number in international format, including the + and country code.');
  return phone;
}

function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  if (!name || !domain) return email;
  return `${name.slice(0, 1)}${'*'.repeat(Math.min(Math.max(name.length - 1, 2), 6))}@${domain}`;
}

function maskPhone(phone: string): string {
  return `${phone.slice(0, 3)}${'*'.repeat(Math.max(0, phone.length - 5))}${phone.slice(-2)}`;
}

export class AuthOtpService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly fetcher: Fetcher,
    private readonly log: Logger,
  ) {}

  private hash(id: string, purpose: AuthOtpPurpose, channel: 'email' | 'phone', code: string): string {
    return sha256Hex(`${this.config.appSecret}:${id}:${purpose}:${channel}:${code}`);
  }

  private matches(expected: string, actual: string): boolean {
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(actual, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Makes a code and emails it. With `deliver: false` everything happens except the email: the forgot-password page uses this
   * for an address that has no account, so the answer (and the five-tries limit that follows) is the same whether or not one exists.
   */
  async issue(input: { purpose: AuthOtpPurpose; email: string; phone?: string; userId?: string; deliver?: boolean }): Promise<AuthOtpReceipt> {
    const email = input.email.trim().toLowerCase();
    const phone = normalizeOptionalPhone(input.phone);
    if (!EMAIL_RE.test(email) || email.length > 200) throw badRequest('Enter a valid email address.');

    const brevo = this.config.brevo;
    if (!brevo?.senderName || (!brevo.apiKey && !hasBrevoSmtpFallback(this.config))) {
      throw unavailable('Email verification is not configured. Contact the server administrator.', 'otp_unavailable');
    }
    let sender;
    try {
      sender = await resolveBrevoSender(this.config, this.fetcher, this.log, { throwOnApiError: true });
    } catch (error) {
      this.log.error('auth OTP sender resolution failed', {
        purpose: input.purpose,
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      throw unavailable('Verification code could not be sent. Check the Brevo settings and try again.', 'otp_delivery_failed');
    }
    if (!sender) {
      throw unavailable('Email verification is not configured. Contact the server administrator.', 'otp_unavailable');
    }

    const id = newId('otp');
    const emailCode = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
    this.db.tx(() => {
      const now = nowIso();
      const cutoff = new Date(Date.now() - 60 * 60_000).toISOString();
      this.db.run('DELETE FROM auth_otp_send_limits WHERE window_started_at < ?', new Date(Date.now() - 24 * 60 * 60_000).toISOString());
      const key = sha256Hex(`${this.config.appSecret}:otp-destination:email:${email}`);
      this.db.run(
        `INSERT INTO auth_otp_send_limits (destination_hash, window_started_at, sends, last_sent_at) VALUES (?,?,0,NULL)
         ON CONFLICT(destination_hash) DO UPDATE SET destination_hash = excluded.destination_hash`,
        key,
        now,
      );
      const sendLimit = this.db.get<{ last_sent_at: string | null; window_started_at: string; sends: number }>(
        'SELECT last_sent_at, window_started_at, sends FROM auth_otp_send_limits WHERE destination_hash = ?',
        key,
      )!;
      if (sendLimit.last_sent_at) {
        const wait = Math.ceil((new Date(sendLimit.last_sent_at).getTime() + SEND_COOLDOWN_MS - Date.now()) / 1000);
        if (wait > 0) throw tooMany(`Wait ${wait} second${wait === 1 ? '' : 's'} before requesting another verification code.`);
      }
      this.db.run(
        `INSERT INTO auth_otp_send_limits (destination_hash, window_started_at, sends, last_sent_at) VALUES (?,?,1,?)
         ON CONFLICT(destination_hash) DO UPDATE SET
           sends = CASE WHEN auth_otp_send_limits.window_started_at <= ? THEN 1 ELSE auth_otp_send_limits.sends + 1 END,
           window_started_at = CASE WHEN auth_otp_send_limits.window_started_at <= ? THEN excluded.window_started_at ELSE auth_otp_send_limits.window_started_at END,
           last_sent_at = excluded.last_sent_at`,
        key,
        now,
        now,
        cutoff,
        cutoff,
      );
      const sends = this.db.get<{ sends: number }>('SELECT sends FROM auth_otp_send_limits WHERE destination_hash = ?', key)!.sends;
      if (sends > MAX_SENDS_PER_DESTINATION_PER_HOUR) throw tooMany('Too many verification code requests. Wait an hour before trying again.');

      this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE expires_at <= ? AND consumed_at IS NULL', now, now);
      if (input.userId) {
        this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE purpose = ? AND user_id = ? AND consumed_at IS NULL', now, input.purpose, input.userId);
      } else {
        this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE purpose = ? AND email = ? AND consumed_at IS NULL', now, input.purpose, email);
      }

      this.db.run(
        `INSERT INTO auth_otp_challenges
         (id, purpose, user_id, email, phone, email_code_hash, phone_code_hash, phone_verified_at, created_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id,
        input.purpose,
        input.userId ?? null,
        email,
        phone,
        this.hash(id, input.purpose, 'email', emailCode),
        '',
        now,
        createdAt,
        expiresAt,
      );
    });

    const reset = input.purpose === 'password_reset';
    const emailText = reset
      ? `Your AgentHive password reset code is ${emailCode}. Enter it on the page where you asked to reset your password. It expires in 10 minutes and works once.\n\nIf you did not ask to reset your password, ignore this email: your password has not changed and nobody can use this code without it.`
      : `Your AgentHive verification code is ${emailCode}. It expires in 10 minutes. If you did not request this, you can ignore this email.`;
    try {
      if (input.deliver !== false) {
        await sendBrevoEmail(
          this.config,
          this.fetcher,
          {
            toEmail: email,
            subject: reset ? 'Your AgentHive password reset code' : 'Your AgentHive verification code',
            text: emailText,
            from: sender,
          },
          this.log,
        );
      }
    } catch (error) {
      this.db.run('DELETE FROM auth_otp_challenges WHERE id = ?', id);
      this.log.error('auth OTP delivery failed', {
        purpose: input.purpose,
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      throw unavailable('Verification code could not be sent. Check the Brevo settings and try again.', 'otp_delivery_failed');
    }

    return {
      challengeId: id,
      expiresAt,
      maskedEmail: maskEmail(email),
      ...(phone ? { maskedPhone: maskPhone(phone) } : {}),
      channel: 'email',
    };
  }

  verify(input: {
    challengeId: string;
    purpose: AuthOtpPurpose;
    userId?: string;
    email: string;
    phone?: string;
    emailCode: string;
    phoneCode?: string;
  }): void {
    const email = input.email.trim().toLowerCase();
    const phone = normalizeOptionalPhone(input.phone);

    const result = this.db.tx(() => {
      const row = this.db.get<ChallengeRow>('SELECT * FROM auth_otp_challenges WHERE id = ?', input.challengeId);
      if (
        !row ||
        row.consumed_at ||
        row.purpose !== input.purpose ||
        row.email !== email ||
        (row.phone && row.phone !== phone) ||
        row.user_id !== (input.userId ?? null)
      ) {
        return 'invalid';
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE id = ?', nowIso(), row.id);
        return 'expired';
      }

      const emailOk = Boolean(row.email_verified_at) || this.matches(row.email_code_hash, this.hash(row.id, row.purpose, 'email', input.emailCode));
      const phoneOk = !row.phone_code_hash || Boolean(row.phone_verified_at) || (Boolean(input.phoneCode) && this.matches(row.phone_code_hash, this.hash(row.id, row.purpose, 'phone', input.phoneCode!)));
      if (!emailOk || !phoneOk) {
        if (!emailOk) this.db.run('UPDATE auth_otp_challenges SET email_attempts = email_attempts + 1 WHERE id = ?', row.id);
        if (!phoneOk) this.db.run('UPDATE auth_otp_challenges SET phone_attempts = phone_attempts + 1 WHERE id = ?', row.id);
        const attempts = this.db.get<{ email_attempts: number; phone_attempts: number }>(
          'SELECT email_attempts, phone_attempts FROM auth_otp_challenges WHERE id = ?',
          row.id,
        )!;
        if (attempts.email_attempts >= MAX_ATTEMPTS || attempts.phone_attempts >= MAX_ATTEMPTS) {
          this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE id = ?', nowIso(), row.id);
          return 'locked';
        }
        return 'wrong';
      }

      const consumed = this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL', nowIso(), row.id).changes;
      return consumed === 1 ? 'ok' : 'invalid';
    });

    if (result === 'expired') throw badRequest('Verification code expired. Request a new code.');
    if (result === 'locked') throw tooMany('Too many incorrect verification codes. Request a new code.');
    if (result !== 'ok') throw badRequest(result === 'wrong' ? 'The verification code is incorrect.' : 'This verification request is no longer valid. Request a new code.');
  }
}
