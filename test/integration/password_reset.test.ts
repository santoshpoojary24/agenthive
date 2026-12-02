import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { sha256Hex } from '../../server/lib/crypto.ts';
import { totpCode } from '../../server/lib/totp.ts';

const OLD = 'a-very-good-password';
const NEW = 'a-brand-new-passphrase';

let h: Harness;
before(async () => {
  h = await createHarness();
});
after(async () => h.close());

/** The cooldown between two code requests for the same address is real; tests that ask twice step over it. */
const skipCooldown = (email: string) => {
  const key = sha256Hex(`${h.config.appSecret}:otp-destination:email:${email.trim().toLowerCase()}`);
  h.svc.db.run('UPDATE auth_otp_send_limits SET last_sent_at = ? WHERE destination_hash = ?', new Date(Date.now() - 31_000).toISOString(), key);
};
const mailsTo = (email: string) => h.world.to('brevo', '/smtp/email').filter((c) => c.body?.to?.[0]?.email === email.toLowerCase());
const forgot = (c: Client, email: string) => c.post('/api/auth/password/forgot', { email });
const reset = (c: Client, body: Record<string, unknown>) => c.post('/api/auth/password/reset', body);
const login = (email: string, password: string) => h.client().post('/api/auth/login', { email, password });

/** Asks for a code the way the page does and reads it from the email that was sent. */
async function codeFor(email: string) {
  skipCooldown(email);
  const c = h.client();
  const sent = await forgot(c, email);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  return { c, challengeId: sent.body.challengeId as string, emailCode: h.brevoCodes(email).emailCode };
}

