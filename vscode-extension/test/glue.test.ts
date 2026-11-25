// The extension's VS Code-facing code (sign-in, side-bar lists, the chat tab) running against a stand-in for VS Code
// and the REAL AgentHive server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import { createHarness, type Harness } from '../../test/helpers/harness.ts';
import { Auth } from '../src/vscode/auth.ts';
import { ChatPanel } from '../src/vscode/chatPanel.ts';
import { activate } from '../src/vscode/extension.ts';
import { ChatsTree, RunsTree, TeamTree, WorkflowsTree } from '../src/vscode/trees.ts';
import { fake } from './fake-vscode.ts';

let h: Harness;
let owner: Awaited<ReturnType<Harness['workspace']>>;

const secrets = () => {
  const m = new Map<string, string>();
  return { map: m, get: async (k: string) => m.get(k), store: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
};
const makeCtx = (s = secrets()) => ({ subscriptions: [] as { dispose(): void }[], secrets: s, secretMap: s.map, globalState: { _m: new Map<string, unknown>(), get(k: string) { return this._m.get(k); }, async update(k: string, v: unknown) { this._m.set(k, v); } }, extensionUri: vscode.Uri.file('/ext') }) as any;

/** Plays the person approving the sign-in in their browser: whenever the extension opens the verification page, approve its code. */
const approveInBrowser = () => {
  const orig = vscode.env.openExternal;
  (vscode.env as any).openExternal = async (u: vscode.Uri) => {
    fake.opened.push(u.toString());
    const code = new URL(`http://x${u.path}${(u as any).query ?? ''}`).searchParams.get('code');
    if (code) await owner.client.post('/api/device/approve', { userCode: code, workspaceId: owner.wid });
    return true;
  };
  return () => ((vscode.env as any).openExternal = orig);
};
const until = async (fn: () => boolean, what: string, ms = 25_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

before(async () => {
  h = await createHarness();
  owner = await h.workspace({ name: 'Glue Co', email: 'glue-owner@example.com' });
  h.world.geminiKeys.add('test-key-not-used');
  h.llm.reset();
  h.llm.fallback = async (req) => {
    await new Promise((r) => setTimeout(r, 60));
    const user = req.messages[0]?.text ?? '';
    if (/Your role: MANAGER/.test(req.system)) return JSON.stringify({ thinking: 'Build request.', message: 'Starting build.', startBuild: true });
    if (/Your role: ANALYST/.test(req.system)) return JSON.stringify({ thinking: 'Clear.', understanding: 'A helper.', ready: true });
    if (/Your role: ARCHITECT/.test(req.system)) return JSON.stringify({ thinking: 'Small.', summary: 'A helper', stack: 'TypeScript', steps: ['Write it'], files: [{ path: 'src/helper.ts', purpose: 'The helper', kind: 'source' }, { path: 'docs/notes.md', purpose: 'Notes', kind: 'doc' }], howToRun: 'npm test\nnpm start', risks: [] });
    if (/Your role: REVIEWER/.test(req.system)) return JSON.stringify({ thinking: 'Fine.', verdict: 'pass', summary: 'Good.', issues: [] });
    const p = /Write this file now:\npath: (\S+)/.exec(user)?.[1] ?? '?';
    return JSON.stringify({ thinking: `Writing ${p}`, content: `// ${p}\nexport const x = 1;\n`, notes: '' });
  };
});
after(async () => h.close());
beforeEach(() => fake.reset());

describe('signing in from VS Code', () => {
  it('opens the browser, stores the token in SecretStorage only, and shows who is connected', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      const auth = new Auth(ctx);
      assert.equal(await auth.signIn(), true);
      assert.equal(auth.login?.workspaceId, owner.wid);
      assert.equal(auth.login?.workspaceName, 'Glue Co');
      assert.equal(fake.contexts.get('agenthive.signedIn'), true);
      assert.ok(fake.opened.some((u) => u.includes('/connect/vscode?code=')), 'the browser page was opened');
      assert.match(fake.messages.at(-1)!.text, /Signed in to AgentHive as/);
      const stored = ctx.secretMap.get('agenthive.login');
      assert.match(stored, /ahp_/, 'the token is in SecretStorage');
      assert.equal(JSON.stringify([...fake.settings.entries()]).includes('ahp_'), false, 'and never in the settings');

      // a new session of the editor restores it and checks it with the server
      const again = new Auth(makeCtx({ ...ctx.secrets, get: async () => stored } as any));
      await again.restore();
      assert.equal(again.login?.workspaceName, 'Glue Co');
      await auth.signOut();
      assert.equal(auth.login, null);
      assert.equal(ctx.secretMap.has('agenthive.login'), false);
      assert.equal(fake.contexts.get('agenthive.signedIn'), false);
    } finally {
      restore();
    }
  });

  it('offers account controls and lets you change file sharing without opening settings', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      const auth = new Auth(ctx);
      await auth.signIn();
      await activate(ctx);

      await fake.registered.get('agenthive.manageAccount')!();
      const menu = fake.quickPickCalls.at(-1)!;
      assert.match(menu.options.title, /glue-owner@example\.com|Glue Co/);
      assert.ok(menu.items.some((item) => item.cmd === 'agenthive.switchWorkspace'));
      assert.ok(menu.items.some((item) => item.cmd === 'agenthive.configureContext'));

      fake.quickPickHandler = (items) => items.filter((item) => item.label === 'Share file names');
      await fake.registered.get('agenthive.configureContext')!();
      assert.equal(fake.settings.get('context.shareFileNames'), true);
      assert.equal(fake.settings.get('context.shareActiveFile'), false);
      assert.equal(fake.quickPickCalls.at(-1)!.options.canPickMany, true);
    } finally {
      restore();
    }
  });

  it('keeps the existing account connected if switching servers is cancelled', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      const auth = new Auth(ctx);
      await auth.signIn();
      const saved = ctx.secretMap.get('agenthive.login');
      await activate(ctx);

      fake.input = undefined;
      await fake.registered.get('agenthive.switchServer')!();
      assert.match(ctx.secretMap.get('agenthive.login')!, /ahp_/);
      assert.equal(JSON.parse(saved!).workspaceId, auth.login?.workspaceId);
      assert.equal(fake.contexts.get('agenthive.signedIn'), true);
      assert.equal(fake.settings.get('serverUrl'), h.baseUrl);
    } finally {
      restore();
    }
  });

  it('asks for the server address when none is set, and refuses an unsafe one', async () => {
    const ctx = makeCtx();
    const auth = new Auth(ctx);
    fake.input = 'http://example.com';
    assert.equal(await auth.askServer(), null, 'plain http to a real host is refused');
    fake.input = undefined;
    assert.equal(await auth.signIn(), false);
  });

  it('keeps the saved sign-in when the server is merely unreachable, and drops it when the server says it is revoked', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      const auth = new Auth(ctx);
      await auth.signIn();
      const saved = JSON.parse(ctx.secretMap.get('agenthive.login'));
      // unreachable server: not signed in for now, token kept for next time
      const offline = makeCtx();
      offline.secretMap.set('agenthive.login', JSON.stringify({ ...saved, server: 'http://127.0.0.1:9' }));
      const a2 = new Auth(offline);
      await a2.restore();
      assert.equal(a2.login, null);
      assert.ok(offline.secretMap.has('agenthive.login'));
      // revoked on the website: dropped
      const list = (await owner.client.get(owner.w('/dev-tokens'))).body.tokens as any[];
      for (const t of list) await owner.client.del(owner.w(`/dev-tokens/${t.id}`));
      await auth.restore();
      assert.equal(auth.login, null);
      assert.equal(ctx.secretMap.has('agenthive.login'), false);
    } finally {
      restore();
    }
  });
});

