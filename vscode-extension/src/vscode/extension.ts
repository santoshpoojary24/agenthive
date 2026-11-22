import * as vscode from 'vscode';
import { Auth } from './auth.ts';
import { ChatPanel } from './chatPanel.ts';
import { ChatsTree, RunsTree, TeamTree, WorkflowsTree } from './trees.ts';

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  const auth = new Auth(ctx);
  const signedOut = () => void auth.expired();

  const chats = new ChatsTree(auth, signedOut);
  const flows = new WorkflowsTree(auth, signedOut);
  const runs = new RunsTree(auth, signedOut);
  const team = new TeamTree(auth, signedOut);
  const trees: [string, ChatsTree | WorkflowsTree | RunsTree | TeamTree][] = [
    ['agenthive.chats', chats],
    ['agenthive.workflows', flows],
    ['agenthive.runs', runs],
    ['agenthive.team', team],
  ];
  for (const [id, tree] of trees) {
    const view = vscode.window.createTreeView(id, { treeDataProvider: tree as vscode.TreeDataProvider<any> });
    tree.attach(view as vscode.TreeView<any>);
    ctx.subscriptions.push(tree);
  }

  // The status bar shows who is connected; clicking it opens a small menu.
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = 'agenthive.manageAccount';
  const paint = () => {
    const l = auth.login;
    bar.text = l ? `$(hubot) ${l.workspaceName}` : '$(hubot) AgentHive: sign in';
    bar.tooltip = l
      ? `AgentHive · ${l.userName}\nWorkspace: ${l.workspaceName}\nServer: ${l.server}\nClick to manage your account`
      : 'Sign in to AgentHive';
  };
  paint();
  bar.show();
  ctx.subscriptions.push(bar, auth.onDidChange(paint));

  const refreshChats = () => chats.refresh();
  const reg = (id: string, fn: (...a: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('agenthive.signIn', () => auth.signIn());
  reg('agenthive.signOut', () => auth.signOut());
  reg('agenthive.switchServer', async () => {
    const config = vscode.workspace.getConfiguration('agenthive');
    const oldServer = config.get<string>('serverUrl') ?? '';
    await config.update('serverUrl', '', vscode.ConfigurationTarget.Global);
    if (!(await auth.signIn())) await config.update('serverUrl', oldServer, vscode.ConfigurationTarget.Global);
  });
  reg('agenthive.switchWorkspace', () => auth.signIn());
  reg('agenthive.configureContext', async () => {
    const config = vscode.workspace.getConfiguration('agenthive');
    const options = [
      {
        label: 'Share file names',
        description: 'Send up to 400 project file names with a new chat. Ignored and secret files are excluded.',
        picked: config.get<boolean>('context.shareFileNames') === true,
      },
      {
        label: 'Share the active file',
        description: 'Send up to 12,000 characters from the open file with a new chat. Ignored and secret files are excluded.',
        picked: config.get<boolean>('context.shareActiveFile') === true,
      },
    ];
    const selected = await vscode.window.showQuickPick(options, {
      title: 'AgentHive · What may the AI Engineer see?',
      placeHolder: 'Selected information goes to your AgentHive server and Google Gemini',
      canPickMany: true,
      ignoreFocusOut: true,
    });
    if (!selected) return;
    await config.update('context.shareFileNames', selected.some((item) => item.label === 'Share file names'), vscode.ConfigurationTarget.Global);
    await config.update('context.shareActiveFile', selected.some((item) => item.label === 'Share the active file'), vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage('AgentHive file-sharing preferences updated.');
  });
  reg('agenthive.openChat', () => ChatPanel.show(ctx, auth, { onChatsChanged: refreshChats }));
  reg('agenthive.newChat', () => ChatPanel.show(ctx, auth, { fresh: true, onChatsChanged: refreshChats }));
  reg('agenthive.openChatSession', (id: string) => typeof id === 'string' && ChatPanel.show(ctx, auth, { open: id, onChatsChanged: refreshChats }));
  reg('agenthive.refresh', () => trees.forEach(([, t]) => t.refresh()));
  reg('agenthive.openWebsite', () => auth.login && vscode.env.openExternal(vscode.Uri.parse(`${auth.login.server}/w/${auth.login.workspaceId}`)));
  reg('agenthive.openAutomation', (node?: { id?: string }) => {
    const id = node?.id?.startsWith('auto:') ? node.id.slice(5) : null;
    if (auth.login && id) void vscode.env.openExternal(vscode.Uri.parse(`${auth.login.server}/w/${auth.login.workspaceId}/automations/${encodeURIComponent(id)}`));
  });
  const showMenu = async () => {
    const l = auth.login;
    const items = l
      ? [
          { label: '$(comment-discussion) Open Engineer Chat', cmd: 'agenthive.openChat' },
          { label: '$(globe) Open workspace in AgentHive', cmd: 'agenthive.openWebsite' },
          { label: '$(organization) Switch workspace', description: 'Choose a different workspace in your browser', cmd: 'agenthive.switchWorkspace' },
          { label: '$(shield) Manage file-sharing preferences', cmd: 'agenthive.configureContext' },
          { label: '$(server) Switch server', cmd: 'agenthive.switchServer' },
          { label: '$(sign-out) Sign out', cmd: 'agenthive.signOut' },
        ]
      : [
          { label: '$(sign-in) Sign in', cmd: 'agenthive.signIn' },
          { label: '$(settings-gear) Manage file-sharing preferences', cmd: 'agenthive.configureContext' },
        ];
    const pick = await vscode.window.showQuickPick(items, { title: l ? `AgentHive · ${l.userName} · ${l.workspaceName}` : 'AgentHive' });
    if (pick) await vscode.commands.executeCommand(pick.cmd);
  };
  reg('agenthive.manageAccount', showMenu);
  reg('agenthive.showMenu', showMenu);

  await auth.restore();
}

export function deactivate(): void {}
