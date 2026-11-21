import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scrubDeep, scrubSecrets } from '../../server/lib/secret-scan.ts';

const fake = {
  google: 'AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q',
  googleNew: 'AQ.Ab8RN6IcdDmBkSomeLongKeyValue_1234567890',
  openai: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  stripe: ['sk', 'live', '51H8abcdefghijKLMNOP'].join('_'), // assembled so scanners do not flag this test file
  razorpay: ['rzp', 'live', 'AbCdEfGh123456'].join('_'),
  telegram: '123456789:AAHtestTelegramTokenForTests_abcdefghij',
  meta: 'EAAGm0PX4ZCpsBAKexampleexampleexampleexampleexample1234',
  slack: ['xoxb', '1234567890', 'abcdefghijkl'].join('-'),
  github: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  twilio: 'AC' + '0123456789abcdef0123456789abcdef',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk_lmnop',
  pem: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
};

describe('secret scrubbing', () => {
  it('removes every kind of key and token, wherever it sits in a sentence', () => {
    for (const [name, value] of Object.entries(fake)) {
      const r = scrubSecrets(`Sure! Here you go: ${value} — let me know if that helps.`);
      assert.ok(!r.text.includes(value.slice(0, 20)), `${name} was left in: ${r.text}`);
      assert.match(r.text, /^Sure! Here you go: \[removed\]/, name);
      assert.ok(r.text.endsWith('let me know if that helps.') || name === 'pem', name);
      assert.ok(r.found.length > 0, name);
    }
  });

  it('removes a password written into a web address, and a bearer header', () => {
    assert.equal(scrubSecrets('Open postgres://admin:hunter2pass@db.internal:5432/app please').text, 'Open [removed] please');
    assert.match(scrubSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345').text, /Authorization: \[removed\]/);
  });

  it('removes exact secret values the server knows, even with no recognisable shape', () => {
    const secret = 'kJ8s-9Zq_plain-master-secret-value-xyz';
    const r = scrubSecrets(`The master key is ${secret}, ok?`, [secret, undefined, 'short']);
    assert.equal(r.text, 'The master key is [removed], ok?');
    assert.deepEqual(r.found, ['A stored secret']);
    assert.equal(scrubSecrets('this is short', ['short']).text, 'this is short', 'tiny values are ignored, they would mangle ordinary words');
  });

  it('leaves ordinary customer messages completely alone', () => {
    const clean = [
      'Your order #A12345 ships tomorrow. Tracking: https://track.example.com/AB123456789IN',
      'Call us on +91 98765 43210 between 10am and 6pm. Email: hello@acme.test',
      'The code word is sk-ip this one. Price ₹1,499 (was ₹1,999) — 25% off!',
      'Booking ID BK-20260301-001 confirmed for 3:30 PM on 14 March 2026.',
      'Visit https://acme.example.com/products?id=1234567890123456 for details.',
      'UPI: acme@okhdfc, Account 123456789012, IFSC HDFC0001234',
    ];
    for (const t of clean) {
      const r = scrubSecrets(t);
      assert.equal(r.text, t);
      assert.deepEqual(r.found, []);
    }
  });

  it('cleans every text inside an object and list, and leaves the shape and numbers alone', () => {
    const r = scrubDeep({ to: 'a@b.co', body: `key ${fake.google}`, nested: { list: ['fine', `token ${fake.github}`], n: 5, ok: true } });
    assert.deepEqual(r.value, { to: 'a@b.co', body: 'key [removed]', nested: { list: ['fine', 'token [removed]'], n: 5, ok: true } });
    assert.deepEqual(r.found.sort(), ['GitHub token', 'Google API key']);
    assert.deepEqual(scrubDeep({ a: 'plain' }).found, []);
  });
});
