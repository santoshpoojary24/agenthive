import * as vscode from 'vscode';
import { AgentHiveApi, ApiError, normalizeServerUrl } from '../core/api.ts';
import { runDeviceFlow } from '../core/device.ts';

export interface Login {
  server: string;
  token: string;
  workspaceId: string;
  workspaceName: string;
  userName: string;
}

const KEY = 'agenthive.login';

/** Keeps the editor token in VS Code's encrypted SecretStorage (never in settings or plain files) and runs the sign-in. */
export class Auth {
  private current: Login | null = null;
  private readonly changed = new vscode.EventEmitter<Login | null>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  get login(): Login | null {
    return this.current;
  }

  api(): AgentHiveApi | null {
    return this.current ? new AgentHiveApi(this.current.server, this.current.token) : null;
  }

  /** On startup: load the saved sign-in and check with the server that it still works. */
  async restore(): Promise<void> {
    const raw = await this.ctx.secrets.get(KEY);
    if (!raw) return this.set(null);
    try {
      const saved = JSON.parse(raw) as Login;
      const me = await new AgentHiveApi(saved.server, saved.token).whoami();
      this.set({ ...saved, workspaceId: me.workspace?.id ?? saved.workspaceId, workspaceName: me.workspace?.name ?? saved.workspaceName, userName: me.user.name });
    } catch (e) {
      if (e instanceof ApiError && e.signedOut) await this.signOut(false);
      else this.set(null); // server unreachable right now: stay signed out in the UI, keep the saved token for next time
      if (!(e instanceof ApiError && e.signedOut)) return;
      void vscode.window.showWarningMessage('Your AgentHive connection was removed or expired. Sign in again.', 'Sign In').then((c) => c && vscode.commands.executeCommand('agenthive.signIn'));
    }
  }

  private set(l: Login | null) {
    this.current = l;
    void vscode.commands.executeCommand('setContext', 'agenthive.signedIn', Boolean(l));
    this.changed.fire(l);
  }

  async askServer(): Promise<string | null> {
    const cfg = vscode.workspace.getConfiguration('agenthive');
    const existing = normalizeServerUrl(cfg.get<string>('serverUrl') ?? '');
    if (existing) return existing;
    const typed = await vscode.window.showInputBox({
      title: 'AgentHive server address',
      prompt: 'The address of your AgentHive, for example https://agenthive.example.com',
      placeHolder: 'https://agenthive.example.com',
      ignoreFocusOut: true,
      validateInput: (v) => (normalizeServerUrl(v) ? null : 'Use an https:// address (http://localhost is allowed for testing).'),
    });
    const clean = typed ? normalizeServerUrl(typed) : null;
    if (clean) await cfg.update('serverUrl', clean, vscode.ConfigurationTarget.Global);
    return clean;
  }

  /** Signs in with a code approved in the browser. No password is typed here. */
  async signIn(): Promise<boolean> {
    const server = await this.askServer();
    if (!server) return false;
    try {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'AgentHive: waiting for you to approve the sign-in in your browser…', cancellable: true }, async (_p, cancel) => {
        const ac = new AbortController();
        cancel.onCancellationRequested(() => ac.abort());
        return runDeviceFlow(server, `VS Code on ${vscode.env.appHost === 'desktop' ? 'this computer' : vscode.env.appHost}`, {
          signal: ac.signal,
          onCode: async (c) => {
            await vscode.env.openExternal(vscode.Uri.parse(c.verificationUrl));
            void vscode.window.showInformationMessage(`Your sign-in code is ${c.userCode}. Check it matches in the browser, then press Approve.`, 'Copy code', 'Open browser again').then((pick) => {
              if (pick === 'Copy code') void vscode.env.clipboard.writeText(c.userCode);
              if (pick === 'Open browser again') void vscode.env.openExternal(vscode.Uri.parse(c.verificationUrl));
            });
          },
        });
      });
      const login: Login = { server, token: result.token, workspaceId: result.workspace.id, workspaceName: result.workspace.name, userName: result.user.name };
      await this.ctx.secrets.store(KEY, JSON.stringify(login));
      this.set(login);
      void vscode.window.showInformationMessage(`Signed in to AgentHive as ${login.userName} (${login.workspaceName}).`);
      return true;
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return false;
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : 'Sign-in failed.');
      return false;
    }
  }

  async signOut(tell = true): Promise<void> {
    await this.ctx.secrets.delete(KEY);
    this.set(null);
    if (tell) void vscode.window.showInformationMessage('Signed out of AgentHive on this computer. You can also disconnect this editor on the website.');
  }

  /** Any call that comes back "401" ends up here. */
  async expired(): Promise<void> {
    await this.signOut(false);
    const pick = await vscode.window.showWarningMessage('AgentHive says this editor is no longer connected. Sign in again to continue.', 'Sign In');
    if (pick) await this.signIn();
  }
}