describe('the side-bar lists', () => {
  it('show workflows, runs, the AI team and chats; and a clear row when something fails', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const auth = new Auth(makeCtx());
      await auth.signIn();
      await owner.client.post(owner.w('/automations'), { name: 'Daily post', graph: { nodes: [{ id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: { sample: '' } }], edges: [] } });
      let out = 0;
      const flows = new WorkflowsTree(auth, () => out++);
      const rows = await flows.getChildren();
      const row = rows.find((r) => r.label === 'Daily post')!;
      assert.ok(row, 'the workflow is listed');
      assert.equal(flows.getTreeItem(row).contextValue, 'automation');
      const steps = await flows.getChildren(row);
      assert.match(steps[0]!.label, /1\. Start/);
      assert.ok((await new RunsTree(auth, () => out++).getChildren()).length >= 1);
      assert.ok(Array.isArray(await new TeamTree(auth, () => out++).getChildren()));
      assert.ok((await new ChatsTree(auth, () => out++).getChildren()).length >= 1);

      // the server vanishes: a readable row, not an empty box
      const broken = new Auth(makeCtx());
      (broken as any).current = { ...auth.login, server: 'http://127.0.0.1:9' };
      const err = await new WorkflowsTree(broken, () => out++).getChildren();
      assert.match(err[0]!.label, /Can’t reach/);
      // signed out by the server: reported once, list empty
      for (const t of (await owner.client.get(owner.w('/dev-tokens'))).body.tokens as any[]) await owner.client.del(owner.w(`/dev-tokens/${t.id}`));
      assert.deepEqual(await new RunsTree(auth, () => out++).getChildren(), []);
      assert.equal(out, 1);
    } finally {
      restore();
    }
  });
});

