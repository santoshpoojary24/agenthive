import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { hashPassword, newId, randomToken, sha256Hex, verifyPassword } from '../lib/crypto.ts';
import { describeDevice } from '../lib/device.ts';
import { AppError, badRequest, conflict, tooMany, unauthorized } from '../lib/errors.ts';
import { checkPassword } from '../lib/password-policy.ts';
import type { AuditService } from './audit.ts';
import { LoginGuard, minutesWord, PER_ACCOUNT, PER_ADDRESS } from './login-guard.ts';

/** However active someone is, a sign-in never lasts longer than this. */
const ABSOLUTE_SESSION_DAYS = 90;

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string | null;
  google_sub: string | null;
  avatar_url: string | null;
  is_platform_admin: number;
  created_at: string;
  last_login_at: string | null;
  totp_secret_enc: string | null;
  totp_enabled_at: string | null;
  totp_last_step: number;
  password_changed_at: string | null;
  email_verified_at: string | null;
  phone: string | null;
  phone_verified_at: string | null;
  phone_verification_required: number;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  isPlatformAdmin: boolean;
  hasPassword: boolean;
  twoFactor: boolean;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  requiresPhoneVerification: boolean;
  sessionId: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Used so unknown emails cost the same time as wrong passwords (no account enumeration by timing).
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export function publicUser(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    avatarUrl: u.avatar_url,
    isPlatformAdmin: Boolean(u.is_platform_admin),
    hasPassword: Boolean(u.password_hash),
    twoFactor: Boolean(u.totp_enabled_at),
    emailVerified: Boolean(u.email_verified_at),
    phone: u.phone,
    phoneVerified: Boolean(u.phone_verified_at),
    requiresPhoneVerification: Boolean(u.phone_verification_required && !u.phone_verified_at),
  };
}

