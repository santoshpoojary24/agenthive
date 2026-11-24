import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../server/config.ts';

test('FreeLLMAPI requires a base URL and key and normalizes its OpenAI API base', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'test', FREELLMAPI_API_KEY: 'router-key' }),
    /FREELLMAPI_BASE_URL and FREELLMAPI_API_KEY must be configured together/,
  );
  assert.throws(
    () => loadConfig({ NODE_ENV: 'test', FREELLMAPI_BASE_URL: 'https://router.example.com' }),
    /FREELLMAPI_BASE_URL and FREELLMAPI_API_KEY must be configured together/,
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-freellmapi-config-'));
  try {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      APP_SECRET: 'test-secret-with-more-than-thirty-two-characters',
      FREELLMAPI_BASE_URL: 'https://router.example.com/v1/',
      FREELLMAPI_API_KEY: 'router-key',
    });
    assert.equal(config.freellmapi.baseUrl, 'https://router.example.com/v1');
    assert.deepEqual(config.freellmapi.models, { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
