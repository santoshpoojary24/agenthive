import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { totpCode } from '../../server/lib/totp.ts';

const PASSWORD = 'a-very-good-password';

/** Signs up, turns two-step sign-in on, and returns what the person would be shown. */
async function withTwoFactor(h: Harness, email: string) {
  const { client, user } = await h.signup(email, 'Secure Person');
  const setup = await client.post('/api/auth/2fa/setup', { password: PASSWORD });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const secret = setup.body.secret as string;
  const on = await client.post('/api/auth/2fa/enable', { code: totpCode(secret) });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  return { client, user, secret, codes: on.body.recoveryCodes as string[] };
}
const forgetLastStep = (h: Harness, userId: string) => h.svc.db.run('UPDATE users SET totp_last_step = 0 WHERE id = ?', userId);
const login = (email: string, password = PASSWORD) => (c: Client) => c.post('/api/auth/login', { email, password });

describe('two-step sign-in', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('setup gives a key and a link for an authenticator app, and changes nothing until a code proves it works', async () => {
    const { client, user } = await h.signup('tf-setup@example.com');
    assert.equal(user.twoFactor, false);
    const setup = await client.post('/api/auth/2fa/setup', { password: PASSWORD });
    assert.match(setup.body.secret, /^[A-Z2-7]{32}$/);
    assert.match(setup.body.otpauthUrl, /^otpauth:\/\/totp\/AgentHive:tf-setup%40example\.com\?secret=/);
    // Not on yet: a fresh sign-in goes straight through
    const again = await login('tf-setup@example.com')(h.client());
    assert.equal(again.status, 200);
    assert.ok(again.body.user);
    // a wrong first code does not switch it on
    assert.equal((await client.post('/api/auth/2fa/enable', { code: '000000' })).status, 400);
    assert.equal(((await client.get('/api/auth/security')).body.twoFactor as any).enabled, false);
  });

  it('the secret is stored encrypted, never as plain text', async () => {
    const { user, secret } = await withTwoFactor(h, 'tf-stored@example.com');
    const row = h.svc.db.get<{ totp_secret_enc: string }>('SELECT totp_secret_enc FROM users WHERE id = ?', user.id)!;
    assert.ok(row.totp_secret_enc.startsWith('v1.'));
    assert.ok(!row.totp_secret_enc.includes(secret));
    const codes = h.svc.db.all<{ code_hash: string }>('SELECT code_hash FROM recovery_codes WHERE user_id = ?', user.id);
    assert.equal(codes.length, 10);
    assert.ok(codes.every((c) => /^[0-9a-f]{64}$/.test(c.code_hash)), 'recovery codes are only kept as hashes');
  });

  it('setup needs the password when the account has one', async () => {
    const { client } = await h.signup('tf-pw@example.com');
    assert.equal((await client.post('/api/auth/2fa/setup', {})).status, 400);
    assert.equal((await client.post('/api/auth/2fa/setup', { password: 'not-my-password' })).status, 400);
    assert.equal((await client.post('/api/auth/2fa/setup', { password: PASSWORD })).status, 200);
  });

  it('after it is on, the right password alone gives no session, only a ticket', async () => {
    const { secret, user } = await withTwoFactor(h, 'tf-login@example.com');
    const c = h.client();
    const r = await login('tf-login@example.com')(c);
    assert.equal(r.status, 200);
    assert.equal(r.body.needsTwoFactor, true);
    assert.match(r.body.challenge, /^[A-Za-z0-9_-]{40,}$/);
    assert.equal(r.body.user, undefined);
    assert.equal(c.jar.size, 0, 'no cookie was set');
    assert.equal((await c.get('/api/auth/me')).body.user, null);
    assert.equal((await c.get('/api/workspaces')).status, 401);
    // the ticket is stored only as a hash
    assert.equal(h.svc.db.get('SELECT 1 AS x FROM login_challenges WHERE id = ?', r.body.challenge), undefined);
    // the right code turns the ticket into a session
    forgetLastStep(h, user.id);
    const done = await c.post('/api/auth/login/2fa', { challenge: r.body.challenge, code: totpCode(secret) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.user.email, 'tf-login@example.com');
    assert.equal((await c.get('/api/auth/me')).body.user.email, 'tf-login@example.com');
    // and the ticket is gone
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: r.body.challenge, code: totpCode(secret) })).status, 401);
  });

  it('a code that was already used cannot be used again, even within its 30 seconds', async () => {
    const { secret, user } = await withTwoFactor(h, 'tf-replay@example.com');
    forgetLastStep(h, user.id);
    const first = (await login('tf-replay@example.com')(h.client())).body.challenge;
    const code = totpCode(secret);
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: first, code })).status, 200);
    const second = (await login('tf-replay@example.com')(h.client())).body.challenge;
    const replay = await h.client().post('/api/auth/login/2fa', { challenge: second, code });
    assert.equal(replay.status, 401, 'someone who watched the code being typed cannot reuse it');
    assert.match(replay.body.error.message, /not right/);
  });

  it('a ticket dies after five wrong codes, and cannot be used with a stolen password later', async () => {
    const { secret, user } = await withTwoFactor(h, 'tf-tries@example.com');
    forgetLastStep(h, user.id);
    const t = (await login('tf-tries@example.com')(h.client())).body.challenge;
    for (let i = 0; i < 4; i++) {
      const r = await h.client().post('/api/auth/login/2fa', { challenge: t, code: '111111' });
      assert.equal(r.status, 401);
      assert.equal(r.body.error.code, 'unauthorized');
    }
    const last = await h.client().post('/api/auth/login/2fa', { challenge: t, code: '111111' });
    assert.equal(last.body.error.code, 'challenge_expired');
    // even the right code no longer helps this ticket
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: t, code: totpCode(secret) })).body.error.code, 'challenge_expired');
  });

  it('too many wrong codes pause the account, so a six-digit code cannot be brute forced across tickets', async () => {
    const { secret, user } = await withTwoFactor(h, 'tf-lock@example.com');
    forgetLastStep(h, user.id);
    let blocked = false;
    for (let i = 0; i < 6 && !blocked; i++) {
      const t = (await login('tf-lock@example.com')(h.client())).body.challenge;
      for (let j = 0; j < 2; j++) {
        const r = await h.client().post('/api/auth/login/2fa', { challenge: t, code: '222222' });
        if (r.status === 429) blocked = true;
      }
    }
    assert.ok(blocked, 'repeated misses are paused');
    // now even the genuine code is refused for a while
    const t = (await login('tf-lock@example.com')(h.client())).body.challenge;
    const r = await h.client().post('/api/auth/login/2fa', { challenge: t, code: totpCode(secret) });
    assert.equal(r.status, 429);
    assert.match(r.body.error.message, /Try again in about/);
  });

  it('a ticket expires after five minutes', async () => {
    const { secret, user } = await withTwoFactor(h, 'tf-expire@example.com');
    forgetLastStep(h, user.id);
    const t = (await login('tf-expire@example.com')(h.client())).body.challenge;
    h.svc.db.run('UPDATE login_challenges SET expires_at = ? WHERE user_id = ?', new Date(Date.now() - 1000).toISOString(), user.id);
    const r = await h.client().post('/api/auth/login/2fa', { challenge: t, code: totpCode(secret) });
    assert.equal(r.body.error.code, 'challenge_expired');
  });

  it('there is only ever one open ticket per person', async () => {
    const { user } = await withTwoFactor(h, 'tf-one@example.com');
    const a = (await login('tf-one@example.com')(h.client())).body.challenge;
    const b = (await login('tf-one@example.com')(h.client())).body.challenge;
    assert.notEqual(a, b);
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM login_challenges WHERE user_id = ?', user.id)!.n, 1);
  });

  it('recovery codes work once each, typed in any case with or without the dash, and say how many are left', async () => {
    const { codes, user } = await withTwoFactor(h, 'tf-recover@example.com');
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    const t1 = (await login('tf-recover@example.com')(h.client())).body.challenge;
    const c = h.client();
    const ok = await c.post('/api/auth/login/2fa', { challenge: t1, code: codes[0]!.toUpperCase().replace('-', ' ') });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.recoveryCodesLeft, 9);
    const t2 = (await login('tf-recover@example.com')(h.client())).body.challenge;
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: t2, code: codes[0] })).status, 401, 'the same code cannot be used twice');
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: t2, code: codes[1] })).status, 200);
    const sec = (await c.get('/api/auth/security')).body;
    assert.equal(sec.twoFactor.recoveryCodesLeft, 8);
    assert.ok(sec.activity.some((a: any) => a.label === 'A recovery code was used'));
    assert.ok(user.id);
  });

  it('new recovery codes replace the old ones, and need a current code', async () => {
    const { client, secret, codes, user } = await withTwoFactor(h, 'tf-regen@example.com');
    assert.equal((await client.post('/api/auth/2fa/recovery-codes', { password: PASSWORD, code: '000000' })).status, 400);
    forgetLastStep(h, user.id);
    const r = await client.post('/api/auth/2fa/recovery-codes', { password: PASSWORD, code: totpCode(secret) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.recoveryCodes.length, 10);
    forgetLastStep(h, user.id);
    const t = (await login('tf-regen@example.com')(h.client())).body.challenge;
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: t, code: codes[0] })).status, 401, 'an old code is dead');
    assert.equal((await h.client().post('/api/auth/login/2fa', { challenge: t, code: r.body.recoveryCodes[0] })).status, 200);
  });

  it('turning it off needs the password and a code, so a stolen session cannot do it, and it signs other devices out', async () => {
    const { client, secret, user } = await withTwoFactor(h, 'tf-off@example.com');
    const other = h.client();
    forgetLastStep(h, user.id);
    const t = (await login('tf-off@example.com')(other)).body.challenge;
    await other.post('/api/auth/login/2fa', { challenge: t, code: totpCode(secret) });
    assert.equal((await other.get('/api/auth/me')).body.user.email, 'tf-off@example.com');

    assert.equal((await client.post('/api/auth/2fa/disable', { code: totpCode(secret) })).status, 400, 'no password');
    assert.equal((await client.post('/api/auth/2fa/disable', { password: 'wrong-wrong-wrong', code: totpCode(secret) })).status, 400, 'wrong password');
    assert.equal((await client.post('/api/auth/2fa/disable', { password: PASSWORD, code: '123456' })).status, 400, 'wrong code');
    assert.equal(((await client.get('/api/auth/security')).body.twoFactor as any).enabled, true, 'still on');

    forgetLastStep(h, user.id);
    const off = await client.post('/api/auth/2fa/disable', { password: PASSWORD, code: totpCode(secret) });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await other.get('/api/auth/me')).body.user, null, 'the other device was signed out');
    assert.equal((await client.get('/api/auth/me')).body.user.email, 'tf-off@example.com', 'this one stays');
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', user.id)!.n, 0);
    assert.equal(h.svc.db.get<{ s: string | null }>('SELECT totp_secret_enc AS s FROM users WHERE id = ?', user.id)!.s, null);
    const fresh = await login('tf-off@example.com')(h.client());
    assert.ok(fresh.body.user, 'plain password sign-in works again');
  });

  it('cannot be set up twice while it is on', async () => {
    const { client } = await withTwoFactor(h, 'tf-twice@example.com');
    assert.equal((await client.post('/api/auth/2fa/setup', { password: PASSWORD })).status, 409);
  });

  it('every step shows up in the person’s recent activity, and nobody else’s', async () => {
    const { client, secret, user } = await withTwoFactor(h, 'tf-activity@example.com');
    forgetLastStep(h, user.id);
    await login('tf-activity@example.com', 'wrong-wrong-wrong')(h.client());
    const labels = ((await client.get('/api/auth/security')).body.activity as any[]).map((a) => a.label);
    assert.ok(labels.includes('Two-step sign-in turned on'));
    assert.ok(labels.includes('Wrong password entered'));
    const other = await h.signup('tf-activity-other@example.com');
    const theirs = ((await other.client.get('/api/auth/security')).body.activity as any[]).map((a) => a.label);
    assert.ok(!theirs.includes('Two-step sign-in turned on'));
    assert.ok(!theirs.includes('Wrong password entered'));
    assert.ok(secret);
  });

  it('must be signed in to see or change any of it', async () => {
    const anon = h.client();
    for (const [m, p] of [['GET', '/api/auth/security'], ['POST', '/api/auth/2fa/setup'], ['POST', '/api/auth/2fa/enable'], ['POST', '/api/auth/2fa/disable'], ['POST', '/api/auth/2fa/recovery-codes'], ['DELETE', '/api/auth/sessions/0123456789abcdef']] as const) {
      assert.equal((await anon.call(m, p, m === 'GET' ? undefined : {})).status, 401, `${m} ${p}`);
    }
  });
});