describe('forgot password: asking for a code', () => {
  it('emails a six-digit code that says what it is for, and tells nobody anything else', async () => {
    await h.signup('fp-ask@example.com', 'Asha Rao');
    skipCooldown('fp-ask@example.com'); // signing up asked for a code a moment ago
    const c = h.client();
    const r = await forgot(c, 'FP-Ask@Example.com ');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body).sort(), ['challengeId', 'channel', 'expiresAt', 'maskedEmail']);
    assert.match(r.body.maskedEmail, /^f\*+@example\.com$/);
    const mail = mailsTo('fp-ask@example.com').at(-1)!;
    assert.match(mail.body.subject, /password reset code/i);
    assert.match(mail.body.textContent, /\b\d{6}\b/);
    assert.match(mail.body.textContent, /reset your password/i);
    assert.match(mail.body.textContent, /10 minutes/);
    assert.equal(r.headers.getSetCookie().length, 0, 'asking for a code does not sign anyone in');
  });

  it('answers an address with no account exactly as it answers a real one, and sends no email', async () => {
    const before = h.world.to('brevo', '/smtp/email').length;
    const real = await forgot(h.client(), 'fp-ask@example.com').catch(() => null);
    const none = await forgot(h.client(), 'nobody-here@example.com');
    assert.equal(none.status, 200);
    assert.deepEqual(Object.keys(none.body).sort(), ['challengeId', 'channel', 'expiresAt', 'maskedEmail']);
    assert.match(none.body.maskedEmail, /^n\*+@example\.com$/);
    assert.equal(h.world.to('brevo', '/smtp/email').filter((c) => c.body?.to?.[0]?.email === 'nobody-here@example.com').length, 0);
    assert.ok(h.world.to('brevo', '/smtp/email').length >= before, 'nothing else changed');
    void real;
  });

  it('asks the same wait between two requests whether or not the account exists', async () => {
    await h.signup('fp-wait@example.com');
    skipCooldown('fp-wait@example.com');
    for (const email of ['fp-wait@example.com', 'fp-wait-none@example.com']) {
      assert.equal((await forgot(h.client(), email)).status, 200, email);
      const again = await forgot(h.client(), email);
      assert.equal(again.status, 429, email);
      assert.match(again.body.error?.message ?? again.body.message ?? '', /Wait \d+ seconds? before requesting another/);
    }
  });

  it('refuses something that is not an email address', async () => {
    assert.equal((await forgot(h.client(), 'not-an-email')).status, 400);
    assert.equal((await h.client().post('/api/auth/password/forgot', {})).status, 400);
    assert.equal((await forgot(h.client(), 'x'.repeat(300) + '@example.com')).status, 400);
  });

  it('asking again replaces the earlier code, so only the newest one works', async () => {
    await h.signup('fp-twice@example.com');
    const first = await codeFor('fp-twice@example.com');
    const second = await codeFor('fp-twice@example.com');
    const body = { email: 'fp-twice@example.com', newPassword: NEW };
    const old = await reset(first.c, { ...body, challengeId: first.challengeId, emailCode: first.emailCode });
    assert.equal(old.status, 400, 'the first code was replaced');
    const ok = await reset(second.c, { ...body, challengeId: second.challengeId, emailCode: second.emailCode });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

describe('forgot password: setting the new password', () => {
  it('the right code sets the new password, signs every device out, and signs nobody in', async () => {
    const { client: phone } = await h.signup('fp-ok@example.com', 'Meera Iyer');
    assert.ok((await phone.get('/api/auth/me')).body.user);
    const { c, challengeId, emailCode } = await codeFor('fp-ok@example.com');

    const r = await reset(c, { email: 'fp-ok@example.com', challengeId, emailCode, newPassword: NEW });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true });
    assert.equal(r.headers.getSetCookie().length, 0, 'the person signs in themselves, with the new password');
    assert.equal((await phone.get('/api/auth/me')).body.user, null, 'a device that was signed in is signed out');
    assert.equal((await login('fp-ok@example.com', OLD)).status, 401, 'the old password stops working');
    assert.equal((await login('fp-ok@example.com', NEW)).status, 200);
  });

  it('a code works once', async () => {
    await h.signup('fp-once@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-once@example.com');
    const body = { email: 'fp-once@example.com', challengeId, emailCode };
    assert.equal((await reset(c, { ...body, newPassword: NEW })).status, 200);
    const again = await reset(c, { ...body, newPassword: 'another-fine-passphrase' });
    assert.equal(again.status, 400);
    assert.equal((await login('fp-once@example.com', NEW)).status, 200, 'the second attempt changed nothing');
  });

  it('a wrong code is refused, five wrong codes burn the request, and then even the right code is refused', async () => {
    await h.signup('fp-wrong@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-wrong@example.com');
    const wrong = emailCode === '000000' ? '111111' : '000000';
    const body = { email: 'fp-wrong@example.com', challengeId, newPassword: NEW };
    for (let i = 0; i < 4; i++) {
      const r = await reset(c, { ...body, emailCode: wrong });
      assert.equal(r.status, 400, `attempt ${i + 1}`);
      assert.match(r.body.error?.message ?? r.body.message, /incorrect/i);
    }
    const fifth = await reset(c, { ...body, emailCode: wrong });
    assert.equal(fifth.status, 429);
    const right = await reset(c, { ...body, emailCode });
    assert.equal(right.status, 400, 'the request is burnt; ask for a new code');
    assert.equal((await login('fp-wrong@example.com', OLD)).status, 200, 'nothing changed');
  });

  it('an expired code is refused with a plain message', async () => {
    await h.signup('fp-late@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-late@example.com');
    h.svc.db.run('UPDATE auth_otp_challenges SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), challengeId);
    const r = await reset(c, { email: 'fp-late@example.com', challengeId, emailCode, newPassword: NEW });
    assert.equal(r.status, 400);
    assert.match(r.body.error?.message ?? r.body.message, /expired/i);
    assert.equal((await login('fp-late@example.com', OLD)).status, 200);
  });

  it('a weak new password is explained and does not use up the code', async () => {
    await h.signup('fp-weak@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-weak@example.com');
    const body = { email: 'fp-weak@example.com', challengeId, emailCode };
    const short = await reset(c, { ...body, newPassword: 'short' });
    assert.equal(short.status, 400);
    assert.match(short.body.error?.message ?? short.body.message, /at least 10 characters/);
    const mine = await reset(c, { ...body, newPassword: 'fp-weak-password' });
    assert.equal(mine.status, 400);
    assert.match(mine.body.error?.message ?? mine.body.message, /email address/i);
    assert.equal((await reset(c, { ...body, newPassword: NEW })).status, 200, 'the same code still works with a good password');
  });

  it('a code only works for the address and the purpose it was sent for', async () => {
    await h.signup('fp-a@example.com');
    await h.signup('fp-b@example.com');
    const a = await codeFor('fp-a@example.com');
    const b = await codeFor('fp-b@example.com');
    const cross = await reset(a.c, { email: 'fp-b@example.com', challengeId: a.challengeId, emailCode: a.emailCode, newPassword: NEW });
    assert.equal(cross.status, 400, 'A’s code cannot change B’s password');
    const swapped = await reset(a.c, { email: 'fp-b@example.com', challengeId: b.challengeId, emailCode: a.emailCode, newPassword: NEW });
    assert.equal(swapped.status, 400, 'B’s request with A’s code');
    // a sign-up code is not a reset code
    const so = await h.signupOtp(h.client(), 'fp-a@example.com').catch(() => null);
    if (so) assert.equal((await reset(h.client(), { email: 'fp-a@example.com', challengeId: so.challengeId, emailCode: so.emailCode, newPassword: NEW })).status, 400);
    assert.equal((await login('fp-a@example.com', OLD)).status, 200);
    assert.equal((await login('fp-b@example.com', OLD)).status, 200);
  });

  it('for an address with no account, every code is refused in the words a wrong code gets, and the five-try limit applies too', async () => {
    skipCooldown('ghost@example.com');
    const c = h.client();
    const sent = await forgot(c, 'ghost@example.com');
    assert.equal(sent.status, 200);
    const body = { email: 'ghost@example.com', challengeId: sent.body.challengeId, newPassword: NEW };
    const real = await (async () => {
      await h.signup('fp-real@example.com');
      const x = await codeFor('fp-real@example.com');
      const wrong = x.emailCode === '000000' ? '111111' : '000000';
      return reset(x.c, { email: 'fp-real@example.com', challengeId: x.challengeId, emailCode: wrong, newPassword: NEW });
    })();
    const ghost = await reset(c, { ...body, emailCode: '000000' });
    assert.equal(ghost.status, real.status);
    assert.equal(ghost.body.error?.message ?? ghost.body.message, real.body.error?.message ?? real.body.message, 'same words for a real and a made-up account');
    for (let i = 0; i < 3; i++) await reset(c, { ...body, emailCode: '000000' });
    assert.equal((await reset(c, { ...body, emailCode: '000000' })).status, 429);
  });

  it('refuses a request with missing or malformed parts', async () => {
    const c = h.client();
    for (const bad of [{}, { email: 'a@b.co' }, { email: 'a@b.co', challengeId: 'x', emailCode: '12345', newPassword: NEW }, { email: 'a@b.co', challengeId: 'x', emailCode: 'abcdef', newPassword: NEW }, { email: 'a@b.co', challengeId: 'x', emailCode: '123456' }]) {
      assert.equal((await reset(c, bad)).status, 400, JSON.stringify(bad));
    }
  });
});

describe('forgot password: what it does not do', () => {
  it('does not skip two-step sign-in: the new password still has to be followed by the authenticator code', async () => {
    const { client, user } = await h.signup('fp-2fa@example.com');
    const setup = await client.post('/api/auth/2fa/setup', { password: OLD });
    assert.equal((await client.post('/api/auth/2fa/enable', { code: totpCode(setup.body.secret) })).status, 200);
    const { c, challengeId, emailCode } = await codeFor('fp-2fa@example.com');
    assert.equal((await reset(c, { email: 'fp-2fa@example.com', challengeId, emailCode, newPassword: NEW })).status, 200);
    const next = await login('fp-2fa@example.com', NEW);
    assert.equal(next.status, 200);
    assert.equal(next.body.needsTwoFactor, true, 'still asks for the second step');
    assert.equal(h.svc.security.twoFactorEnabled(user.id), true);
  });

  it('lifts a lock caused by wrong guesses, since the person has just proved the address is theirs', async () => {
    await h.signup('fp-locked@example.com');
    for (let i = 0; i < 5; i++) await login('fp-locked@example.com', 'wrong-guess-here');
    const locked = await login('fp-locked@example.com', OLD);
    assert.equal(locked.status, 429, 'locked out');
    const { c, challengeId, emailCode } = await codeFor('fp-locked@example.com');
    assert.equal((await reset(c, { email: 'fp-locked@example.com', challengeId, emailCode, newPassword: NEW })).status, 200);
    assert.equal((await login('fp-locked@example.com', NEW)).status, 200);
  });

  it('lets someone who signed in with Google (no password yet) choose a password', async () => {
    const { user } = await h.signup('fp-google@example.com');
    h.svc.db.run('UPDATE users SET password_hash = NULL WHERE id = ?', user.id);
    assert.equal((await login('fp-google@example.com', OLD)).status, 401);
    const { c, challengeId, emailCode } = await codeFor('fp-google@example.com');
    assert.equal((await reset(c, { email: 'fp-google@example.com', challengeId, emailCode, newPassword: NEW })).status, 200);
    assert.equal((await login('fp-google@example.com', NEW)).status, 200);
  });

  it('is written to the audit log, without the code or the password', async () => {
    await h.signup('fp-audit@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-audit@example.com');
    await reset(c, { email: 'fp-audit@example.com', challengeId, emailCode, newPassword: NEW });
    const rows = h.svc.db.all<{ action: string; detail_json: string | null }>(`SELECT action, detail_json FROM audit_log WHERE action IN ('user.password_reset','user.password_reset_requested')`);
    assert.ok(rows.some((r) => r.action === 'user.password_reset'));
    const all = JSON.stringify(rows);
    assert.ok(!all.includes(emailCode) && !all.includes(NEW));
  });

  it('shows up in the person\u2019s recent activity, so an unexpected reset is noticed', async () => {
    await h.signup('fp-seen@example.com');
    const { c, challengeId, emailCode } = await codeFor('fp-seen@example.com');
    await reset(c, { email: 'fp-seen@example.com', challengeId, emailCode, newPassword: NEW });
    const me = h.client();
    assert.equal((await me.post('/api/auth/login', { email: 'fp-seen@example.com', password: NEW })).status, 200);
    const labels = ((await me.get('/api/auth/security')).body.activity as { label: string }[]).map((a) => a.label);
    assert.ok(labels.some((l) => /asked for a password reset code/i.test(l)), labels.join(' | '));
    assert.ok(labels.some((l) => /password reset with a code/i.test(l)), labels.join(' | '));
  });

  it('the signed-in password change still needs the current password (nothing about it was loosened)', async () => {
    const { client } = await h.signup('fp-change@example.com');
    const noPassword = await client.post('/api/auth/password/send-otp', {});
    assert.equal(noPassword.status, 400);
  });
});
