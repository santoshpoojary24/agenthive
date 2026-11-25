import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { ApiError } from '../core/api.ts';
import { applyItems, defaultProjectFolder, planApply, type PlanItem } from '../core/apply.ts';
import { cleanRelPath, resolveInside } from '../core/paths.ts';
import { ChatController } from '../core/chat.ts';
import { buildContext, gitignoreMatcher } from '../core/context.ts';
import { parseFromWebview, type ToWebview } from '../core/protocol.ts';
import type { ChatView } from '../core/reducer.ts';
import type { ProposedFile } from '../core/types.ts';
import type { Auth } from './auth.ts';

const SCHEME = 'agenthive-proposed';

/** Serves the AI's proposed text to VS Code's side-by-side difference view. Read only. */
class ProposedContent implements vscode.TextDocumentContentProvider {
  private readonly docs = new Map<string, string>();
  set(uri: vscode.Uri, text: string) {
    this.docs.set(uri.toString(), text);
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '';
  }
}

const cfg = () => vscode.workspace.getConfiguration('agenthive');
const say = (m: string) => void vscode.window.showInformationMessage(m);
const fail = (m: string) => void vscode.window.showErrorMessage(m);

/** The chat tab. One at a time: opening it again brings the same tab forward. */
export class ChatPanel {
  private static current: ChatPanel | undefined;
  private static provider = new ProposedContent();
  private static registered = false;

  private readonly controller: ChatController;
  private sessions: { id: string; title: string; status: string }[] = [];
  private filesCache: { id: string; files: ProposedFile[]; at: number } | null = null;
  private lastStatus = '';
  private ready = false;
  private pending: (() => void) | null = null;

