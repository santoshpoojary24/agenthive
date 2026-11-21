import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { base32Decode, base32Encode, hotp, looksLikeRecoveryCode, newRecoveryCode, newTotpSecret, normalizeRecoveryCode, otpauthUrl, totpCode, verifyTotp } from '../../server/lib/totp.ts';

describe('TOTP', () => {
  // RFC 4226 appendix D: the published test values for the secret "12345678901234567890"
  it('matches the RFC 4226 HOTP test vectors', () => {
    const secret = Buffer.from('12345678901234567890');
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, i) => assert.equal(hotp(secret, i), code, `counter ${i}`));
  });

  // RFC 6238 appendix B (SHA-1, 8 digits there; we use the last 6 of the same values)
  it('matches the RFC 6238 TOTP test vectors', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    const vectors: [number, string][] = [
      [59, '287082'],
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
    ];
    for (const [t, code] of vectors) assert.equal(totpCode(secret, t * 1000), code, `time ${t}`);
  });

  it('round-trips base32 and rejects junk', () => {
    const s = newTotpSecret();
    assert.match(s, /^[A-Z2-7]{32}$/);
    assert.equal(base32Encode(base32Decode(s)), s);
    assert.deepEqual(base32Decode('jbsw y3dp-ehpk 3pxp'), base32Decode('JBSWY3DPEHPK3PXP'), 'spaces, dashes and case do not matter');
    assert.throws(() => base32Decode('not*valid'));
  });

  it('accepts the current code and one step of clock drift, nothing else', () => {
    const s = newTotpSecret();
    const now = 1_700_000_000_000;
    assert.ok(verifyTotp(s, totpCode(s, now), { nowMs: now }) !== null);
    assert.ok(verifyTotp(s, totpCode(s, now - 30_000), { nowMs: now }) !== null, 'previous step');
    assert.ok(verifyTotp(s, totpCode(s, now + 30_000), { nowMs: now }) !== null, 'next step');
    assert.equal(verifyTotp(s, totpCode(s, now - 90_000), { nowMs: now }), null, 'three steps old');
    assert.equal(verifyTotp(s, totpCode(s, now + 90_000), { nowMs: now }), null, 'three steps ahead');
  });

  it('refuses malformed codes and other secrets', () => {
    const s = newTotpSecret();
    const now = Date.now();
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34', null as any, undefined as any]) assert.equal(verifyTotp(s, bad, { nowMs: now }), null, String(bad));
    assert.equal(verifyTotp(newTotpSecret(), totpCode(s, now), { nowMs: now }), null);
    assert.ok(verifyTotp(s, ` ${totpCode(s, now).slice(0, 3)} ${totpCode(s, now).slice(3)} `, { nowMs: now }) !== null, 'a code typed with a space is fine');
  });

  it('a used code cannot be used again (replay), but the next one can', () => {
    const s = newTotpSecret();
    const now = 1_700_000_000_000;
    const step = verifyTotp(s, totpCode(s, now), { nowMs: now })!;
    assert.equal(verifyTotp(s, totpCode(s, now), { nowMs: now, afterStep: step }), null, 'same code, same step');
    assert.equal(verifyTotp(s, totpCode(s, now - 30_000), { nowMs: now, afterStep: step }), null, 'an older code after a newer one');
    assert.ok(verifyTotp(s, totpCode(s, now + 30_000), { nowMs: now + 30_000, afterStep: step }) !== null, 'the next code works');
  });

  it('builds a link authenticator apps understand', () => {
    const u = otpauthUrl({ secret: 'JBSWY3DPEHPK3PXP', account: 'asha@acme.test', issuer: 'AgentHive' });
    assert.equal(u, 'otpauth://totp/AgentHive:asha%40acme.test?secret=JBSWY3DPEHPK3PXP&issuer=AgentHive&algorithm=SHA1&digits=6&period=30');
  });

  it('makes unambiguous recovery codes that can be typed any way', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = newRecoveryCode();
      assert.match(c, /^[2-9a-hjkmnp-z]{5}-[2-9a-hjkmnp-z]{5}$/);
      seen.add(c);
    }
    assert.equal(seen.size, 200);
    const c = newRecoveryCode();
    assert.equal(normalizeRecoveryCode(c.toUpperCase().replace('-', ' ')), normalizeRecoveryCode(c));
    assert.ok(looksLikeRecoveryCode(c));
    assert.equal(looksLikeRecoveryCode('123456'), false, 'a six digit code is an authenticator code');
  });
});
