import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALLOWED_PERMISSIONS, navigationPolicy, parseServerUrl, permissionAllowed, safeExternalUrl } from '../src/urls';
import { isTrustedSender, parseUseCloud } from '../src/ipc';
import { linuxAutostartEntry } from '../src/autostart';
import { sanitizeBounds } from '../src/bounds';

describe('which server address is accepted', () => {
  it('adds https, keeps only the origin, and accepts plain http only for this computer', () => {
    assert.deepEqual(parseServerUrl('agents.mycompany.com'), { ok: true, origin: 'https://agents.mycompany.com' });
    assert.deepEqual(parseServerUrl('  https://agents.mycompany.com/login?x=1#top '), { ok: true, origin: 'https://agents.mycompany.com' });
    assert.deepEqual(parseServerUrl('https://agents.mycompany.com:8443/'), { ok: true, origin: 'https://agents.mycompany.com:8443' });
    assert.deepEqual(parseServerUrl('localhost:3000'), { ok: true, origin: 'http://localhost:3000' });
    assert.deepEqual(parseServerUrl('http://127.0.0.1:3000/'), { ok: true, origin: 'http://127.0.0.1:3000' });
  });
  it('refuses what could leak a sign-in or run something else', () => {
    for (const bad of ['', '   ', 'http://agents.mycompany.com', 'http://192.168.1.20:3000', 'ftp://x.example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@agents.mycompany.com', 'two words.com', 'intranet', 'https://', 'data:text/html,hi']) {
      const r = parseServerUrl(bad);
      assert.equal(r.ok, false, `should refuse ${JSON.stringify(bad)}`);
      if (!r.ok) assert.ok(r.reason.length > 10);
    }
  });
});

describe('where the window may go', () => {
  const origin = 'https://agents.example.com';
  it('stays on the server, follows app sign-in pages, and sends everything else to the browser', () => {
    assert.equal(navigationPolicy('https://agents.example.com/w/1/inbox', origin), 'allow');
    assert.equal(navigationPolicy('https://accounts.google.com/o/oauth2/v2/auth?x=1', origin), 'allow');
    assert.equal(navigationPolicy('https://www.instagram.com/oauth/authorize', origin), 'allow');
    assert.equal(navigationPolicy('https://x.com/i/oauth2/authorize', origin), 'allow');
    assert.equal(navigationPolicy('https://example.org/', origin), 'external');
    assert.equal(navigationPolicy('http://agents.example.com/', origin), 'external', 'another scheme is another origin');
    assert.equal(navigationPolicy('https://agents.example.com.evil.test/', origin), 'external');
    assert.equal(navigationPolicy('https://evilgoogle.com/', origin), 'external', 'a look-alike of a sign-in host is not one');
    assert.equal(navigationPolicy('https://google.com.evil.test/', origin), 'external');
    assert.equal(navigationPolicy('mailto:a@b.co', origin), 'external');
  });
  it('refuses schemes that could run code or read files', () => {
    for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,<script>1</script>', 'chrome://gpu', 'devtools://devtools', 'about:blank', 'not a url', 'https://user:pw@agents.example.com/']) assert.equal(navigationPolicy(u, origin), 'deny', u);
  });
  it('lets only the app’s own server use the microphone and notifications', () => {
    assert.equal(permissionAllowed('media', 'https://agents.example.com/w/1/calls', origin), true);
    assert.equal(permissionAllowed('notifications', 'https://agents.example.com/', origin), true);
    assert.equal(permissionAllowed('media', 'https://other.example.com/', origin), false);
    assert.equal(permissionAllowed('geolocation', 'https://agents.example.com/', origin), false);
    assert.equal(permissionAllowed('openExternal', 'https://agents.example.com/', origin), false);
    assert.equal(permissionAllowed('media', 'not a url', origin), false);
    assert.ok(!ALLOWED_PERMISSIONS.has('camera') && !ALLOWED_PERMISSIONS.has('clipboard-read') && !ALLOWED_PERMISSIONS.has('hid'));
  });
  it('opens only web and mail links in the browser', () => {
    assert.equal(safeExternalUrl('https://example.org/a b'), 'https://example.org/a%20b');
    assert.equal(safeExternalUrl('mailto:a@b.co'), 'mailto:a@b.co');
    for (const u of ['file:///C:/Windows/System32/calc.exe', 'smb://host/share', 'ms-msdt:/id', 'javascript:1', '']) assert.equal(safeExternalUrl(u), null, u);
  });
});

describe('who may talk to the main process', () => {
  it('only the app’s own setup page', () => {
    const page = '/opt/AgentHive/resources/app/renderer/app.html';
    assert.equal(isTrustedSender('file:///opt/AgentHive/resources/app/renderer/app.html#setup', page), true);
    assert.equal(isTrustedSender('file:///opt/AgentHive/resources/app/renderer/app.html?x=1', page), true);
    assert.equal(isTrustedSender('https://agents.example.com/', page), false);
    assert.equal(isTrustedSender('file:///tmp/evil.html', page), false);
    assert.equal(isTrustedSender(undefined, page), false);
    assert.equal(isTrustedSender('', page), false);
    assert.deepEqual(parseUseCloud({ url: 'agents.example.com' }), { url: 'agents.example.com' });
    for (const bad of [null, 'x', 5, {}, { url: 5 }, { url: '' }, { url: 'x'.repeat(301) }]) assert.equal(parseUseCloud(bad), null);
  });
});

describe('start at login on Linux', () => {
  it('quotes the path so a space or a $ cannot change the command', () => {
    const t = linuxAutostartEntry('/opt/Agent Hive/agenthive', ['--hidden']);
    assert.match(t, /^Exec="\/opt\/Agent Hive\/agenthive" "--hidden"$/m);
    assert.match(linuxAutostartEntry('/x/$(rm -rf ~)/a"b`c'), /Exec="\/x\/\\\$\(rm -rf ~\)\/a\\"b\\`c"/);
  });
});

describe('restoring the window position', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  it('keeps a position that is on a screen and drops one that is not', () => {
    assert.deepEqual(sanitizeBounds({ x: 100, y: 50, width: 1200, height: 800 }, screens), { x: 100, y: 50, width: 1200, height: 800 });
    assert.equal(sanitizeBounds({ x: 4000, y: 50, width: 1200, height: 800 }, screens), null, 'a monitor that was unplugged');
    assert.equal(sanitizeBounds({ x: 1850, y: 1050, width: 1200, height: 800 }, screens), null, 'only a sliver is visible');
    assert.equal(sanitizeBounds(null, screens), null);
    assert.equal(sanitizeBounds({ x: 0, y: 0, width: 1200, height: 800 }, []), null);
  });
  it('never restores a window smaller than the app can use or bigger than the screen', () => {
    const small = sanitizeBounds({ x: 0, y: 0, width: 200, height: 100 }, screens)!;
    assert.ok(small.width >= 900 && small.height >= 600);
    const huge = sanitizeBounds({ x: 0, y: 0, width: 9000, height: 9000 }, screens)!;
    assert.ok(huge.width <= 1920 && huge.height <= 1080);
  });
});
