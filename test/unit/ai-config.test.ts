import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../server/config.ts';

describe('AI provider configuration', () => {
  it('loads server-side keys, provider order and model overrides', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-ai-config-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        DATA_DIR: dataDir,
        GOOGLE_KEY: 'google-test-key',
        AGNES_KEY: 'agnes-test-key',
        OPENROUTER_KEY: 'openrouter-test-key',
        AI_PROVIDER_ORDER: 'openrouter,google,agnes',
        OPENROUTER_MODEL: 'provider/model',
        OPENROUTER_MODEL_SMART: 'provider/smart-model',
        OPENROUTER_MODEL_ECONOMY: 'provider/economy-model',
      } as NodeJS.ProcessEnv, { dataDir, appSecret: 'test-app-secret-that-is-long-enough-123' });

      assert.equal(config.gemini.apiKey, 'google-test-key');
      assert.deepEqual(config.aiProviders.order, ['openrouter', 'google', 'agnes']);
      assert.equal(config.aiProviders.providers.find((provider) => provider.id === 'openrouter')?.model, 'provider/model');
      assert.deepEqual(config.aiProviders.providers.find((provider) => provider.id === 'openrouter')?.models, {
        smart: 'provider/smart-model',
        balanced: 'provider/model',
        economy: 'provider/economy-model',
      });
      assert.equal(config.aiProviders.providers.find((provider) => provider.id === 'agnes')?.apiKey, 'agnes-test-key');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown and duplicate fallback provider IDs', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-ai-config-'));
    try {
      assert.throws(
        () => loadConfig({ NODE_ENV: 'test', DATA_DIR: dataDir, AI_PROVIDER_ORDER: 'google,unknown' } as NodeJS.ProcessEnv, {
          dataDir,
          appSecret: 'test-app-secret-that-is-long-enough-123',
        }),
        /AI_PROVIDER_ORDER must contain unique provider IDs/,
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
