import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sha256Hex } from '../../server/lib/crypto.ts';
import { createHarness, type Harness } from '../helpers/harness.ts';

let h: Harness;
before(async () => {
  h = await createHarness();
});
after(async () => h.close());

describe('email verification', () => {
  it('requires a one-time email code without sending SMS and consumes the challenge once', async () => {
    const client = h.client();
    const email = 'otp-signup@example.com';
    const otp = await h.signupOtp(client, email);
    assert.equal(h.world.to('brevo', '/transactionalSMS/send').length, 0);
    const record = h.svc.db.get<{ email_code_hash: string; phone_code_hash: string }>(
      'SELECT email_code_hash, phone_code_hash FROM auth_otp_challenges WHERE id = ?',
      otp.challengeId,
    )!;
    assert.notEqual(record.email_code_hash, otp.emailCode);
    assert.equal(record.phone_code_hash, '');

    const wrongEmailCode = otp.emailCode === '000000' ? '000001' : '000000';
    const rejected = await client.post('/api/auth/signup', {
      name: 'OTP User',
      email,
      password: 'a-very-good-password',
      ...otp,
      emailCode: wrongEmailCode,
    });
    assert.equal(rejected.status, 400);

    const created = await client.post('/api/auth/signup', { name: 'OTP User', email, password: 'a-very-good-password', ...otp });
    assert.equal(created.status, 201);
    assert.equal(created.body.user.emailVerified, true);
    assert.equal(created.body.user.phoneVerified, false);
    assert.ok(h.svc.db.get('SELECT consumed_at FROM auth_otp_challenges WHERE id = ?', otp.challengeId));
    assert.equal((await client.post('/api/auth/signup', { name: 'OTP User', email, password: 'a-very-good-password', ...otp })).status, 400);
  });

  it('expires codes and locks a challenge after five incorrect attempts', async () => {
    const expiredClient = h.client();
    const expiredOtp = await h.signupOtp(expiredClient, 'expired-otp@example.com', '+15555557772');
    h.svc.db.run('UPDATE auth_otp_challenges SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1_000).toISOString(), expiredOtp.challengeId);
    const expired = await expiredClient.post('/api/auth/signup', {
      name: 'Expired User',
      email: 'expired-otp@example.com',
      phone: '+15555557772',
      password: 'a-very-good-password',
      ...expiredOtp,
    });
    assert.equal(expired.status, 400);
    assert.match(expired.body.error.message, /expired/i);

    const client = h.client();
    const email = 'wrong-otp@example.com';
    const phone = '+15555557773';
    const otp = await h.signupOtp(client, email, phone);
    const wrongCode = otp.emailCode === '000000' ? '000001' : '000000';
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      statuses.push((await client.post('/api/auth/signup', {
        name: 'Wrong Code User',
        email,
        phone,
        password: 'a-very-good-password',
        ...otp,
        emailCode: wrongCode,
      })).status);
    }
    assert.deepEqual(statuses, [400, 400, 400, 400, 429]);
    const row = h.svc.db.get<{ email_attempts: number; consumed_at: string | null }>(
      'SELECT email_attempts, consumed_at FROM auth_otp_challenges WHERE id = ?',
      otp.challengeId,
    )!;
    assert.equal(row.email_attempts, 5);
    assert.ok(row.consumed_at);
  });

  it('limits OTP sends per email/phone even after earlier challenges are superseded', async () => {
    const client = h.client();
    for (let i = 0; i < 5; i++) {
      if (i > 0) {
        h.svc.db.run(
          'UPDATE auth_otp_send_limits SET last_sent_at = ? WHERE destination_hash = ?',
          new Date(Date.now() - 31_000).toISOString(),
          sha256Hex(`${h.config.appSecret}:otp-destination:email:throttle-otp@example.com`),
        );
      }
      const sent = await client.post('/api/auth/signup/send-otp', { email: 'throttle-otp@example.com', phone: '+15555557774' });
      assert.equal(sent.status, 200);
    }
    const blocked = await client.post('/api/auth/signup/send-otp', { email: 'throttle-otp@example.com', phone: '+15555557774' });
    assert.equal(blocked.status, 429);
  });

  it('requires 30 seconds between OTP sends to the same email', async () => {
    const client = h.client();
    const email = 'otp-cooldown@example.com';
    assert.equal((await client.post('/api/auth/signup/send-otp', { email })).status, 200);
    const blocked = await client.post('/api/auth/signup/send-otp', { email });
    assert.equal(blocked.status, 429);
    assert.match(blocked.body.error.message, /wait \d+ seconds?/i);

    h.svc.db.run(
      'UPDATE auth_otp_send_limits SET last_sent_at = ? WHERE destination_hash = ?',
      new Date(Date.now() - 31_000).toISOString(),
      sha256Hex(`${h.config.appSecret}:otp-destination:email:${email}`),
    );
    assert.equal((await client.post('/api/auth/signup/send-otp', { email })).status, 200);
  });

  it('fails explicitly when Brevo is missing or cannot deliver, without leaving usable challenges', async () => {
    const unconfigured = await createHarness({ overrides: { brevo: { apiKey: undefined } } });
    try {
      const response = await unconfigured.client().post('/api/auth/signup/send-otp', { email: 'nobody@example.com', phone: '+15555557775' });
      assert.equal(response.status, 503);
      assert.equal(response.body.error.code, 'otp_unavailable');
    } finally {
      await unconfigured.close();
    }

    const failing = await createHarness();
    try {
      failing.world.on(
        (request) => request.service === 'brevo' && request.path === '/v3/smtp/email',
        (_request, response) => response.json(503, { message: 'provider down' }),
      );
      const result = await failing.client().post('/api/auth/signup/send-otp', { email: 'delivery-fail@example.com', phone: '+15555557776' });
      assert.equal(result.status, 503);
      assert.equal(result.body.error.code, 'otp_delivery_failed');
      assert.equal(failing.svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM auth_otp_challenges')!.n, 0);
    } finally {
      await failing.close();
    }
  });
});

it('rate-limits password sign-in attempts by source IP', async () => {
  const limited = await createHarness({ overrides: { loginRatePer15Min: 2 } });
  try {
    const client = limited.client();
    assert.equal((await client.post('/api/auth/login', { email: 'unknown@example.com', password: 'wrong-password' })).status, 401);
    assert.equal((await client.post('/api/auth/login', { email: 'unknown@example.com', password: 'wrong-password' })).status, 401);
    const blocked = await client.post('/api/auth/login', { email: 'unknown@example.com', password: 'wrong-password' });
    assert.equal(blocked.status, 429);
  } finally {
    await limited.close();
  }
});
