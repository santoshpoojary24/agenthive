import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ConfigStore, DEFAULTS, normalizeConfig } from '../src/config';
import { loadOrCreateAppSecret, SecretUnreadable, setAsideAppSecret, type Cipher } from '../src/secrets';
import { lineSplitter, RotatingLog, scrub } from '../src/logfile';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ahd-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('the settings file', () => {
  it('starts from defaults, saves atomically with private permissions, and reads back', () => {
    const f = path.join(tmp(), 'cfg', 'config.json');
    const s = new ConfigStore(f);
    assert.deepEqual(s.load(), DEFAULTS);
    s.update({ mode: 'cloud', cloudUrl: 'https://agents.example.com/login' });
    assert.equal(new ConfigStore(f).load().cloudUrl, 'https://agents.example.com');
    assert.equal(new ConfigStore(f).load().mode, 'cloud');
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(f)), ['config.json'], 'no temporary file is left behind');
  });
  it('survives a damaged file by keeping it aside and starting again', () => {
    const f = path.join(tmp(), 'config.json');
    fs.writeFileSync(f, '{ not json');
    assert.deepEqual(new ConfigStore(f).load(), DEFAULTS);
    assert.ok(fs.existsSync(`${f}.damaged`));
  });
  it('replaces every wrong value with a safe one instead of trusting the file', () => {
    const c = normalizeConfig({ mode: 'root', cloudUrl: 'javascript:alert(1)', localPort: 80, launchAtLogin: 'yes', closeToTray: 0, bounds: { x: 'a' }, maximized: 1 });
    assert.equal(c.mode, null);
    assert.equal(c.cloudUrl, null);
    assert.equal(c.localPort, DEFAULTS.localPort, 'ports below 1024 are not used');
    assert.equal(c.launchAtLogin, false);
    assert.equal(c.closeToTray, true);
    assert.equal(c.bounds, null);
    assert.equal(normalizeConfig({ mode: 'cloud' }).mode, null, 'cloud without an address means choose again');
    assert.equal(normalizeConfig({ mode: 'cloud', cloudUrl: 'http://evil.example.com' }).mode, null);
    assert.equal(normalizeConfig(null).mode, null);
    assert.equal(normalizeConfig([]).version, 1);
  });
});

const fakeCipher = (available = true): Cipher => ({ available: () => available, encrypt: (s) => Buffer.from(`enc:${Buffer.from(s).reverse().toString('latin1')}`, 'latin1'), decrypt: (b) => { const t = b.toString('latin1'); if (!t.startsWith('enc:')) throw new Error('bad'); return Buffer.from(t.slice(4), 'latin1').reverse().toString(); } });

describe('the key that locks stored tokens', () => {
  it('is made once, kept encrypted by the OS key store, and read back the same', () => {
    const d = tmp();
    const a = loadOrCreateAppSecret(d, fakeCipher());
    assert.equal(a.created, true);
    assert.equal(a.protection, 'os');
    assert.ok(a.secret.length >= 32);
    const onDisk = fs.readFileSync(path.join(d, 'app-secret.enc'), 'latin1');
    assert.ok(!onDisk.includes(a.secret), 'the key is not stored in the clear');
    const b = loadOrCreateAppSecret(d, fakeCipher());
    assert.deepEqual({ ...b, created: false }, { secret: a.secret, created: false, protection: 'os' });
    assert.equal(b.created, false);
  });
  it('falls back to a private file when the computer has no key store, and moves it into one later', () => {
    const d = tmp();
    const a = loadOrCreateAppSecret(d, fakeCipher(false));
    assert.equal(a.protection, 'file-permissions');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(d, 'app-secret.txt')).mode & 0o777, 0o600);
    const b = loadOrCreateAppSecret(d, fakeCipher(true));
    assert.equal(b.secret, a.secret, 'the same key, so nothing stored becomes unreadable');
    assert.equal(b.protection, 'os');
    assert.equal(fs.existsSync(path.join(d, 'app-secret.txt')), false);
  });
  it('never invents a new key when the old one can not be unlocked, and sets it aside only when told to', () => {
    const d = tmp();
    const a = loadOrCreateAppSecret(d, fakeCipher());
    const broken: Cipher = { ...fakeCipher(), decrypt: () => { throw new Error('keychain changed'); } };
    assert.throws(() => loadOrCreateAppSecret(d, broken), SecretUnreadable);
    assert.throws(() => loadOrCreateAppSecret(d, fakeCipher(false)), SecretUnreadable, 'the key store went away');
    assert.ok(fs.existsSync(path.join(d, 'app-secret.enc')), 'the file is untouched');
    const moved = setAsideAppSecret(d, 123);
    assert.equal(moved.length, 1);
    assert.ok(fs.existsSync(`${path.join(d, 'app-secret.enc')}.unreadable-123`), 'kept, not deleted');
    const fresh = loadOrCreateAppSecret(d, fakeCipher());
    assert.equal(fresh.created, true);
    assert.notEqual(fresh.secret, a.secret);
  });
  it('refuses a key file that is too short', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'app-secret.txt'), 'short');
    assert.throws(() => loadOrCreateAppSecret(d, fakeCipher(false)), SecretUnreadable);
  });
});

describe('the log', () => {
  it('hides keys and tokens', () => {
    assert.equal(scrub('token ahp_AbCdEfGh12345678 used'), 'token ahp_[hidden] used');
    assert.equal(scrub('key AQ.Ab8RN6Jx2mPqL0aTestKeyWithDots'), 'key AQ.[hidden]');
    assert.equal(scrub('AIzaSyA1234567890abcdefghijklmnop'), 'AIza[hidden]');
    assert.equal(scrub('Authorization: Bearer abcdefghijklmnop12345'), 'Authorization: Bearer [hidden]');
    assert.equal(scrub('APP_SECRET=abcdef0123456789 started'), 'APP_SECRET=[hidden] started');
    assert.equal(scrub('nothing secret here'), 'nothing secret here');
  });
  it('rotates so it never grows without end', () => {
    const f = path.join(tmp(), 'logs', 'server.log');
    const log = new RotatingLog(f, 200, 2);
    for (let i = 0; i < 60; i++) log.write(`line number ${i} with some padding text`);
    const files = fs.readdirSync(path.dirname(f)).sort();
    assert.deepEqual(files, ['server.log', 'server.log.1', 'server.log.2']);
    for (const n of files) assert.ok(fs.statSync(path.join(path.dirname(f), n)).size <= 260);
    assert.match(fs.readFileSync(f, 'utf8'), /line number 59/, 'the newest line is in the live file');
  });
  it('turns chunks of output into whole lines', () => {
    const out: string[] = [];
    const s = lineSplitter((l) => out.push(l));
    s.push('one\ntw');
    s.push('o\nthr');
    s.push('ee');
    s.flush();
    assert.deepEqual(out, ['one', 'two', 'three']);
  });
});