describe('sign-in lockout', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('five wrong passwords pause that account, and even the right password waits', async () => {
    await h.signup('lock-a@example.com');
    const c = h.client();
    for (let i = 0; i < 4; i++) assert.equal((await login('lock-a@example.com', 'wrong-wrong-wrong')(c)).status, 401);
    const fifth = await login('lock-a@example.com', 'wrong-wrong-wrong')(c);
    assert.equal(fifth.status, 429);
    assert.match(fifth.body.error.message, /Try again in about 5 minutes/);
    const right = await login('lock-a@example.com')(c);
    assert.equal(right.status, 429, 'the correct password is refused while paused, so guessing cannot continue');
    assert.equal(c.jar.size, 0);
  });

  it('an email with no account behaves exactly the same, so nothing reveals who has an account', async () => {
    const c = h.client();
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) seen.push((await login('nobody-here@example.com', 'wrong-wrong-wrong')(c)).status);
    assert.deepEqual(seen, [401, 401, 401, 401, 429, 429]);
    const known = await h.signup('lock-same@example.com');
    const k: number[] = [];
    for (let i = 0; i < 6; i++) k.push((await login('lock-same@example.com', 'wrong-wrong-wrong')(h.client())).status);
    assert.deepEqual(k, seen, 'same sequence for a real account');
    assert.ok(known.user.id);
    const a = await login('nobody-here@example.com', 'wrong-wrong-wrong')(h.client());
    const b = await login('lock-same@example.com', 'wrong-wrong-wrong')(h.client());
    assert.equal(a.body.error.message, b.body.error.message);
  });

  it('the pause ends by itself, then a correct sign-in clears the count', async () => {
    await h.signup('lock-b@example.com');
    for (let i = 0; i < 5; i++) await login('lock-b@example.com', 'wrong-wrong-wrong')(h.client());
    assert.equal((await login('lock-b@example.com')(h.client())).status, 429);
    h.svc.db.run(`UPDATE login_attempts SET locked_until = ? WHERE locked_until IS NOT NULL`, new Date(Date.now() - 1000).toISOString());
    assert.equal((await login('lock-b@example.com')(h.client())).status, 200);
    // the count was cleared: four more misses are allowed again
    for (let i = 0; i < 4; i++) assert.equal((await login('lock-b@example.com', 'wrong-wrong-wrong')(h.client())).status, 401);
  });

  it('keeps the pause across a restart, and gets longer each time', async () => {
    const { LoginGuard, PER_ACCOUNT } = await import('../../server/services/login-guard.ts');
    const g = new LoginGuard(h.svc.db);
    const key = LoginGuard.key('acct', 'escalate@example.com');
    const now = Date.now();
    const locks: number[] = [];
    for (let i = 0; i < 13; i++) locks.push(g.fail(key, PER_ACCOUNT, now + i));
    assert.deepEqual(locks, [0, 0, 0, 0, 300, 300, 300, 900, 900, 900, 900, 1800, 1800]);
    assert.ok(g.lockedFor([key], now + 20) > 1700);
    // a new guard on the same database (a restart) still knows
    assert.ok(new LoginGuard(h.svc.db).lockedFor([key], now + 20) > 1700);
    // quiet for an hour, and it is forgotten
    assert.equal(g.fail(key, PER_ACCOUNT, now + 3_700_000), 0);
  });

  it('is logged, with the person’s own activity showing it', async () => {
    const { client, user } = await h.signup('lock-log@example.com');
    for (let i = 0; i < 5; i++) await login('lock-log@example.com', 'wrong-wrong-wrong')(h.client());
    const labels = ((await client.get('/api/auth/security')).body.activity as any[]).map((a) => a.label);
    assert.ok(labels.includes('Sign-in paused after too many wrong attempts'));
    assert.equal(h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.login_failed' AND target_id = ?`, user.id)!.n, 5);
  });

  it('a wrong current password when changing it counts too', async () => {
    const { client } = await h.signup('lock-change@example.com');
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) seen.push((await client.post('/api/auth/password/send-otp', { currentPassword: 'wrong-wrong-wrong' })).status);
    assert.deepEqual(seen, [400, 400, 400, 400, 400, 429]);
    assert.equal((await client.post('/api/auth/password/send-otp', { currentPassword: PASSWORD })).status, 429);
  });
});