  static show(ctx: vscode.ExtensionContext, auth: Auth, opts: { open?: string; fresh?: boolean; onChatsChanged: () => void }): void {
    if (!auth.login) {
      void vscode.window.showInformationMessage('Sign in to AgentHive first.', 'Sign In').then((c) => c && vscode.commands.executeCommand('agenthive.signIn'));
      return;
    }
    if (!ChatPanel.registered) {
      ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, ChatPanel.provider));
      ChatPanel.registered = true;
    }
    if (ChatPanel.current) {
      ChatPanel.current.panel.reveal(ChatPanel.current.panel.viewColumn);
    } else {
      ChatPanel.current = new ChatPanel(ctx, auth, opts.onChatsChanged);
    }
    if (opts.open) ChatPanel.current.whenReady(() => void ChatPanel.current?.openChat(opts.open!));
    else if (opts.fresh) ChatPanel.current.whenReady(() => ChatPanel.current?.newChat());
  }

  private readonly panel: vscode.WebviewPanel;

  private constructor(private readonly ctx: vscode.ExtensionContext, private readonly auth: Auth, private readonly onChatsChanged: () => void) {
    this.panel = vscode.window.createWebviewPanel('agenthive.chat', 'AgentHive Engineer', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist')],
    });
    this.panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'hive.svg');
    this.panel.webview.html = this.html();
    const login = auth.login!;
    this.controller = new ChatController(auth.api()!, login.workspaceId, {
      onView: (v) => this.onView(v),
      onSignedOut: () => void auth.expired(),
    });
    this.panel.webview.onDidReceiveMessage((raw) => void this.onMessage(raw), undefined, ctx.subscriptions);
    this.panel.onDidDispose(() => {
      this.controller.dispose();
      ChatPanel.current = undefined;
    });
  }

  private whenReady(fn: () => void) {
    if (this.ready) fn();
    else this.pending = fn;
  }

  /** The page's HTML. The policy lets only our own script (by one-time key) and our own stylesheet load; nothing from the internet. */
  private html(): string {
    const w = this.panel.webview;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const js = w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview.js'));
    const css = w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview.css'));
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}'; img-src ${w.cspSource};">
<link rel="stylesheet" href="${css}"><title>AgentHive Engineer</title></head><body><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  private post(m: ToWebview) {
    void this.panel.webview.postMessage(m);
  }
  private toast(level: 'info' | 'error', text: string) {
    this.post({ type: 'toast', level, text });
  }
  private contextFlags() {
    return { names: cfg().get<boolean>('context.shareFileNames') === true, active: cfg().get<boolean>('context.shareActiveFile') === true };
  }
  private onView(v: ChatView) {
    this.post({ type: 'view', view: v, sessions: this.sessions, context: this.contextFlags() });
    if (v.status !== this.lastStatus) {
      this.lastStatus = v.status;
      void this.refreshSessions();
    }
  }
  private async refreshSessions() {
    try {
      this.sessions = (await this.auth.api()!.listSessions(this.auth.login!.workspaceId)).slice(0, 25).map((s) => ({ id: s.id, title: s.title, status: s.status }));
      this.post({ type: 'view', view: this.controller.view, sessions: this.sessions, context: this.contextFlags() });
      this.onChatsChanged();
    } catch (e) {
      if (e instanceof ApiError && e.signedOut) void this.auth.expired();
    }
  }

  private newChat() {
    this.controller.reset();
    this.filesCache = null;
  }
  private async openChat(id: string) {
    try {
      this.filesCache = null;
      await this.controller.open(id);
    } catch (e) {
      this.toast('error', e instanceof Error ? e.message : 'Could not open that chat.');
    }
  }

  /* ---------------- messages from the page ---------------- */

  private async onMessage(raw: unknown) {
    const m = parseFromWebview(raw);
    if (!m) return; // anything that is not a known, well-formed message is ignored
    try {
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.post({ type: 'view', view: this.controller.view, sessions: this.sessions, context: this.contextFlags() });
          void this.refreshSessions();
          this.pending?.();
          this.pending = null;
          break;
        case 'send': {
          const context = this.controller.view.sessionId ? undefined : await this.gatherContext();
          if (context === null) return; // the person closed the privacy question
          await this.controller.send(m.text, context);
          break;
        }
        case 'answer':
          await this.controller.answer(m.answers);
          break;
        case 'stop':
          await this.controller.stop();
          break;
        case 'retry':
          await this.controller.retry();
          break;
        case 'newChat':
          this.newChat();
          break;
        case 'openChat':
          await this.openChat(m.id);
          break;
        case 'setContext':
          await cfg().update(m.which === 'names' ? 'context.shareFileNames' : 'context.shareActiveFile', m.value, vscode.ConfigurationTarget.Global);
          this.post({ type: 'view', view: this.controller.view, sessions: this.sessions, context: this.contextFlags() });
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          this.toast('info', 'Copied.');
          break;
        case 'terminal': {
          // The command is typed into a new terminal but NOT run: the person reads it and presses Enter.
          const t = vscode.window.createTerminal('AgentHive');
          t.show();
          t.sendText(m.command, false);
          break;
        }
        case 'review':
          await this.review(m.path);
          break;
        case 'apply':
          await this.apply(m.paths);
          break;
      }
    } catch (e) {
      if (e instanceof ApiError && e.signedOut) return; // handled by the controller
      this.toast('error', e instanceof Error ? e.message : 'Something went wrong.');
    }
  }

  /* ---------------- what is shared with the AI ---------------- */

  /** Asks once what may be shared, then gathers exactly that. Returns null if the person dismissed the question. */
  private async gatherContext() {
    const asked = this.ctx.globalState.get<boolean>('agenthive.contextAsked');
    if (!asked) {
      const pick = await vscode.window.showInformationMessage(
        'What may the AI Engineer see?',
        {
          modal: true,
          detail:
            'Your message always goes to your AgentHive server and on to Google Gemini.\n\nYou can also let it see (1) the names of files in your open folder, and (2) the text of the file you are editing. Secret files such as .env, dependency folders and files in .gitignore are never included. You can change this any time in the checkboxes at the top of the chat.',
        },
        'Share nothing else',
        'Share file names',
        'Share file names and the open file',
      );
      if (!pick) return null;
      await cfg().update('context.shareFileNames', pick !== 'Share nothing else', vscode.ConfigurationTarget.Global);
      await cfg().update('context.shareActiveFile', pick === 'Share file names and the open file', vscode.ConfigurationTarget.Global);
      await this.ctx.globalState.update('agenthive.contextAsked', true);
    }
    const allow = this.contextFlags();
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || (!allow.names && !allow.active)) return buildContext({}, allow);
    let ignored: ((rel: string) => boolean) | undefined;
    try {
      ignored = gitignoreMatcher(fs.readFileSync(path.join(folder.uri.fsPath, '.gitignore'), 'utf8'));
    } catch {
      ignored = undefined;
    }
    let names: string[] | undefined;
    if (allow.names) {
      const found = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/.venv/**,**/__pycache__/**}', 1500);
      names = found.map((u) => vscode.workspace.asRelativePath(u, false));
    }
    let active: { path: string; content: string } | null = null;
    const doc = vscode.window.activeTextEditor?.document;
    if (allow.active && doc && doc.uri.scheme === 'file' && doc.uri.fsPath.startsWith(folder.uri.fsPath + path.sep)) {
      active = { path: path.relative(folder.uri.fsPath, doc.uri.fsPath), content: doc.getText() };
    }
    return buildContext({ names, active, ignored }, allow);
  }

  /* ---------------- looking at and applying files ---------------- */

  private async files(): Promise<ProposedFile[]> {
    const id = this.controller.view.sessionId;
    if (!id) return [];
    if (this.filesCache && this.filesCache.id === id && Date.now() - this.filesCache.at < 3000) return this.filesCache.files;
    const files = await this.controller.files();
    this.filesCache = { id, files, at: Date.now() };
    return files;
  }

  private async pickFolder(): Promise<string | null> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      const pick = await vscode.window.showWarningMessage('Open a folder first. AgentHive only writes files inside a project folder you have open.', 'Open Folder');
      if (pick) await vscode.commands.executeCommand('workbench.action.files.openFolder');
      return null;
    }
    if (folders.length === 1) return folders[0]!.uri.fsPath;
    const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath })), { title: 'Which folder should the files go into?' });
    return pick?.description ?? null;
  }

  private async review(rel: string) {
    const root = await this.pickFolder();
    if (!root) return;
    const file = (await this.files()).find((f) => f.path === rel);
    if (!file) return this.toast('error', 'That file is not in this chat any more.');
    const [item] = planApply(root, [file]);
    if (!item || item.action === 'refused') return this.toast('error', `Not shown: ${item?.reason ?? 'unsafe path'}`);
    const id = this.controller.view.sessionId!;
    const right = vscode.Uri.from({ scheme: SCHEME, path: `/${id}/${item.path}` });
    ChatPanel.provider.set(right, item.content);
    let left: vscode.Uri;
    if (item.existing === null) {
      left = vscode.Uri.from({ scheme: SCHEME, path: `/${id}/(new file)/${item.path}` });
      ChatPanel.provider.set(left, '');
    } else left = vscode.Uri.file(item.abs);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${item.path}: ${item.action === 'create' ? 'new file' : item.action === 'same' ? 'no change' : 'your file ↔ proposed'}`);
  }

  private async apply(which: string[] | 'all') {
    const root = await this.pickFolder();
    if (!root) return;
    const all = await this.files();
    const chosen = which === 'all' ? all : all.filter((f) => which.includes(f.path));
    if (!chosen.length) return this.toast('error', 'There are no files to apply.');
    const initialPlan = planApply(root, chosen);
    const refused = initialPlan.filter((p) => p.action === 'refused');
    const previewTodo = initialPlan.filter((p) => p.action === 'create' || p.action === 'update');
    if (!previewTodo.length && which !== 'all') {
      return this.toast('info', refused.length ? `Nothing applied: ${refused.map((r) => `${r.path} (${r.reason})`).join('; ')}` : 'Those files are already in your project exactly as proposed.');
    }

    const displayList = previewTodo.length ? previewTodo : initialPlan.filter((p) => p.action !== 'refused');
    if (!displayList.length) {
      return this.toast('info', refused.length ? `Nothing applied: ${refused.map((r) => `${r.path} (${r.reason})`).join('; ')}` : 'There are no valid files to apply.');
    }
    const lines = displayList.map((p) => `${p.action === 'create' ? '＋ new   ' : p.action === 'same' ? '＝ same  ' : '✎ replace'}  ${p.path}`);
    const detail = `${lines.join('\n')}${refused.length ? `\n\nSkipped for safety:\n${refused.map((r) => `${r.path}: ${r.reason}`).join('\n')}` : ''}\n\nFolder: ${root}\n\nNothing will be run. Use “Review changes” first if you want to see the differences.`;
    const ok = await vscode.window.showWarningMessage(
      `Write ${displayList.length} file${displayList.length === 1 ? '' : 's'} into your project?`,
      { modal: true, detail },
      ...(previewTodo.length ? ['Write files'] : []),
      ...(which === 'all' ? ['Write into subfolder…'] : []),
    );
    if (!ok) return;

    let targetRoot = root;
    let folderNote = '';
    if (ok === 'Write into subfolder…') {
      const suggestion = defaultProjectFolder(this.controller.view.title);
      const pickedName = await vscode.window.showInputBox({
        title: 'Choose or create a project subfolder',
        prompt: 'All generated files and subfolders will be organized inside this folder.',
        value: suggestion,
      });
      if (!pickedName) return;
      const checked = cleanRelPath(pickedName.trim());
      if (!checked.ok) return fail(`Invalid folder name: ${checked.reason}`);
      const resolvedDir = resolveInside(root, checked.rel);
      if (!resolvedDir.ok) return fail(`Invalid folder location: ${resolvedDir.reason}`);
      try {
        fs.mkdirSync(resolvedDir.abs, { recursive: true });
      } catch (e) {
        return fail(e instanceof Error ? e.message : 'Could not create the project subfolder.');
      }
      targetRoot = resolvedDir.abs;
      folderNote = ` into ${checked.rel}/`;
    }

    const plan = targetRoot === root ? initialPlan : planApply(targetRoot, chosen);
    const todo = plan.filter((p) => p.action === 'create' || p.action === 'update');
    if (!todo.length) {
      return this.toast('info', 'Those files are already in your project folder exactly as proposed.');
    }

    // Never silently replace something that has unsaved edits in an open editor.
    const dirty = todo.filter((p: PlanItem) => vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === p.abs));
    let skip = new Set<string>();
    if (dirty.length) {
      const again = await vscode.window.showWarningMessage('Some of these files have unsaved changes in an editor.', { modal: true, detail: `${dirty.map((d) => d.path).join('\n')}\n\nReplacing them would lose those edits.` }, 'Replace them anyway', 'Skip those files');
      if (!again) return;
      if (again === 'Skip those files') skip = new Set(dirty.map((d) => d.path));
    }
    const res = applyItems(targetRoot, todo.filter((p) => !skip.has(p.path)));
    if (res.written.length) {
      const entry = todo.find((p) => p.path === 'index.html' && res.written.includes(p.path)) ?? todo.find((p) => p.path === res.written[0]);
      if (entry) void vscode.window.showTextDocument(vscode.Uri.file(entry.abs), { preview: false });
    }
    const parts = [`${res.written.length} file${res.written.length === 1 ? '' : 's'} written${folderNote}. Nothing was run.`];
    if (skip.size) parts.push(`${skip.size} skipped (unsaved changes).`);
    if (res.failed.length) parts.push(`Could not write: ${res.failed.map((f) => `${f.path} (${f.reason})`).join('; ')}`);
    (res.failed.length ? fail : say)(parts.join(' '));
  }
}
