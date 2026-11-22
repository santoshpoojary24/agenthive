// A small stand-in for the `vscode` module so the extension's own glue can run (and be tested) outside VS Code.
// It records what the extension asked VS Code to do. It is not a copy of VS Code: it only has what the glue uses.
import path from 'node:path';

export class Uri {
  constructor(readonly scheme: string, readonly path: string, readonly query = '') {}
  get fsPath() {
    return this.path;
  }
  static file(p: string) {
    return new Uri('file', p);
  }
  static parse(s: string) {
    const u = new URL(s);
    return new Uri(u.protocol.replace(':', ''), u.pathname, u.search);
  }
  static from(o: { scheme: string; path: string }) {
    return new Uri(o.scheme, o.path);
  }
  static joinPath(base: Uri, ...p: string[]) {
    return new Uri(base.scheme, path.posix.join(base.path, ...p));
  }
  toString() {
    return `${this.scheme}:${this.path}${this.query}`;
  }
}

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T) {
    for (const l of [...this.listeners]) l(e);
  }
  dispose() {
    this.listeners = [];
  }
}
export class ThemeIcon {
  constructor(readonly id: string, readonly color?: ThemeColor) {}
}
export class ThemeColor {
  constructor(readonly id: string) {}
}
export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}
export class TreeItem {
  description?: string;
  tooltip?: string;
  contextValue?: string;
  id?: string;
  command?: unknown;
  iconPath?: unknown;
  constructor(readonly label: string, readonly collapsibleState: TreeItemCollapsibleState) {}
}
export enum ProgressLocation {
  Notification = 15,
}
export enum ConfigurationTarget {
  Global = 1,
}
export enum StatusBarAlignment {
  Left = 1,
}
export enum ViewColumn {
  Beside = -2,
}

/** What a test can set up beforehand and read back afterwards. */
export const fake = {
  settings: new Map<string, unknown>(),
  answers: [] as (string | undefined)[], // what the person "clicks" on the next dialogs, in order
  messages: [] as { kind: string; text: string; detail?: string; buttons: string[] }[],
  opened: [] as string[],
  commands: [] as { id: string; args: unknown[] }[],
  contexts: new Map<string, unknown>(),
  registered: new Map<string, (...args: unknown[]) => unknown>(),
  quickPickCalls: [] as { items: any[]; options: any }[],
  quickPickHandler: undefined as ((items: any[], options: any) => any) | undefined,
  clipboard: '',
  terminals: [] as { name: string; sent: { text: string; addNewLine: boolean }[] }[],
  folders: [] as { uri: Uri; name: string }[],
  foundFiles: [] as string[],
  dirty: [] as string[],
  panel: null as null | FakePanel,
  input: undefined as string | undefined,
  reset() {
    this.settings.clear();
    this.answers = [];
    this.messages = [];
    this.opened = [];
    this.commands = [];
    this.contexts.clear();
    this.registered.clear();
    this.quickPickCalls = [];
    this.quickPickHandler = undefined;
    this.clipboard = '';
    this.terminals = [];
    this.folders = [];
    this.foundFiles = [];
    this.dirty = [];
    this.panel = null;
    this.input = undefined;
  },
};

export interface FakePanel {
  title: string;
  viewColumn: number;
  webview: { html: string; cspSource: string; options: any; posted: any[]; postMessage(m: unknown): Promise<boolean>; onDidReceiveMessage(l: (m: unknown) => void, t?: unknown, d?: unknown[]): { dispose(): void }; asWebviewUri(u: Uri): Uri; handler: ((m: unknown) => void) | null };
  reveal(c?: number): void;
  onDidDispose(l: () => void): void;
  dispose(): void;
  iconPath?: unknown;
  disposed: boolean;
}

const ask = (kind: string) => async (text: string, ...rest: any[]) => {
  const opts = rest[0] && typeof rest[0] === 'object' ? rest[0] : undefined;
  const buttons = rest.filter((r) => typeof r === 'string') as string[];
  fake.messages.push({ kind, text, detail: opts?.detail, buttons });
  return fake.answers.shift();
};

export const window = {
  showInformationMessage: ask('info'),
  showWarningMessage: ask('warn'),
  showErrorMessage: ask('error'),
  showInputBox: async () => fake.input,
  showQuickPick: async (items: any[], options: any) => {
    fake.quickPickCalls.push({ items, options });
    return fake.quickPickHandler ? fake.quickPickHandler(items, options) : items[0];
  },
  showTextDocument: async (u: Uri) => void fake.opened.push(u.fsPath),
  withProgress: async (_o: unknown, task: (p: unknown, c: { onCancellationRequested(l: () => void): void }) => Promise<unknown>) => task({}, { onCancellationRequested: () => {} }),
  createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
  createTreeView: (id: string, o: unknown) => ({ id, o, onDidChangeVisibility: () => ({ dispose() {} }), dispose() {} }),
  createTerminal: (name: string) => {
    const t = { name, sent: [] as { text: string; addNewLine: boolean }[], show() {}, sendText(text: string, addNewLine = true) { t.sent.push({ text, addNewLine }); } };
    fake.terminals.push(t);
    return t;
  },
  createWebviewPanel: (_t: string, title: string, _c: unknown, options: any): FakePanel => {
    let onDispose: (() => void) | null = null;
    const p: FakePanel = {
      title,
      viewColumn: 1,
      disposed: false,
      webview: {
        html: '',
        cspSource: 'vscode-webview-resource:',
        options,
        posted: [],
        handler: null,
        postMessage: async (m) => (p.webview.posted.push(m), true),
        onDidReceiveMessage: (l) => ((p.webview.handler = l), { dispose() {} }),
        asWebviewUri: (u) => new Uri('vscode-webview-resource', u.path),
      },
      reveal() {},
      onDidDispose: (l) => void (onDispose = l),
      dispose() {
        p.disposed = true;
        onDispose?.();
      },
    };
    fake.panel = p;
    return p;
  },
  activeTextEditor: undefined as undefined | { document: unknown },
};

export const commands = {
  executeCommand: async (id: string, ...args: unknown[]) => {
    if (id === 'setContext') fake.contexts.set(String(args[0]), args[1]);
    else fake.commands.push({ id, args });
  },
  registerCommand: (id: string, fn: (...a: unknown[]) => unknown) => {
    fake.registered.set(id, fn);
    return { dispose() { fake.registered.delete(id); }, id, fn };
  },
};

export const workspace = {
  get workspaceFolders() {
    return fake.folders.length ? fake.folders : undefined;
  },
  get textDocuments() {
    return fake.dirty.map((p) => ({ isDirty: true, uri: Uri.file(p) }));
  },
  getConfiguration: (_s: string) => ({
    get: (k: string) => fake.settings.get(k),
    update: async (k: string, v: unknown) => void fake.settings.set(k, v),
  }),
  findFiles: async () => fake.foundFiles.map((f) => Uri.file(path.join(fake.folders[0]!.uri.fsPath, f))),
  asRelativePath: (u: Uri) => path.relative(fake.folders[0]!.uri.fsPath, u.fsPath),
  registerTextDocumentContentProvider: () => ({ dispose() {} }),
};

export const env = {
  appHost: 'desktop',
  openExternal: async (u: Uri) => void fake.opened.push(u.toString()),
  clipboard: { writeText: async (t: string) => void (fake.clipboard = t) },
};
