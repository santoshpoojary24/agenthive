import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { newId, randomToken, SecretBox, sha256Hex, verifyPassword } from '../lib/crypto.ts';
import { AppError, badRequest, conflict, tooMany, unauthorized } from '../lib/errors.ts';
import { looksLikeRecoveryCode, newRecoveryCode, newTotpSecret, normalizeRecoveryCode, otpauthUrl, verifyTotp } from '../lib/totp.ts';
import type { AuditService } from './audit.ts';
import type { AuthService, UserRow } from './auth.ts';
import { LoginGuard, minutesWord, PER_ACCOUNT } from './login-guard.ts';

const CHALLENGE_MINUTES = 5;
const CHALLENGE_TRIES = 5;
const RECOVERY_CODE_COUNT = 10;
const RECENT_SIGN_IN_MINUTES = 15;
export const ISSUER = 'AgentHive';

/** What the person sees in "recent activity". Anything not listed here is not shown. */
const ACTIVITY: Record<string, { label: string; bad?: boolean }> = {
  'user.login': { label: 'Signed in' },
  'user.login_failed': { label: 'Wrong password entered', bad: true },
  'user.password_changed': { label: 'Password changed' },
  'user.password_reset_requested': { label: 'Someone asked for a password reset code by email' },
  'user.password_reset': { label: 'Password reset with a code sent by email; every device was signed out' },
  'security.account_claimed': { label: 'Confirmed with Google: the old password, two-step sign-in and other devices were removed', bad: true },
  'security.locked': { label: 'Sign-in paused after too many wrong attempts', bad: true },
  'security.2fa_enabled': { label: 'Two-step sign-in turned on' },
  'security.2fa_disabled': { label: 'Two-step sign-in turned off', bad: true },
  'security.2fa_failed': { label: 'Wrong two-step code entered', bad: true },
  'security.recovery_used': { label: 'A recovery code was used' },
  'security.recovery_regenerated': { label: 'New recovery codes created' },
  'security.session_revoked': { label: 'A device was signed out' },
  'security.sessions_revoked': { label: 'Signed out of every other device' },
};

