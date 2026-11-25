import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { buildZipArchive, crc32, safeZipSlug } from '../../server/lib/zip.ts';

test('crc32 matches standard IEEE 802.3 vector', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
});

test('safeZipSlug normalizes titles safely', () => {
  assert.equal(safeZipSlug('Build a Login Page with Shopping Website!'), 'build-a-login-page-with-shopping-website');
  assert.equal(safeZipSlug('   ///   '), 'agenthive-project');
});

test('buildZipArchive produces a valid PKZIP archive with nested folder structure', () => {
  const buf = buildZipArchive(
    [
      { path: 'index.html', content: '<!doctype html><html><body><h1>Shop</h1></body></html>\n' },
      { path: 'styles/main.css', content: 'body { margin: 0; }\n' },
      { path: 'scripts/auth.js', content: 'export const login = () => true;\n' },
      { path: 'scripts/shop.js', content: 'export const cart = [];\n' },
      { path: '../../escape.txt', content: 'ignored' },
    ],
    'my-shop',
  );

  // Starts with Local File Header magic PK\x03\x04 and contains EOCD PK\x05\x06
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
  assert.ok(buf.includes(Buffer.from('my-shop/styles/main.css')));
  assert.ok(buf.includes(Buffer.from('my-shop/scripts/auth.js')));
  assert.ok(!buf.includes(Buffer.from('escape.txt')), 'path traversal entries are sanitized/excluded or confined cleanly');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-zip-test-'));
  const zipFile = path.join(tmp, 'site.zip');
  const outDir = path.join(tmp, 'out');
  try {
    fs.writeFileSync(zipFile, buf);
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipFile}' -DestinationPath '${outDir}' -Force`,
      ]);
      assert.match(fs.readFileSync(path.join(outDir, 'my-shop', 'index.html'), 'utf8'), /<h1>Shop<\/h1>/);
      assert.match(fs.readFileSync(path.join(outDir, 'my-shop', 'styles', 'main.css'), 'utf8'), /margin: 0/);
      assert.match(fs.readFileSync(path.join(outDir, 'my-shop', 'scripts', 'auth.js'), 'utf8'), /login/);
      assert.match(fs.readFileSync(path.join(outDir, 'my-shop', 'scripts', 'shop.js'), 'utf8'), /cart/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