describe('the chat tab', () => {
  it('chats through the page, shares only what was allowed, reviews and applies files safely, and ignores bad messages', async () => {
    const restore = approveInBrowser();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahx-glue-'));
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      const auth = new Auth(ctx);
      await auth.signIn();
      fake.folders = [{ uri: vscode.Uri.file(root), name: 'proj' }];
      fake.foundFiles = ['package.json', 'src/index.ts', '.env', 'logo.png'];
      fs.writeFileSync(path.join(root, '.gitignore'), 'logo.png\n');
      fake.messages = [];

      let chatsChanged = 0;
      ChatPanel.show(ctx, auth, { onChatsChanged: () => chatsChanged++ });
      const panel = fake.panel!;
      assert.match(panel.webview.html, /Content-Security-Policy/);
      assert.match(panel.webview.html, /script-src 'nonce-[0-9a-f]{32}'/);
      assert.doesNotMatch(panel.webview.html, /unsafe-inline|unsafe-eval|https?:\/\//);
      assert.equal(panel.webview.options.enableScripts, true);
      const send = (m: unknown) => (panel.webview.handler as any)(m);
      const views = () => panel.webview.posted.filter((m) => m.type === 'view');
      const lastView = () => views().at(-1).view;

      await send({ type: 'ready' });
      // junk is ignored without effect
      for (const junk of [null, 'x', { type: 'apply', paths: [1] }, { type: 'terminal', command: 'a\nb' }, { type: 'send', text: '' }, { type: 'nope' }]) await send(junk);
      assert.equal(fake.terminals.length, 0);

      // first message: the privacy question appears once; the person shares file names only
      fake.answers = ['Share file names'];
      await send({ type: 'send', text: 'Build a helper for my project' });
      assert.match(fake.messages[0]!.text, /What may the AI Engineer see/);
      assert.deepEqual(fake.messages[0]!.buttons, ['Share nothing else', 'Share file names', 'Share file names and the open file']);
      await until(() => lastView().status === 'done', 'the build to finish');
      assert.equal(fake.settings.get('context.shareFileNames'), true);
      assert.equal(fake.settings.get('context.shareActiveFile'), false);
      const sid = lastView().sessionId as string;
      const stored = JSON.parse(h.svc.db.get<{ context_json: string }>('SELECT context_json FROM engineer_sessions WHERE id = ?', sid)!.context_json);
      assert.deepEqual(stored.tree, ['package.json', 'src/index.ts'], 'no .env, no ignored file');
      assert.equal(stored.files.length, 0, 'no file text was shared');
      assert.ok(lastView().items.some((i: any) => i.kind === 'thinking'));
      assert.ok(chatsChanged > 0);

      // review opens a real difference view
      await send({ type: 'review', path: 'src/helper.ts' });
      await until(() => fake.commands.some((c) => c.id === 'vscode.diff'), 'the diff view');
      const diff = fake.commands.find((c) => c.id === 'vscode.diff')!;
      assert.ok(diff, 'the diff view opened');
      assert.match(String(diff.args[2]), /src\/helper\.ts/);

      // apply: refused until confirmed; then written; an unsaved editor is protected
      fake.messages = [];
      fake.answers = [undefined];
      await send({ type: 'apply', paths: 'all' });
      await until(() => fake.messages.length >= 1, 'the confirmation dialog');
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(fs.existsSync(path.join(root, 'src/helper.ts')), false, 'cancelling the dialog writes nothing');
      assert.match(fake.messages[0]!.detail!, /src\/helper\.ts/);
      assert.match(fake.messages[0]!.detail!, /Nothing will be run/);

      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs/notes.md'), 'my own notes\n');
      fake.dirty = [path.join(await fs.promises.realpath(root), 'docs/notes.md')];
      fake.answers = ['Write files', 'Skip those files'];
      fake.messages = [];
      await send({ type: 'apply', paths: 'all' });
      await until(() => fake.messages.some((m) => /Nothing was run/.test(m.text)), 'the write to finish');
      assert.equal(fs.readFileSync(path.join(root, 'docs/notes.md'), 'utf8'), 'my own notes\n', 'unsaved work is not replaced');
      assert.match(fs.readFileSync(path.join(root, 'src/helper.ts'), 'utf8'), /export const x = 1/);
      assert.match(fake.messages.at(-1)!.text, /Nothing was run/);
      assert.ok(fake.opened.some((o) => o.endsWith(path.join('src', 'helper.ts'))), 'the first written file was opened');

      // apply into a chosen project subfolder preserves nested folder structure
      fake.messages = [];
      fake.answers = ['Write into subfolder…'];
      fake.input = 'my-shop-site';
      await send({ type: 'apply', paths: 'all' });
      await until(() => fake.messages.some((m) => /written into my-shop-site\//.test(m.text)), 'the subfolder write to finish');
      assert.match(fs.readFileSync(path.join(root, 'my-shop-site', 'src', 'helper.ts'), 'utf8'), /export const x = 1/);
      assert.match(fs.readFileSync(path.join(root, 'my-shop-site', 'docs', 'notes.md'), 'utf8'), /# docs\/notes\.md|\/\/ docs\/notes\.md/);

      // terminal: typed but never run; copy works
      await send({ type: 'terminal', command: 'npm test' });
      await until(() => fake.terminals.length > 0, 'the terminal');
      assert.deepEqual(fake.terminals[0]!.sent, [{ text: 'npm test', addNewLine: false }]);
      await send({ type: 'copy', text: 'npm test' });
      await until(() => fake.clipboard !== '', 'the clipboard');
      assert.equal(fake.clipboard, 'npm test');

      // a second chat can be opened from the history list, and a new one started
      await send({ type: 'newChat' });
      await until(() => lastView().sessionId === null, 'a fresh chat');
      await send({ type: 'openChat', id: sid });
      await until(() => lastView().items.some((i: any) => i.kind === 'done'), 'the old chat to replay');
    } finally {
      fake.panel?.dispose();
      restore();
    }
  });

  it('refuses to write when no folder is open', async () => {
    const restore = approveInBrowser();
    try {
      fake.settings.set('serverUrl', h.baseUrl);
      const ctx = makeCtx();
      ctx.globalState._m.set('agenthive.contextAsked', true);
      const auth = new Auth(ctx);
      await auth.signIn();
      ChatPanel.show(ctx, auth, { onChatsChanged: () => {} });
      const panel = fake.panel!;
      const send = (m: unknown) => (panel.webview.handler as any)(m);
      await send({ type: 'ready' });
      await send({ type: 'send', text: 'Build another helper' });
      await until(() => panel.webview.posted.filter((m) => m.type === 'view').at(-1)?.view.status === 'done', 'the build to finish');
      fake.messages = [];
      fake.answers = [undefined];
      await send({ type: 'apply', paths: 'all' });
      await until(() => fake.messages.length > 0, 'the message');
      assert.match(fake.messages[0]!.text, /Open a folder first/);
    } finally {
      fake.panel?.dispose();
      restore();
    }
  });
});