export class SecurityService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
  ) {}

  private user(userId: string): UserRow {
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!u) throw unauthorized();
    return u;
  }
  private who = (u: UserRow) => ({ type: 'user' as const, id: u.id, name: u.name });
  private log(u: UserRow, action: string, ip?: string, detail?: unknown) {
    this.audit.log({ actor: this.who(u), action, target: { type: 'user', id: u.id }, detail, ip });
  }

  twoFactorEnabled(userId: string): boolean {
    return Boolean(this.db.get<{ x: number }>('SELECT 1 AS x FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL', userId));
  }

  private recoveryLeft(userId: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL', userId)?.n ?? 0;
  }

  /* ------------------------- checking a second-step code ------------------------- */

  private guardKey = (userId: string) => LoginGuard.key('mfa', userId);

  private assertNotLocked(userId: string) {
    const wait = this.auth.guard.lockedFor([this.guardKey(userId)]);
    if (wait) throw tooMany(`Too many wrong codes. Try again in about ${minutesWord(wait)}.`);
  }

  /**
   * Accepts an authenticator code or a recovery code. An authenticator code works once (a code someone watched you type
   * cannot be replayed), and each recovery code works once. Returns which kind was used, or null.
   */
  private takeSecondFactor(u: UserRow, code: string): 'totp' | 'recovery' | null {
    if (!u.totp_secret_enc || !u.totp_enabled_at) return null;
    if (looksLikeRecoveryCode(code)) {
      const hash = sha256Hex(`${u.id}:${normalizeRecoveryCode(code)}`);
      const row = this.db.get<{ id: string }>('SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', u.id, hash);
      if (!row) return null;
      this.db.run('UPDATE recovery_codes SET used_at = ? WHERE id = ?', nowIso(), row.id);
      return 'recovery';
    }
    const secret = this.box.decrypt(u.totp_secret_enc, `totp:${u.id}`);
    const step = verifyTotp(secret, code, { afterStep: u.totp_last_step });
    if (step === null) return null;
    this.db.run('UPDATE users SET totp_last_step = ? WHERE id = ?', step, u.id);
    return 'totp';
  }

  /* ----------------------------- signing in with it ----------------------------- */

  /** The password was right and two-step sign-in is on: hand back a short-lived ticket instead of a session. */
  createChallenge(userId: string, ip?: string): string {
    this.db.run('DELETE FROM login_challenges WHERE user_id = ?', userId); // one open ticket at a time
    const token = randomToken(32);
    this.db.run('INSERT INTO login_challenges (id, user_id, attempts, ip, expires_at, created_at) VALUES (?,?,0,?,?,?)', sha256Hex(token), userId, ip?.slice(0, 64) ?? null, new Date(Date.now() + CHALLENGE_MINUTES * 60_000).toISOString(), nowIso());
    return token;
  }

  completeChallenge(token: string | undefined, code: string, ip?: string): { user: UserRow; how: 'two_factor' | 'recovery_code'; recoveryCodesLeft: number } {
    const expired = () => new AppError(401, 'challenge_expired', 'That sign-in took too long. Enter your email and password again.');
    if (!token || token.length < 20 || token.length > 200) throw expired();
    const id = sha256Hex(token);
    const row = this.db.get<{ user_id: string; attempts: number; expires_at: string }>('SELECT user_id, attempts, expires_at FROM login_challenges WHERE id = ?', id);
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      if (row) this.db.run('DELETE FROM login_challenges WHERE id = ?', id);
      throw expired();
    }
    this.assertNotLocked(row.user_id);
    const u = this.user(row.user_id);
    const kind = this.takeSecondFactor(u, code);
    if (!kind) {
      const attempts = row.attempts + 1;
      if (attempts >= CHALLENGE_TRIES) this.db.run('DELETE FROM login_challenges WHERE id = ?', id);
      else this.db.run('UPDATE login_challenges SET attempts = ? WHERE id = ?', attempts, id);
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      this.log(u, 'security.2fa_failed', ip);
      if (attempts >= CHALLENGE_TRIES) throw new AppError(401, 'challenge_expired', 'Too many wrong codes. Enter your email and password again.');
      throw unauthorized('That code is not right. Check your authenticator app and try again, or use a recovery code.');
    }
    this.db.run('DELETE FROM login_challenges WHERE id = ?', id);
    this.auth.guard.clear(this.guardKey(u.id));
    if (kind === 'recovery') this.log(u, 'security.recovery_used', ip);
    return { user: u, how: kind === 'recovery' ? 'recovery_code' : 'two_factor', recoveryCodesLeft: this.recoveryLeft(u.id) };
  }

  /** Verifies a current authenticator or recovery code for sensitive account actions (e.g. account deletion). */
  verifySecondFactor(userId: string, code: string, ip?: string): void {
    const u = this.user(userId);
    if (!u.totp_enabled_at) return;
    this.assertNotLocked(u.id);
    if (!this.takeSecondFactor(u, code)) {
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      this.log(u, 'security.2fa_failed', ip);
      throw new AppError(400, 'wrong_code', 'That code is not right.');
    }
    this.auth.guard.clear(this.guardKey(u.id));
  }

  /* ------------------------------ turning it on and off ------------------------------ */

  /**
   * An account that signs in only with Google has no password to ask for, so a stolen session alone could set a password
   * or add its own authenticator and lock the owner out. For such accounts these changes need a sign-in from the last
   * quarter of an hour. Accounts with a password are asked for it instead.
   */
  requireRecentSignIn(userId: string, sessionId: string): void {
    const u = this.user(userId);
    if (u.password_hash) return;
    const row = this.db.get<{ created_at: string }>('SELECT created_at FROM sessions WHERE id = ? AND user_id = ?', sessionId, userId);
    if (!row || Date.now() - new Date(row.created_at).getTime() > RECENT_SIGN_IN_MINUTES * 60_000) {
      throw new AppError(403, 'recent_sign_in_required', 'For your safety, sign out and sign in with Google again, then try this once more. It makes sure it is really you.');
    }
  }

  private async requirePassword(u: UserRow, password: string | undefined) {
    if (!u.password_hash) return; // signed in with Google only: there is no password to ask for
    this.assertNotLocked(u.id);
    if (!password || !(await verifyPassword(password, u.password_hash))) {
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      throw new AppError(400, 'wrong_password', 'That password is not correct.');
    }
  }

  /** Step 1: make a secret. Nothing changes for sign-in until the first code from the app proves it works. */
  async beginSetup(userId: string, password: string | undefined) {
    const u = this.user(userId);
    if (u.totp_enabled_at) throw conflict('Two-step sign-in is already on. Turn it off first to set it up again.');
    await this.requirePassword(u, password);
    const secret = newTotpSecret();
    this.db.run('UPDATE users SET totp_secret_enc = ?, totp_last_step = 0 WHERE id = ?', this.box.encrypt(secret, `totp:${u.id}`), u.id);
    return { secret, otpauthUrl: otpauthUrl({ secret, account: u.email, issuer: ISSUER }) };
  }

  /** Step 2: the person types the first code. Switches it on and shows the recovery codes once. */
  enable(userId: string, code: string, ip?: string): { recoveryCodes: string[] } {
    const u = this.user(userId);
    if (u.totp_enabled_at) throw conflict('Two-step sign-in is already on.');
    if (!u.totp_secret_enc) throw badRequest('Start the setup again to get a new key.');
    this.assertNotLocked(u.id);
    const step = verifyTotp(this.box.decrypt(u.totp_secret_enc, `totp:${u.id}`), code);
    if (step === null) {
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      throw badRequest('That code is not right. Check that the account in your app matches, then try the next code.');
    }
    this.auth.guard.clear(this.guardKey(u.id));
    this.db.run('UPDATE users SET totp_enabled_at = ?, totp_last_step = ? WHERE id = ?', nowIso(), step, u.id);
    const recoveryCodes = this.makeRecoveryCodes(u.id);
    this.log(u, 'security.2fa_enabled', ip);
    return { recoveryCodes };
  }

  private makeRecoveryCodes(userId: string): string[] {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => newRecoveryCode());
    this.db.tx(() => {
      this.db.run('DELETE FROM recovery_codes WHERE user_id = ?', userId);
      for (const c of codes) this.db.run('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?,?,?,?)', newId('rcv'), userId, sha256Hex(`${userId}:${normalizeRecoveryCode(c)}`), nowIso());
    });
    return codes;
  }

  /** Needs the password (when there is one) and a current code, so a stolen session alone cannot switch protection off. */
  async disable(userId: string, password: string | undefined, code: string, keepSessionId: string, ip?: string): Promise<void> {
    const u = this.user(userId);
    if (!u.totp_enabled_at) throw conflict('Two-step sign-in is not on.');
    await this.requirePassword(u, password);
    // Read the account again now: the password check above waits, and a code that was spent meanwhile (by a second
    // request carrying the same code) must count as spent here too.
    const fresh = this.user(userId);
    if (!fresh.totp_enabled_at) throw conflict('Two-step sign-in is not on.');
    this.assertNotLocked(u.id);
    if (!this.takeSecondFactor(fresh, code)) {
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      throw badRequest('That code is not right.');
    }
    this.auth.guard.clear(this.guardKey(u.id));
    this.db.tx(() => {
      this.db.run('UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = 0 WHERE id = ?', u.id);
      this.db.run('DELETE FROM recovery_codes WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM login_challenges WHERE user_id = ?', u.id);
    });
    this.auth.revokeOtherSessions(u.id, keepSessionId);
    this.log(u, 'security.2fa_disabled', ip);
  }

  async regenerateRecoveryCodes(userId: string, password: string | undefined, code: string, ip?: string): Promise<{ recoveryCodes: string[] }> {
    const u = this.user(userId);
    if (!u.totp_enabled_at) throw conflict('Turn on two-step sign-in first.');
    await this.requirePassword(u, password);
    const fresh = this.user(userId); // see disable(): the check above waits, so read the account again
    if (!fresh.totp_enabled_at) throw conflict('Turn on two-step sign-in first.');
    this.assertNotLocked(u.id);
    if (!this.takeSecondFactor(fresh, code)) {
      this.auth.guard.fail(this.guardKey(u.id), PER_ACCOUNT);
      throw badRequest('That code is not right.');
    }
    this.auth.guard.clear(this.guardKey(u.id));
    const recoveryCodes = this.makeRecoveryCodes(u.id);
    this.log(u, 'security.recovery_regenerated', ip);
    return { recoveryCodes };
  }

  /* ------------------------------ the Security page ------------------------------ */

  overview(userId: string, currentSessionId: string) {
    const u = this.user(userId);
    const activity = this.db
      .all<{ action: string; ip: string | null; created_at: string }>(
        `SELECT action, ip, created_at FROM audit_log WHERE target_type = 'user' AND target_id = ? AND (action LIKE 'security.%' OR action IN ('user.login','user.login_failed','user.password_changed','user.password_reset_requested','user.password_reset')) ORDER BY id DESC LIMIT 30`,
        userId,
      )
      .filter((a) => ACTIVITY[a.action])
      .map((a) => ({ label: ACTIVITY[a.action]!.label, bad: Boolean(ACTIVITY[a.action]!.bad), at: a.created_at, ip: a.ip }));
    return {
      hasPassword: Boolean(u.password_hash),
      passwordChangedAt: u.password_changed_at,
      twoFactor: { enabled: Boolean(u.totp_enabled_at), since: u.totp_enabled_at, recoveryCodesLeft: u.totp_enabled_at ? this.recoveryLeft(u.id) : 0 },
      sessions: this.auth.listSessions(userId, currentSessionId),
      activity,
    };
  }
}