describe('one network address cannot guess its way across many accounts', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('thirty misses from one address pause it, including for people who type the right password', async () => {
    await h.signup('addr-real@example.com');
    const c = h.client();
    let paused = 0;
    for (let i = 0; i < 36; i++) {
      const r = await c.post('/api/auth/login', { email: `guess${i}@example.com`, password: 'wrong-wrong-wrong' });
      if (r.status === 429 && /Try again in about/.test(r.body.error?.message ?? '')) paused++;
    }
    assert.ok(paused > 0, 'the address was paused');
    const r = await login('addr-real@example.com')(h.client());
    assert.equal(r.status, 429);
  });
});

describe('sessions', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('lists each device with what it is and where from, and marks this one', async () => {
    const { client } = await h.signup('sess-list@example.com');
    const phone = h.client();
    await phone.call('POST', '/api/auth/login', { email: 'sess-list@example.com', password: PASSWORD }, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
    const list = (await client.get('/api/auth/sessions')).body.sessions as any[];
    assert.equal(list.length, 2);
    assert.equal(list.filter((s) => s.current).length, 1);
    assert.ok(list.some((s) => s.device === 'Safari on iOS'));
    assert.ok(list.every((s) => /^[0-9a-f]{16}$/.test(s.ref) && s.id === undefined), 'only a short reference is shown, never the session itself');
    assert.ok(list.every((s) => s.ip));
  });

  it('signs out one device without touching the others, and only your own', async () => {
    const { client } = await h.signup('sess-one@example.com');
    const second = h.client();
    await login('sess-one@example.com')(second);
    const list = (await client.get('/api/auth/sessions')).body.sessions as any[];
    const other = list.find((s) => !s.current)!;
    const stranger = await h.signup('sess-stranger@example.com');
    assert.equal((await stranger.client.del(`/api/auth/sessions/${other.ref}`)).status, 404, 'cannot sign out someone else’s device');
    assert.equal((await second.get('/api/auth/me')).body.user.email, 'sess-one@example.com');
    const r = await client.del(`/api/auth/sessions/${other.ref}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.signedOut, false);
    assert.equal((await second.get('/api/auth/me')).body.user, null);
    assert.equal((await client.get('/api/auth/me')).body.user.email, 'sess-one@example.com');
    assert.equal((await client.del(`/api/auth/sessions/${other.ref}`)).status, 404, 'already gone');
    assert.equal((await client.del('/api/auth/sessions/not-a-ref')).status, 404);
  });

  it('signing out this very device also clears its cookie', async () => {
    const { client } = await h.signup('sess-self@example.com');
    const me = ((await client.get('/api/auth/sessions')).body.sessions as any[]).find((s) => s.current)!;
    const r = await client.del(`/api/auth/sessions/${me.ref}`);
    assert.equal(r.body.signedOut, true);
    assert.equal((await client.get('/api/auth/me')).body.user, null);
  });

  it('“sign out everywhere else” keeps this device and is logged', async () => {
    const { client } = await h.signup('sess-all@example.com');
    const a = h.client();
    const b = h.client();
    await login('sess-all@example.com')(a);
    await login('sess-all@example.com')(b);
    const r = await client.post('/api/auth/sessions/revoke-others');
    assert.equal(r.body.revoked, 2);
    assert.equal((await a.get('/api/auth/me')).body.user, null);
    assert.equal((await b.get('/api/auth/me')).body.user, null);
    assert.ok((await client.get('/api/auth/me')).body.user);
    assert.ok(((await client.get('/api/auth/security')).body.activity as any[]).some((x) => x.label === 'Signed out of every other device'));
  });

  it('changing the password signs every other device out', async () => {
    const { client, user } = await h.signup('sess-pw@example.com');
    const thief = h.client();
    await login('sess-pw@example.com')(thief);
    const otp = await h.passwordOtp(client, 'sess-pw@example.com', user.phone, PASSWORD);
    const r = await client.post('/api/auth/password', { currentPassword: PASSWORD, newPassword: 'a-brand-new-passphrase', ...otp });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await thief.get('/api/auth/me')).body.user, null, 'whoever had the old password is out');
    assert.ok((await client.get('/api/auth/me')).body.user);
    assert.equal((await login('sess-pw@example.com')(h.client())).status, 401, 'the old password no longer works');
    assert.equal((await login('sess-pw@example.com', 'a-brand-new-passphrase')(h.client())).status, 200);
    assert.ok(((await client.get('/api/auth/security')).body.passwordChangedAt));
  });

  it('a sign-in never lasts more than 90 days, however active', async () => {
    const { client, user } = await h.signup('sess-old@example.com');
    assert.ok((await client.get('/api/auth/me')).body.user);
    h.svc.db.run('UPDATE sessions SET created_at = ? WHERE user_id = ?', new Date(Date.now() - 91 * 86400_000).toISOString(), user.id);
    assert.equal((await client.get('/api/auth/me')).body.user, null);
  });

  it('a new sign-in replaces the session token the request arrived with', async () => {
    const { client, user } = await h.signup('sess-fix@example.com');
    const before = [...client.jar.values()][0]!;
    const r = await client.call('POST', '/api/auth/login', { email: 'sess-fix@example.com', password: PASSWORD });
    assert.equal(r.status, 200);
    const after = [...client.jar.values()][0]!;
    assert.notEqual(before, after);
    assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', user.id)!.n, 1, 'the old one is gone, not left lying around');
    const old = h.client();
    old.jar.set([...client.jar.keys()][0]!, before);
    assert.equal((await old.get('/api/auth/me')).body.user, null);
  });

  it('the session cookie is HttpOnly and SameSite, and Secure when the site is https', async () => {
    const c = h.client();
    const phone = '+15555554441';
    const otp = await h.signupOtp(c, 'sess-cookie@example.com', phone);
    const r = await c.call('POST', '/api/auth/signup', { email: 'sess-cookie@example.com', phone, password: PASSWORD, name: 'Cookie', ...otp });
    const set = r.headers.getSetCookie().find((x) => x.startsWith('ah_session='))!;
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Lax/);
    const secure = await createHarness({ overrides: { cookieSecure: true } });
    try {
      const sc = secure.client();
      const phone = '+15555554442';
      const otp = await secure.signupOtp(sc, 'sess-secure@example.com', phone);
      const s = await sc.call('POST', '/api/auth/signup', { email: 'sess-secure@example.com', phone, password: PASSWORD, name: 'Secure', ...otp });
      const secureCookie = s.headers.getSetCookie().find((x) => x.startsWith('__Host-ah_session='))!;
      assert.match(secureCookie, /Secure/);
      assert.match(secureCookie, /Path=\//);
      assert.doesNotMatch(secureCookie, /Domain=/, 'a __Host- cookie cannot be shared with sibling sites');
    } finally {
      await secure.close();
    }
  });
});

describe('passwords', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('sign-up refuses short, common and email-based passwords with a reason a person can act on', async () => {
    const c = h.client();
    const email = 'ananya.rao@example.com';
    const phone = '+15555554443';
    const tries: [string, RegExp][] = [
      ['short1', /at least 10/],
      ['password123', /most common/],
      ['aaaaaaaaaaaa', /repeats/],
      ['my-pw-asha-ananya-1', /email/],
    ];
    for (const [pw, why] of tries) {
      const otp = await h.signupOtp(c, email, phone);
      const r = await c.post('/api/auth/signup', { email, phone, password: pw, name: 'Ananya Rao', ...otp });
      assert.equal(r.status, 400, pw);
      assert.match(r.body.error.message, why, pw);
    }
    const otp = await h.signupOtp(c, email, phone);
    const ok = await c.post('/api/auth/signup', { email, phone, password: 'a long sentence works fine', name: 'Ananya Rao', ...otp });
    assert.equal(ok.status, 201);
  });

  it('changing it applies the same rules, and only a new password that is different in kind is accepted', async () => {
    const { client, user } = await h.signup('pw-change@example.com');
    const change = async (newPassword: string) => {
      const sent = await client.post('/api/auth/password/send-otp', { currentPassword: PASSWORD });
      assert.equal(sent.status, 200);
      const codes = h.brevoCodes('pw-change@example.com', user.phone);
      return client.post('/api/auth/password', { currentPassword: PASSWORD, newPassword, challengeId: sent.body.challengeId, ...codes });
    };
    assert.equal((await change('password123')).status, 400);
    assert.equal((await change('short')).status, 400);
    assert.equal((await change('pw-change-is-my-pass')).status, 400, 'contains the email name');
    assert.equal((await change('blue lantern river 42')).status, 200);
  });

  it('is stored as a salted scrypt hash, never as the password', async () => {
    const { user } = await h.signup('pw-hash@example.com');
    const row = h.svc.db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', user.id)!;
    assert.match(row.password_hash, /^scrypt\$16384\$8\$1\$/);
    assert.ok(!row.password_hash.includes(PASSWORD));
  });
});

describe('account recovery from the server (npm run account)', () => {
  it('turns off two-step sign-in for someone who lost their phone and codes, and signs their devices out', async () => {
    const h = await createHarness();
    try {
      const { client, user } = await h.signup('lost@example.com', 'Lost Phone');
      const setup = await client.post('/api/auth/2fa/setup', { password: PASSWORD });
      assert.equal((await client.post('/api/auth/2fa/enable', { code: totpCode(setup.body.secret) })).status, 200);
      const before = await h.client().post('/api/auth/login', { email: 'lost@example.com', password: PASSWORD });
      assert.equal(before.body.needsTwoFactor, true, 'a password alone is not enough');

      const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'server/cli/account.ts', ...args], { env: { ...process.env, DATA_DIR: h.config.dataDir }, encoding: 'utf8', cwd: process.cwd() });
      assert.throws(() => run('reset-2fa', 'nobody@example.com'), /No account/);
      assert.match(run('reset-2fa', 'LOST@example.com'), /Two-step sign-in is off/);

      assert.equal((await client.get('/api/auth/me')).body.user, null, 'the old session is gone');
      const after = await h.client().post('/api/auth/login', { email: 'lost@example.com', password: PASSWORD });
      assert.equal(after.status, 200);
      assert.ok(after.body.user, 'a password is enough again');
      assert.equal(h.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', user.id)!.n, 0);
    } finally {
      await h.close();
    }
  });

  it('gives a temporary password that works once the old one is gone', async () => {
    const h = await createHarness();
    try {
      await h.signup('forgot@example.com', 'Forgot It');
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'server/cli/account.ts', 'reset-password', 'forgot@example.com'], { env: { ...process.env, DATA_DIR: h.config.dataDir }, encoding: 'utf8', cwd: process.cwd() });
      const temporary = /\n {2}(\S+)\n/.exec(out)![1]!;
      assert.ok(temporary.length >= 20);
      assert.equal((await h.client().post('/api/auth/login', { email: 'forgot@example.com', password: PASSWORD })).status, 401, 'the old password stops working');
      assert.equal((await h.client().post('/api/auth/login', { email: 'forgot@example.com', password: temporary })).status, 200);
    } finally {
      await h.close();
    }
  });
});
