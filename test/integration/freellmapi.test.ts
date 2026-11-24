import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';

let router: Server;
let harness: Harness;
let workspace: Awaited<ReturnType<Harness['workspace']>>;
let agentId: string;
let requests: { authorization: string | undefined; body: Record<string, any> }[] = [];
let modelCatalogRequests: { authorization: string | undefined; url: string | undefined }[] = [];

describe('server-wide FreeLLMAPI provider', () => {
  before(async () => {
    requests = [];
    modelCatalogRequests = [];
    router = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
        modelCatalogRequests.push({ authorization: req.headers.authorization, url: req.url });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [{
            id: 'groq/test-model',
            name: 'Test Model',
            owned_by: 'groq',
            platforms: ['groq'],
            available: true,
            execution_status: 'ready',
            context_window: 65536,
            supports_tools: true,
            supports_vision: false,
            supported_parameters: ['temperature', 'tools'],
          }],
        }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push({
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      const system = requests[requests.length - 1]!.body.messages[0]?.content ?? '';
      let content = 'FreeLLM reply';
      if (/Your role: ANALYST/.test(system)) {
        content = JSON.stringify({ thinking: 'The request is clear.', understanding: 'Build a small helper.', ready: true, assumptions: [] });
      } else if (/Your role: ARCHITECT/.test(system)) {
        content = JSON.stringify({
          thinking: 'A single file is enough.',
          summary: 'A small helper',
          stack: 'TypeScript',
          steps: ['Write the helper'],
          files: [{ path: 'src/helper.ts', purpose: 'The helper', kind: 'source' }],
          howToRun: '',
          risks: [],
        });
      } else if (/Your role: REVIEWER/.test(system)) {
        content = JSON.stringify({ thinking: 'The helper looks correct.', verdict: 'pass', summary: 'No problems.', issues: [] });
      } else if (/Your role: (DEVELOPER|TESTER)/.test(system)) {
        content = JSON.stringify({ thinking: 'Writing the helper.', content: 'export const answer = 42;', notes: '' });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'test/free-model',
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      }));
    });
    await new Promise<void>((resolve) => router.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(router.address() as AddressInfo).port}/v1`;
    harness = await createHarness({
      overrides: {
        freellmapi: {
          baseUrl,
          apiKey: 'test-unified-router-key',
          models: { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' },
        },
      },
    });
    workspace = await harness.workspace();
    agentId = (await workspace.client.post(workspace.w('/agents'), { name: 'Riya', title: 'Assistant' })).body.agent.id;
  });

  after(async () => {
    await harness?.close();
    if (router?.listening) await new Promise<void>((resolve, reject) => router.close((error) => error ? reject(error) : resolve()));
  });

  it('uses the server router for AgentHive chat and never exposes its API key to the client', async () => {
    assert.equal(harness.svc.llm.keySource(workspace.wid), 'freellm');
    const result = await workspace.client.post(workspace.w(`/agents/${agentId}/chat`), { text: 'Say hello.' });

    assert.equal(result.status, 200);
    assert.equal(result.body.reply, 'FreeLLM reply');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.authorization, 'Bearer test-unified-router-key');
    assert.equal(requests[0]?.body.model, 'auto:balanced');
    assert.equal(JSON.stringify(result.body).includes('test-unified-router-key'), false);
  });

  it('lets a workspace Gemini key override text routing while Gemini continues to power embeddings', async () => {
    const saved = await workspace.client.put(workspace.w('/ai-key'), { key: 'workspace-gemini-key-for-test' });
    assert.equal(saved.status, 200);
    assert.equal(harness.svc.llm.keySource(workspace.wid), 'workspace');
    harness.llm.script('Workspace Gemini reply');

    const result = await workspace.client.post(workspace.w(`/agents/${agentId}/chat`), { text: 'Use my workspace key.' });
    assert.equal(result.status, 200);
    assert.equal(result.body.reply, 'Workspace Gemini reply');
    assert.equal(requests.length, 1);
    assert.equal(harness.svc.llm.supportsEmbeddings(workspace.wid), true);
  });

  it('shows connected model details and can test the server router when a workspace key overrides it', async () => {
    modelCatalogRequests = [];
    const catalog = await workspace.client.get(workspace.w('/ai/freellmapi'));
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.configured, true);
    assert.deepEqual(catalog.body.routes, { smart: 'auto:smart', balanced: 'auto:balanced', economy: 'auto:fast' });
    assert.deepEqual(catalog.body.models, [{
      id: 'groq/test-model',
      name: 'Test Model',
      provider: 'groq',
      platforms: ['groq'],
      contextWindow: 65536,
      available: true,
      executionStatus: 'ready',
      supportsTools: true,
      supportsVision: false,
      supportedParameters: ['temperature', 'tools'],
    }]);
    assert.deepEqual(modelCatalogRequests, [{
      authorization: 'Bearer test-unified-router-key',
      url: '/v1/models?available=true',
    }]);
    assert.equal(JSON.stringify(catalog.body).includes('test-unified-router-key'), false);

    requests = [];
    const tested = await workspace.client.post(workspace.w('/ai/freellmapi/test'), {});
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.equal(tested.body.result.ok, true);
    assert.deepEqual(tested.body.result.models.map((model: any) => model.model), ['auto:smart', 'auto:balanced', 'auto:fast']);
    assert.ok(requests.every((request) => request.authorization === 'Bearer test-unified-router-key'));
  });

  it('routes every AI Engineer role through the server FreeLLMAPI provider', async () => {
    requests = [];
    const engineerWorkspace = await harness.workspace();
    assert.equal(harness.svc.llm.keySource(engineerWorkspace.wid), 'freellm');
    const created = await engineerWorkspace.client.post(engineerWorkspace.w('/engineer/sessions'), { prompt: 'Build a small helper' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.session.id as string;
    const done = await harness.waitFor(async () => {
      const result = await engineerWorkspace.client.get(engineerWorkspace.w(`/engineer/sessions/${id}`));
      return result.body.session.status === 'done' ? result.body : null;
    }, 'AI Engineer build to finish');

    assert.equal(done.session.stage, 'done');
    assert.equal(requests.length, 4, 'analyst, architect, developer, and reviewer all call FreeLLMAPI');
    assert.ok(requests.every((request) => request.authorization === 'Bearer test-unified-router-key'));
    assert.deepEqual(requests.map((request) => ({
      role: request.body.messages[0]?.content.match(/Your role: (ANALYST|ARCHITECT|DEVELOPER|REVIEWER)/)?.[1],
      model: request.body.model,
    })), [
      { role: 'ANALYST', model: 'auto:balanced' },
      { role: 'ARCHITECT', model: 'auto:smart' },
      { role: 'DEVELOPER', model: 'auto:smart' },
      { role: 'REVIEWER', model: 'auto:smart' },
    ]);
    const result = await engineerWorkspace.client.get(engineerWorkspace.w(`/engineer/sessions/${id}/files`));
    assert.equal(result.body.files[0]?.content, 'export const answer = 42;\n');
  });
});
