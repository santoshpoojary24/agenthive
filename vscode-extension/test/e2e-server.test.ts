// The real AgentHive server (in this process, with a pretend Gemini) driven by the extension's own code:
// sign in with a code, chat with the AI Engineer, answer its questions, apply the files to a real folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../../test/helpers/harness.ts';
import { AgentHiveApi, ApiError } from '../src/core/api.ts';
import { applyItems, planApply } from '../src/core/apply.ts';
import { ChatController } from '../src/core/chat.ts';
import { runDeviceFlow } from '../src/core/device.ts';
import type { ChatView } from '../src/core/reducer.ts';

let h: Harness;
let owner: Awaited<ReturnType<Harness['workspace']>>;
let token = '';
let api: AgentHiveApi;

const analystScript: any[] = [];
const PLAN = {
  thinking: 'A tiny module and a test.',
  summary: 'A greeting helper with a test',
  stack: 'TypeScript',
  steps: ['Write it', 'Test it'],
  files: [
    { path: 'src/greet.ts', purpose: 'The helper', kind: 'source' },
    { path: 'test/greet.test.ts', purpose: 'Its test', kind: 'test' },
    { path: '../outside.ts', purpose: 'Tries to escape', kind: 'source' },
  ],
  howToRun: 'node --test',
  risks: [],
};

before(async () => {
  h = await createHarness();
  owner = await h.workspace({ name: 'Extension Co', email: 'ext-owner@example.com' });
  h.world.geminiKeys.add('test-key-not-used');
  h.llm.reset();
  h.llm.fallback = async (req) => {
    const user = req.messages[0]?.text ?? '';
    await new Promise((r) => setTimeout(r, 120)); // a real model takes seconds; this is long enough for the "now doing" line to be seen
    if (/Your role: MANAGER/.test(req.system)) return JSON.stringify({ thinking: 'Build request received.', message: 'Routing to the engineering team.', startBuild: true });
    if (/Your role: ANALYST/.test(req.system)) return JSON.stringify(analystScript.shift() ?? { thinking: 'Clear enough.', understanding: 'A greeting helper.', ready: true, assumptions: ['TypeScript'] });
    if (/Your role: ARCHITECT/.test(req.system)) return JSON.stringify(PLAN);
    if (/Your role: REVIEWER/.test(req.system)) return JSON.stringify({ thinking: 'Reads fine.', verdict: 'pass', summary: 'No blocking problems.', issues: [] });
    const p = /Write this file now:\npath: (\S+)/.exec(user)?.[1] ?? '?';
    return JSON.stringify({ thinking: `Writing ${p}.`, content: `// ${p}\nexport const greet = (n: string) => 'Hello ' + n;\n`, notes: '' });
  };
});
after(async () => h.close());