export class AuthService {
  readonly guard: LoginGuard;
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly audit: AuditService,
  ) {
    this.guard = new LoginGuard(db);
  }

  userCount(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0;
  }

  /** True when a brand-new visitor may create an account without an invite. */
  signupOpen(): boolean {
    return this.config.allowSignup || this.userCount() === 0;
  }

  private validateCredentials(email: string, password: string | undefined, name: string) {
    if (!EMAIL_RE.test(email) || email.length > 200) throw badRequest('Enter a valid email address.');
    if (!name.trim()) throw badRequest('Enter your name.');
    if (password !== undefined) {
      const problem = checkPassword(password, { email, name });
      if (problem) throw badRequest(problem);
    }
  }

  validateSignupCredentials(email: string, password: string, name: string): void {
    this.validateCredentials(email.trim().toLowerCase(), password, name.trim());
  }

  async signup(input: { email: string; phone?: string; password: string; name: string; inviteEmail?: string }): Promise<UserRow> {
    const email = input.email.trim().toLowerCase();
    const phone = input.phone?.trim() || null;
    const name = input.name.trim().slice(0, 100);
    this.validateCredentials(email, input.password, name);
    const invited = input.inviteEmail && input.inviteEmail.toLowerCase() === email;
    if (!this.signupOpen() && !invited) throw new AppError(403, 'signup_closed', 'Sign-ups are closed on this server. Ask an admin for an invite.');
    if (this.db.get('SELECT 1 AS x FROM users WHERE email = ?', email)) throw conflict('An account with this email already exists. Try signing in.');
    const hash = await hashPassword(input.password);
    const id = newId('usr');
    const first = this.userCount() === 0;
    try {
      const verifiedAt = nowIso();
      this.db.run(
        'INSERT INTO users (id, email, name, phone, phone_verified_at, email_verified_at, password_hash, is_platform_admin, created_at, last_login_at, password_changed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        id,
        email,
        name,
        phone,
        null,
        verifiedAt,
        hash,
        first ? 1 : 0,
        verifiedAt,
        verifiedAt,
        verifiedAt,
      );
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) throw conflict('An account with this email already exists. Try signing in.');
      throw e;
    }
    this.audit.log({ actor: { type: 'user', id, name }, action: 'user.signup', target: { type: 'user', id }, detail: { firstUser: first } });
    return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id)!;
  }

  /**
   * Checks an email and password. Repeated misses lock the account (and, more loosely, the network address) for a
   * while, and an email with no account is counted the same way so nothing reveals whether one exists.
   */
  async login(emailRaw: string, password: string, ip = ''): Promise<UserRow> {
    const email = emailRaw.trim().toLowerCase();
    const acct = LoginGuard.key('acct', email);
    const net = LoginGuard.key('ip', ip || 'unknown');
    const wait = this.guard.lockedFor([acct, net]);
    if (wait) throw tooMany(`Too many failed sign-in attempts. Try again in about ${minutesWord(wait)}.`);
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', email);
    const ok = await verifyPassword(password ?? '', u?.password_hash ?? DUMMY_HASH);
    if (!u || !u.password_hash || !ok) {
      const locked = this.guard.fail(acct, PER_ACCOUNT);
      this.guard.fail(net, PER_ADDRESS);
      this.audit.log({ actor: { type: 'system' }, action: 'user.login_failed', target: u ? { type: 'user', id: u.id } : undefined, detail: { emailHash: sha256Hex(email.trim().toLowerCase()).slice(0, 16) }, ip: ip || undefined });
      if (locked && u) this.audit.log({ actor: { type: 'system' }, action: 'security.locked', target: { type: 'user', id: u.id }, detail: { minutes: Math.ceil(locked / 60) }, ip: ip || undefined });
      if (locked) throw tooMany(`Too many failed sign-in attempts. Try again in about ${minutesWord(locked)}.`);
      throw unauthorized('That email and password do not match.');
    }
    this.guard.clear(acct);
    return u;
  }

  /** Records that a sign-in finished (a session was started), for the person's "recent activity". */
  recordSignIn(user: { id: string; name: string }, ip: string | undefined, how: 'password' | 'google' | 'two_factor' | 'recovery_code'): void {
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), user.id);
    this.audit.log({ actor: { type: 'user', id: user.id, name: user.name }, action: 'user.login', target: { type: 'user', id: user.id }, detail: { how }, ip });
  }

  /**
   * Sign in (or sign up) with a Google identity whose email Google has confirmed.
   *
   * If an account with that address already exists and was never confirmed through Google, nobody has proven who owns
   * it: it may have been created by someone who does not own the mailbox, in order to be inside the account when the
   * real owner arrives. Google has just proven ownership, so the account is handed over: the old password, two-step
   * setup and every signed-in device are removed, and it becomes a Google-sign-in account.
   */
  loginWithGoogle(identity: { sub: string; email: string; name: string; picture?: string }, inviteEmail?: string): UserRow {
    const email = identity.email.toLowerCase();
    const bySub = this.db.get<UserRow>('SELECT * FROM users WHERE google_sub = ?', identity.sub);
    const byEmail = bySub ? undefined : this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', email);
    if (bySub) {
      this.db.run('UPDATE users SET avatar_url = COALESCE(avatar_url, ?), last_login_at = ?, email_verified_at = COALESCE(email_verified_at, ?), phone_verification_required = 0 WHERE id = ?', identity.picture ?? null, nowIso(), nowIso(), bySub.id);
      return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', bySub.id)!;
    }
    if (byEmail) {
      if (byEmail.google_sub) throw new AppError(403, 'google_mismatch', 'This email is already linked to a different Google account.');
      this.db.tx(() => {
        this.db.run('UPDATE users SET google_sub = ?, email_verified_at = ?, phone_verification_required = 0, password_hash = NULL, password_changed_at = NULL, totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = 0, avatar_url = COALESCE(avatar_url, ?), last_login_at = ? WHERE id = ?', identity.sub, nowIso(), identity.picture ?? null, nowIso(), byEmail.id);
        this.db.run('DELETE FROM sessions WHERE user_id = ?', byEmail.id);
        this.db.run('DELETE FROM recovery_codes WHERE user_id = ?', byEmail.id);
        this.db.run('DELETE FROM login_challenges WHERE user_id = ?', byEmail.id);
      });
      if (byEmail.password_hash || byEmail.totp_enabled_at) this.audit.log({ actor: { type: 'user', id: byEmail.id, name: byEmail.name }, action: 'security.account_claimed', target: { type: 'user', id: byEmail.id }, detail: { hadPassword: Boolean(byEmail.password_hash), hadTwoStep: Boolean(byEmail.totp_enabled_at) } });
      return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', byEmail.id)!;
    }
    const invited = inviteEmail && inviteEmail.toLowerCase() === email;
    if (!this.signupOpen() && !invited) throw new AppError(403, 'signup_closed', 'Sign-ups are closed on this server. Ask an admin for an invite.');
    const id = newId('usr');
    const first = this.userCount() === 0;
    this.db.run('INSERT INTO users (id, email, name, google_sub, avatar_url, is_platform_admin, created_at, last_login_at, email_verified_at, phone_verification_required) VALUES (?,?,?,?,?,?,?,?,?,0)', id, email, (identity.name || email.split('@')[0]).slice(0, 100), identity.sub, identity.picture ?? null, first ? 1 : 0, nowIso(), nowIso(), nowIso());
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id)!;
    this.audit.log({ actor: { type: 'user', id, name: u.name }, action: 'user.signup', target: { type: 'user', id }, detail: { via: 'google', firstUser: first } });
    return u;
  }

  /* --------------------------------- sessions --------------------------------- */

  createSession(userId: string, meta: { ip?: string; userAgent?: string } = {}): { token: string; expiresAt: Date } {
    const token = randomToken(32);
    const id = sha256Hex(token);
    const expiresAt = new Date(Date.now() + this.config.sessionTtlDays * 86400_000);
    this.db.run('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?,?,?,?,?,?,?)', id, userId, nowIso(), expiresAt.toISOString(), nowIso(), meta.ip?.slice(0, 64) ?? null, meta.userAgent?.slice(0, 300) ?? null);
    return { token, expiresAt };
  }

  resolveSession(token: string | undefined): SessionUser | null {
    if (!token || token.length < 20 || token.length > 200) return null;
    const id = sha256Hex(token);
    const row = this.db.get<{ user_id: string; expires_at: string; last_seen_at: string | null; created_at: string }>('SELECT user_id, expires_at, last_seen_at, created_at FROM sessions WHERE id = ?', id);
    if (!row) return null;
    const now = Date.now();
    if (new Date(row.expires_at).getTime() <= now || now - new Date(row.created_at).getTime() > ABSOLUTE_SESSION_DAYS * 86400_000) {
      this.db.run('DELETE FROM sessions WHERE id = ?', id);
      return null;
    }
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', row.user_id);
    if (!u) return null;
    // sliding expiry, written at most once a minute
    if (!row.last_seen_at || now - new Date(row.last_seen_at).getTime() > 60_000) {
      const full = this.config.sessionTtlDays * 86400_000;
      const remaining = new Date(row.expires_at).getTime() - now;
      this.db.run('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?', nowIso(), remaining < full / 2 ? new Date(now + full).toISOString() : row.expires_at, id);
    }
    return { ...publicUser(u), sessionId: id };
  }

  destroySession(token: string | undefined): void {
    if (token) this.db.run('DELETE FROM sessions WHERE id = ?', sha256Hex(token));
  }

  listSessions(userId: string, currentSessionId: string) {
    return this.db
      .all<{ id: string; created_at: string; last_seen_at: string | null; ip: string | null; user_agent: string | null }>('SELECT id, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC', userId, nowIso())
      .map((s) => ({ ref: s.id.slice(0, 16), createdAt: s.created_at, lastSeenAt: s.last_seen_at, ip: s.ip, device: describeDevice(s.user_agent), current: s.id === currentSessionId }));
  }

  /** Signs one of the person's own devices out. Returns false when there is no such session. */
  revokeSession(userId: string, ref: string, actor: { name: string }): boolean {
    if (!/^[0-9a-f]{16}$/.test(ref)) return false;
    const rows = this.db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ? AND substr(id, 1, 16) = ?', userId, ref);
    if (rows.length !== 1) return false;
    this.db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', rows[0]!.id, userId);
    this.audit.log({ actor: { type: 'user', id: userId, name: actor.name }, action: 'security.session_revoked', target: { type: 'user', id: userId } });
    return true;
  }

  /** Sign out everywhere except (optionally) the current session. */
  revokeOtherSessions(userId: string, keepSessionId: string): number {
    return this.db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', userId, keepSessionId).changes as number;
  }

  async changePassword(userId: string, current: string | undefined, next: string, keepSessionId: string): Promise<void> {
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!u) throw unauthorized();
    const key = LoginGuard.key('mfa', userId);
    const wait = this.guard.lockedFor([key]);
    if (wait) throw tooMany(`Too many wrong attempts. Try again in about ${minutesWord(wait)}.`);
    if (u.password_hash) {
      if (!current || !(await verifyPassword(current, u.password_hash))) {
        this.guard.fail(key, PER_ACCOUNT);
        throw new AppError(400, 'wrong_password', 'Your current password is not correct.');
      }
      this.guard.clear(key);
    }
    const problem = checkPassword(next, { email: u.email, name: u.name });
    if (problem) throw badRequest(problem);
    this.db.run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', await hashPassword(next), nowIso(), userId);
    // Anyone else who was signed in (including whoever knew the old password) is signed out.
    this.revokeOtherSessions(userId, keepSessionId);
    this.audit.log({ actor: { type: 'user', id: userId, name: u.name }, action: 'user.password_changed', target: { type: 'user', id: userId } });
  }

  /** The account for an email address, however it was typed, or nothing. */
  findByEmail(emailRaw: string): UserRow | undefined {
    return this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', emailRaw.trim().toLowerCase());
  }

  /** A code for resetting this account's password was sent. Logged so the owner of the account can see it in their activity. */
  noteResetRequested(user: UserRow, ip = ''): void {
    this.audit.log({ actor: { type: 'system' }, action: 'user.password_reset_requested', target: { type: 'user', id: user.id }, ip: ip || undefined });
  }

  /**
   * Sets a new password for someone who proved they own the email address with a one-time code (the caller checks the code).
   * Every signed-in device is signed out, because whoever else had the old password, or a stolen session, must not keep access.
   * Two-step sign-in is untouched: a code from the inbox does not replace the authenticator app.
   */
  async resetPassword(userId: string, next: string, ip = ''): Promise<void> {
    const u = this.getUser(userId);
    if (!u) return;
    const problem = checkPassword(next, { email: u.email, name: u.name });
    if (problem) throw badRequest(problem);
    this.db.run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', await hashPassword(next), nowIso(), userId);
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    // They have just proved the address is theirs, so a lock caused by wrong guesses no longer applies.
    this.guard.clear(LoginGuard.key('acct', u.email));
    this.guard.clear(LoginGuard.key('mfa', userId));
    // Any other code still waiting for this account (an older reset, a password change in progress) is now useless.
    this.db.run('UPDATE auth_otp_challenges SET consumed_at = ? WHERE consumed_at IS NULL AND (email = ? OR user_id = ?)', nowIso(), u.email, userId);
    this.audit.log({ actor: { type: 'user', id: userId, name: u.name }, action: 'user.password_reset', target: { type: 'user', id: userId }, ip: ip || undefined });
  }

  async validatePasswordChange(userId: string, current: string | undefined, next: string): Promise<void> {
    const u = this.getUser(userId);
    if (!u) throw unauthorized();
    const key = LoginGuard.key('mfa', userId);
    const wait = this.guard.lockedFor([key]);
    if (wait) throw tooMany(`Too many wrong attempts. Try again in about ${minutesWord(wait)}.`);
    if (u.password_hash && (!current || !(await verifyPassword(current, u.password_hash)))) {
      this.guard.fail(key, PER_ACCOUNT);
      throw new AppError(400, 'wrong_password', 'Your current password is not correct.');
    }
    this.guard.clear(key);
    const problem = checkPassword(next, { email: u.email, name: u.name });
    if (problem) throw badRequest(problem);
  }

  getUser(userId: string): UserRow | undefined {
    return this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
  }

  async verifyCurrentPassword(userId: string, current: string | undefined): Promise<void> {
    const u = this.getUser(userId);
    if (!u) throw unauthorized();
    const key = LoginGuard.key('mfa', userId);
    const wait = this.guard.lockedFor([key]);
    if (wait) throw tooMany(`Too many wrong attempts. Try again in about ${minutesWord(wait)}.`);
    if (u.password_hash && (!current || !(await verifyPassword(current, u.password_hash)))) {
      this.guard.fail(key, PER_ACCOUNT);
      throw new AppError(400, 'wrong_password', 'Your current password is not correct.');
    }
    this.guard.clear(key);
  }

  updateVerifiedContacts(userId: string, phone?: string): void {
    const u = this.getUser(userId);
    if (!u) throw unauthorized();
    const verifiedAt = nowIso();
    const cleanPhone = phone?.trim() || null;
    this.db.run(
      'UPDATE users SET phone = COALESCE(?, phone), email_verified_at = COALESCE(email_verified_at, ?), phone_verification_required = 0 WHERE id = ?',
      cleanPhone,
      verifiedAt,
      userId,
    );
    this.audit.log({ actor: { type: 'user', id: userId, name: u.name }, action: 'user.email_verified', target: { type: 'user', id: userId } });
  }

  updateProfile(userId: string, patch: { name?: string }) {
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw badRequest('Enter your name.');
      this.db.run('UPDATE users SET name = ? WHERE id = ?', patch.name.trim().slice(0, 100), userId);
    }
    return publicUser(this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId)!);
  }

  pruneSessions(): number {
    const now = nowIso();
    this.db.run('DELETE FROM login_challenges WHERE expires_at < ?', now);
    const otpCutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    this.db.run('DELETE FROM auth_otp_challenges WHERE created_at < ?', otpCutoff);
    this.db.run('DELETE FROM auth_otp_send_limits WHERE window_started_at < ?', otpCutoff);
    this.guard.prune();
    return this.db.run('DELETE FROM sessions WHERE expires_at < ? OR created_at < ?', now, new Date(Date.now() - ABSOLUTE_SESSION_DAYS * 86400_000).toISOString()).changes as number;
  }
}
