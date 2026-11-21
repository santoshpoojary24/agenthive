import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkPassword } from '../../server/lib/password-policy.ts';

describe('password policy', () => {
  it('asks for ten characters or more', () => {
    assert.match(checkPassword('short1')!, /at least 10/);
    assert.match(checkPassword('123456789')!, /at least 10/);
    assert.equal(checkPassword('longenough1'), null);
    assert.match(checkPassword('x'.repeat(201))!, /too long/);
  });
  it('refuses the passwords everyone tries first, in any case', () => {
    for (const bad of ['password123', 'PASSWORD123', 'qwertyuiop', '1234567890', 'iloveyou123', 'Welcome123', 'passwordpassword']) assert.ok(checkPassword(bad), bad);
  });
  it('refuses repetition and keyboard walks', () => {
    for (const bad of ['aaaaaaaaaaaa', 'abababababab', '0000000000000', 'asdfghjklzasdfghjklz']) assert.ok(checkPassword(bad), bad);
  });
  it('refuses a password built from the email address', () => {
    assert.match(checkPassword('my-santoshpoojary2004-pass', { email: 'santoshpoojary2004@gmail.com' }) ?? '', /email/, 'contains the part before the @');
    assert.match(checkPassword('my-pw-ananya-1', { email: 'ananya.rao@example.com' }) ?? '', /email/, 'a name taken from the address');
    assert.equal(checkPassword('blue-lantern-river-42', { email: 'asha@acme.test' }), null);
    assert.equal(checkPassword('some-asha-thing-here', { email: 'asha@acme.test' }), null, 'short local parts are not a reliable signal');
  });
  it('welcomes a long sentence with no symbols at all', () => {
    assert.equal(checkPassword('my cat sleeps on the warm windowsill'), null);
    assert.equal(checkPassword('a-very-good-password'), null);
  });
});