const until = async (fn: () => boolean, what: string, ms = 25_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('the extension against the real server', () => {
  it('signs in with a pairing code the person approves in the browser', async () => {
    let code = '';
    const r = await runDeviceFlow(h.baseUrl, 'VS Code (test)', {
      onCode: async (c) => {
        code = c.userCode;
        assert.match(c.verificationUrl, /\/connect\/vscode\?code=/);
        const ok = await owner.client.post('/api/device/approve', { userCode: c.userCode, workspaceId: owner.wid });
        assert.equal(ok.status, 200);
      },
      sleep: async () => {},
    });
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    token = r.token;
    api = new AgentHiveApi(h.baseUrl, token);
    const me = await api.whoami();
    assert.equal(me.via, 'token');
    assert.equal(me.workspace?.id, owner.wid);
    assert.equal(r.workspace.id, owner.wid);
  });

  it('shows the team’s workflows, runs and employees, read only', async () => {
    assert.ok(Array.isArray(await api.automations(owner.wid)));
    assert.ok(Array.isArray(await api.runs(owner.wid, 5)));
    assert.ok(Array.isArray(await api.agents(owner.wid)));
  });

  it('chats with the AI Engineer: questions, answers, live events, files, then applies them safely', async () => {
    analystScript.push({ thinking: 'I need the language.', understanding: 'Some greeting tool.', ready: false, questions: [{ question: 'Which language?', why: 'It changes the files.', options: ['TypeScript', 'Python'] }] });
    const views: ChatView[] = [];
    let signedOut = 0;
    const chat = new ChatController(api, owner.wid, { onView: (v) => views.push(v), onSignedOut: () => signedOut++, waitSec: 5 });

    await chat.start('Build a greeting helper for my app', { note: 'Opened from VS Code', tree: ['package.json', '.env', 'src/index.ts'] });
    await until(() => chat.view.status === 'awaiting_answer', 'the team to ask a question');
    assert.equal(chat.view.questions[0]!.question, 'Which language?');
    assert.deepEqual(chat.view.questions[0]!.options, ['TypeScript', 'Python']);
    assert.ok(chat.view.items.some((i) => i.kind === 'thinking' && i.agent === 'Analyst'), 'the analyst’s reasoning notes are shown');
    await assert.rejects(chat.send('something else'), /Answer them|still working/, 'a follow-up while it waits is refused');

    await chat.answer([{ id: chat.view.questions[0]!.id, answer: 'TypeScript' }]);
    await until(() => chat.view.status === 'done', 'the build to finish');
    const kinds = chat.view.items.map((i) => i.kind);
    for (const k of ['user', 'question', 'plan', 'file', 'review', 'done']) assert.ok(kinds.includes(k as any), `a ${k} item appeared`);
    const agents = new Set(chat.view.items.filter((i) => i.kind === 'thinking').map((i) => i.agent));
    for (const a of ['Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer']) assert.ok(agents.has(a), `${a} showed its thinking`);
    assert.ok(views.some((v) => v.activity?.text), 'a "now doing…" line was shown while it worked');
    assert.equal(signedOut, 0);

    // the files, applied to a real folder through the same safety checks the extension uses
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahx-e2e-'));
    const files = await chat.files();
    assert.deepEqual(files.map((f) => f.path).sort(), ['src/greet.ts', 'test/greet.test.ts'], 'the escaping path never even reaches the editor');
    const plan = planApply(root, files);
    assert.deepEqual(plan.map((p) => p.action), ['create', 'create']);
    const res = applyItems(root, plan);
    assert.equal(res.failed.length, 0);
    assert.match(fs.readFileSync(path.join(root, 'src/greet.ts'), 'utf8'), /export const greet/);
    assert.equal(fs.existsSync(path.join(path.dirname(root), 'outside.ts')), false);

    // a follow-up in the same chat becomes a new turn
    await chat.send('Also add a goodbye helper');
    await until(() => chat.view.status === 'running' || chat.view.items.some((i) => i.turn === 2), 'the follow-up to start');
    await until(() => chat.view.status === 'done' && chat.view.items.some((i) => i.turn === 2 && i.kind === 'done'), 'the follow-up to finish');

    // an earlier chat can be reopened and replayed in full
    const again = new ChatController(api, owner.wid, { onView: () => {}, onSignedOut: () => {}, waitSec: 0 });
    await again.open(chat.view.sessionId!);
    await until(() => again.view.items.some((i) => i.turn === 2 && i.kind === 'done'), 'the old chat to replay');
    assert.equal(again.view.items.length, chat.view.items.length);
    assert.equal((await api.listSessions(owner.wid)).length >= 1, true);
    chat.dispose();
    again.dispose();
  });

  it('is signed out the moment the person disconnects it on the website', async () => {
    const list = (await owner.client.get(owner.w('/dev-tokens'))).body.tokens as any[];
    const mine = list.find((t) => t.name === 'VS Code (test)')!;
    assert.equal((await owner.client.del(owner.w(`/dev-tokens/${mine.id}`))).status, 200);
    await assert.rejects(api.whoami(), (e: any) => e instanceof ApiError && e.signedOut);
    let out = 0;
    const chat = new ChatController(api, owner.wid, { onView: () => {}, onSignedOut: () => out++, waitSec: 0 });
    await assert.rejects(chat.start('anything'), (e: any) => e instanceof ApiError && e.status === 401);
    assert.equal(out, 1);
  });

  it('says clearly when the server cannot be reached', async () => {
    const dead = new AgentHiveApi('http://127.0.0.1:9', token);
    await assert.rejects(dead.whoami(), /Can’t reach/);
  });
});
