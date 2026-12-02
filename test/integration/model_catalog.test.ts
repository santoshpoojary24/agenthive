import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AiProviderConfig } from '../../server/config.ts';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';

/**
 * The model pickers (Chatbot, Assistant, AI Engineer, employees, workflow steps) must show every model the providers offer,
 * read fresh whenever the site is opened, without sending test messages, and without one broken provider hiding the rest.
 */
const provider = (id: 'nvidia' | 'openrouter' | 'google', apiKey: string): AiProviderConfig => {
  const models = (model: string) => ({ smart: `${model}-smart`, balanced: model, economy: `${model}-economy` });
  const details = {
    google: { name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-test', models: models('gemini-test'), dashboardUrl: 'https://aistudio.google.com/rate-limit' },
    nvidia: { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia-test', models: models('nvidia-test'), dashboardUrl: 'https://build.nvidia.com' },
    openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter-test', models: models('openrouter-test'), dashboardUrl: 'https://openrouter.ai/settings/keys' },
  } as const;
  return { id, apiKey, ...details[id] } as AiProviderConfig;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fundCredits = (h: Harness, workspaceId: string) =>
  h.svc.db.run('INSERT INTO credit_wallets (workspace_id, balance_paise, updated_at) VALUES (?,?,?)', workspaceId, 1_000_000, new Date().toISOString());

/** What the fake providers say right now, and what the app asked of them. */
const world = {
  nvidia: [] as string[],
  openrouterStatus: 200,
  googleDown: false,
  googleStatus: 0,
  googlePages: [] as string[][],
  modelListRequests: [] as string[],
  googleUrls: [] as string[],
  chatRequests: 0,
};
const reset = (h?: Harness) => {
  h?.svc.llm.resetModelLists(); // the lists are remembered for a few seconds, so each test starts from nothing
  world.nvidia = Array.from({ length: 45 }, (_, i) => `acme/model-${String(i + 1).padStart(2, '0')}`).concat(['acme/text-embedding-9', 'broken-model-404']);
  world.openrouterStatus = 200;
  world.googleDown = false;
  world.googleStatus = 0;
  world.googlePages = [['gemini-page1-a', 'gemini-page1-b'], ['gemini-page2-a']];
  world.modelListRequests = [];
  world.googleUrls = [];
  world.chatRequests = 0;
};

const fetcher: typeof fetch = async (input, init) => {
  const u = new URL(String(input));
  if (u.pathname.endsWith('/models')) {
    world.modelListRequests.push(u.pathname.includes('/v1beta/') ? 'googleapis' : u.host);
    if (u.host.includes('nvidia')) return json({ data: world.nvidia.map((id) => ({ id })) });
    if (u.host.includes('openrouter')) return world.openrouterStatus === 200 ? json({ data: [{ id: 'openai/gpt-chat-1' }, { id: 'openai/gpt-chat-2' }] }) : new Response('upstream error', { status: world.openrouterStatus });
    if (u.pathname.includes('/v1beta/')) {
      world.googleUrls.push(u.toString());
      if (world.googleStatus) return json({ error: { code: world.googleStatus, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, world.googleStatus);
      if (world.googleDown) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
      const page = Number(u.searchParams.get('pageToken')?.replace('page-', '') ?? 0);
      const names = world.googlePages[page] ?? [];
      return json({
        models: [...names.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })), ...(page === 0 ? [{ name: 'models/embedding-only-1', supportedGenerationMethods: ['embedContent'] }] : [])],
        ...(page + 1 < world.googlePages.length ? { nextPageToken: `page-${page + 1}` } : {}),
      });
    }
  }
  if (u.pathname.endsWith('/chat/completions')) {
    world.chatRequests++;
    const body = JSON.parse(String(init?.body));
    if (body.model === 'broken-model-404') return json({ error: { message: 'Model not found' } }, 404);
    return json({ model: body.model, choices: [{ message: { content: 'Hello from the model.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 4 } });
  }
  throw new Error(`Unexpected request: ${u}`);
};

const overrides = { aiProviders: { order: ['nvidia', 'openrouter', 'google'] as const, providers: [provider('nvidia', 'nvidia-secret-for-test'), provider('openrouter', 'openrouter-secret-for-test'), provider('google', 'google-secret-for-test')] } };
const entry = (body: any, id: string) => body.providers.find((p: any) => p.id === id);

describe('the model lists in the pickers', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let wid: string;

  before(async () => {
    reset(h);
    h = await createHarness({ realProviders: true, fetcher, overrides: overrides as any });
    ({ client: c, w, wid } = await h.workspace());
    fundCredits(h, wid);
    h.svc.llm.modelListTiming.forcedGapMs = 0; // tests refresh back to back; the real limit has its own test below
  });
  after(async () => h.close());

  it('shows every chat model a provider offers, not just the first few, and sends no test messages', async () => {
    reset(h);
    const r = await c.get(w('/ai/models?refresh=1'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const nvidia = entry(r.body, 'nvidia');
    assert.equal(nvidia.source, 'live');
    assert.ok(nvidia.models.includes('acme/model-01') && nvidia.models.includes('acme/model-45'), 'the last model of the list is there too');
    assert.ok(nvidia.models.length >= 45, `got ${nvidia.models.length}`);
    assert.ok(!nvidia.models.includes('acme/text-embedding-9'), 'embedding models are not chat models');
    assert.equal(world.chatRequests, 0, 'nothing was sent to any model just to build the list');
    assert.ok(nvidia.defaultModel, 'there is a default to show');
  });

  it('reads all pages of Google’s list and leaves out models that cannot chat', async () => {
    reset(h);
    const r = await c.get(w('/ai/models?refresh=1'));
    const google = entry(r.body, 'google');
    assert.equal(google.source, 'live');
    for (const m of ['gemini-page1-a', 'gemini-page1-b', 'gemini-page2-a']) assert.ok(google.models.includes(m), m);
    assert.ok(!google.models.includes('embedding-only-1'));
    assert.ok(world.googleUrls.length >= 2, 'it followed the next-page link');
    assert.match(world.googleUrls[0]!, /pageSize=1000/);
  });

  it('one provider that cannot be reached does not hide the others, and the reason is shown', async () => {
    reset(h);
    world.openrouterStatus = 500;
    world.googleDown = true;
    const r = await c.get(w('/ai/models?refresh=1'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(entry(r.body, 'nvidia').source, 'live');
    const openrouter = entry(r.body, 'openrouter');
    assert.equal(openrouter.source, 'builtin');
    assert.match(openrouter.listError, /HTTP 500/);
    assert.ok(openrouter.models.length > 0, 'it still has the built-in list to pick from');
    const google = entry(r.body, 'google');
    assert.equal(google.source, 'builtin');
    assert.match(google.listError, /could not look up the address/);
    assert.ok(google.models.length > 0);
  });

  it('a rejected key says so in plain words', async () => {
    reset(h);
    world.openrouterStatus = 401;
    const r = await c.get(w('/ai/models?refresh=1'));
    assert.match(entry(r.body, 'openrouter').listError, /did not accept the API key/);
  });

  it('Google answers a wrong key with HTTP 400, and that too is said as a rejected key (not a bare number)', async () => {
    reset(h);
    world.googleStatus = 400;
    const r = await c.get(w('/ai/models?refresh=1'));
    const google = entry(r.body, 'google');
    assert.equal(google.source, 'builtin');
    assert.match(google.listError, /did not accept the API key/);
    assert.ok(google.models.length > 0, 'the built-in models are still offered');
    world.googleStatus = 500;
    const r2 = await c.get(w('/ai/models?refresh=1'));
    assert.match(entry(r2.body, 'google').listError, /HTTP 500/, 'other errors still show their number');
  });

  it('is read again when the site is opened: a new model shows up, and repeat asks are not sent on to the provider', async () => {
    reset(h);
    await c.get(w('/ai/models?refresh=1'));
    world.nvidia.push('acme/brand-new-model');
    world.modelListRequests = [];

    const cached = await c.get(w('/ai/models'));
    assert.ok(!entry(cached.body, 'nvidia').models.includes('acme/brand-new-model'), 'an ordinary ask within a few seconds is served from the short memory');
    assert.equal(world.modelListRequests.length, 0);

    const fresh = await c.get(w('/ai/models?refresh=1'));
    assert.ok(entry(fresh.body, 'nvidia').models.includes('acme/brand-new-model'), 'opening the site asks the provider again');
    const asked = world.modelListRequests.length;
    assert.ok(asked >= 1);

    h.svc.llm.modelListTiming.forcedGapMs = 60_000; // the real limit: one forced refresh per workspace every few seconds
    try {
      await c.get(w('/ai/models?refresh=1')); // a second forced refresh straight away is not passed on
      await c.get(w('/ai/models?refresh=1'));
      assert.equal(world.modelListRequests.length, asked);
    } finally {
      h.svc.llm.modelListTiming.forcedGapMs = 0;
    }
  });

  it('several pickers opening at once make one request per provider', async () => {
    reset(h);
    world.modelListRequests = [];
    h.svc.llm.modelListTiming.forcedGapMs = 60_000; // as in real use: only the first forced refresh is passed on
    try {
      await Promise.all([c.get(w('/ai/models?refresh=1')), c.get(w('/ai/models?refresh=1')), c.get(w('/ai/models')), c.get(w('/ai/models'))]);
      assert.equal(world.modelListRequests.filter((x) => x.includes('nvidia')).length, 1);
    } finally {
      h.svc.llm.modelListTiming.forcedGapMs = 0;
    }
  });

  it('a model that answered is marked as working and listed first; one that just failed is named, not offered', async () => {
    reset(h);
    const ok = await h.svc.llm.generate({ workspaceId: wid, purpose: 'catalog-test', preferredProvider: 'nvidia', preferredModel: 'acme/model-30' }, { system: 'Hi', messages: [{ role: 'user', text: 'hi' }], tier: 'balanced' });
    assert.equal(ok.model, 'acme/model-30');
    await h.svc.llm.generate({ workspaceId: wid, purpose: 'catalog-test', preferredProvider: 'nvidia', preferredModel: 'broken-model-404' }, { system: 'Hi', messages: [{ role: 'user', text: 'hi' }], tier: 'balanced' });
    const r = await c.get(w('/ai/models?refresh=1'));
    const nvidia = entry(r.body, 'nvidia');
    assert.ok(nvidia.workingModels.includes('acme/model-30'));
    assert.equal(nvidia.models[0], nvidia.workingModels[0], 'models known to work come first');
    assert.ok(nvidia.unavailable.includes('broken-model-404'));
    assert.ok(!nvidia.models.includes('broken-model-404'));
    assert.equal(nvidia.unavailableCount, nvidia.unavailable.length);
  });
});

describe('providers that cannot be used yet', () => {
  it('without credit the paid providers list nothing and cost nothing; Google (free tier) still lists its models', async () => {
    reset();
    const h = await createHarness({ realProviders: true, fetcher, overrides: overrides as any });
    try {
      const { client, w } = await h.workspace();
      const r = await client.get(w('/ai/models?refresh=1'));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const nvidia = entry(r.body, 'nvidia');
      assert.equal(nvidia.locked, true);
      assert.deepEqual(nvidia.models, []);
      assert.ok(entry(r.body, 'google').models.length > 0);
      assert.ok(!world.modelListRequests.some((x) => x.includes('nvidia') || x.includes('openrouter')), 'locked providers are not even asked');
    } finally {
      await h.close();
    }
  });

  it('a provider without a key is shown as not set up', async () => {
    reset();
    const h = await createHarness({ realProviders: true, fetcher, overrides: { aiProviders: { order: ['nvidia', 'openrouter'], providers: [provider('nvidia', 'nvidia-secret-for-test'), { ...provider('openrouter', ''), apiKey: undefined }] } } as any });
    try {
      const { client, w, wid } = await h.workspace();
      fundCredits(h, wid);
      const r = await client.get(w('/ai/models?refresh=1'));
      const openrouter = entry(r.body, 'openrouter');
      assert.equal(openrouter.configured, false);
      assert.deepEqual(openrouter.models, []);
    } finally {
      await h.close();
    }
  });

  it('every signed-in member can read the list, and nobody can read it without signing in', async () => {
    reset();
    const h = await createHarness({ realProviders: true, fetcher, overrides: overrides as any });
    try {
      const { client, w, wid } = await h.workspace();
      fundCredits(h, wid);
      assert.equal((await client.get(w('/ai/models'))).status, 200);
      const anon = await h.client();
      assert.ok([401, 403].includes((await anon.get(w('/ai/models'))).status));
    } finally {
      await h.close();
    }
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
