import * as vscode from 'vscode';
import { ApiError, type AgentHiveApi } from '../core/api.ts';
import { clip, relativeTime } from '../core/text.ts';
import type { Auth } from './auth.ts';

type Node = { label: string; description?: string; tooltip?: string; icon?: string; color?: string; context?: string; id?: string; collapsible?: boolean; command?: vscode.Command; children?: () => Promise<Node[]> };

const statusIcon = (s: string): { icon: string; color?: string } => {
  switch (s) {
    case 'active':
    case 'succeeded':
    case 'done':
      return { icon: 'check', color: 'testing.iconPassed' };
    case 'running':
    case 'queued':
    case 'waiting':
      return { icon: 'sync', color: 'charts.blue' };
    case 'failed':
      return { icon: 'error', color: 'testing.iconFailed' };
    case 'paused':
      return { icon: 'debug-pause' };
    case 'cancelled':
      return { icon: 'circle-slash' };
    default:
      return { icon: 'circle-outline' };
  }
};

/** A list in the side bar that fetches its rows when shown and refreshes itself every 30 seconds while visible. */
abstract class FetchTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;
  private visible = false;
  private readonly subs: vscode.Disposable[] = [];

  constructor(protected readonly auth: Auth, private readonly onSignedOut: () => void) {
    this.subs.push(auth.onDidChange(() => this.refresh()));
  }

  attach(view: vscode.TreeView<Node>) {
    this.subs.push(
      view,
      view.onDidChangeVisibility((e) => {
        this.visible = e.visible;
        if (e.visible) this.refresh();
        this.schedule();
      }),
    );
  }

  private schedule() {
    clearInterval(this.timer);
    if (this.visible) this.timer = setInterval(() => this.refresh(), 30_000);
  }

  refresh() {
    this.emitter.fire(undefined);
  }

  protected abstract roots(api: AgentHiveApi, wid: string): Promise<Node[]>;

  async getChildren(node?: Node): Promise<Node[]> {
    if (node) return node.children ? safe(() => node.children!(), this.onSignedOut) : [];
    const api = this.auth.api();
    const login = this.auth.login;
    if (!api || !login) return [];
    return safe(() => this.roots(api, login.workspaceId), this.onSignedOut);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const item = new vscode.TreeItem(n.label, n.collapsible ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.description = n.description;
    item.tooltip = n.tooltip;
    item.contextValue = n.context;
    item.id = n.id;
    item.command = n.command;
    if (n.icon) item.iconPath = new vscode.ThemeIcon(n.icon, n.color ? new vscode.ThemeColor(n.color) : undefined);
    return item;
  }

  dispose() {
    clearInterval(this.timer);
    this.subs.forEach((s) => s.dispose());
  }
}

/** Turns a failure into one clear row instead of an empty list, and reports a lost sign-in. */
async function safe(fn: () => Promise<Node[]>, onSignedOut: () => void): Promise<Node[]> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError && e.signedOut) {
      onSignedOut();
      return [];
    }
    return [{ label: e instanceof Error ? e.message : 'Could not load this list.', icon: 'warning' }];
  }
}
const empty = (text: string): Node[] => [{ label: text, icon: 'info' }];

export class WorkflowsTree extends FetchTree {
  protected async roots(api: AgentHiveApi, wid: string): Promise<Node[]> {
    const list = await api.automations(wid);
    if (!list.length) return empty('No workflows yet. Create one on the website.');
    return list.map((a) => ({
      id: `auto:${a.id}`,
      label: a.name,
      description: [a.status, a.triggerSummary].filter(Boolean).join(' · '),
      tooltip: [a.description, a.lastRun?.error ? `Last run failed: ${a.lastRun.error}` : null].filter(Boolean).join('\n') || undefined,
      ...statusIcon(a.status),
      context: 'automation',
      collapsible: true,
      children: async () => {
        const d = await api.automation(wid, a.id);
        return d.graph.nodes.length ? d.graph.nodes.map((n, i) => ({ label: `${i + 1}. ${n.name}`, description: n.type.replace('.', ' · '), icon: n.type.startsWith('trigger') ? 'zap' : 'symbol-event' })) : empty('This workflow has no steps yet.');
      },
    }));
  }
}

export class RunsTree extends FetchTree {
  protected async roots(api: AgentHiveApi, wid: string): Promise<Node[]> {
    const runs = await api.runs(wid, 30);
    if (!runs.length) return empty('Nothing has run yet.');
    return runs.map((r) => ({
      id: `run:${r.id}`,
      label: r.automationName,
      description: `${r.status} · ${relativeTime(r.createdAt)}${r.mode === 'test' ? ' · test' : ''}`,
      tooltip: r.error ? `Error: ${clip(r.error, 400)}` : undefined,
      ...statusIcon(r.status),
      collapsible: true,
      children: async () => {
        const d = await api.run(wid, r.id);
        const steps = (d.steps ?? []).map((s) => ({ label: s.name ?? s.nodeId ?? 'Step', description: s.status, tooltip: s.error ?? undefined, ...statusIcon(s.status) }));
        return [...(r.error ? [{ label: clip(r.error, 120), icon: 'error', color: 'testing.iconFailed', tooltip: r.error }] : []), ...(steps.length ? steps : empty('No steps were recorded.'))];
      },
    }));
  }
}

export class TeamTree extends FetchTree {
  protected async roots(api: AgentHiveApi, wid: string): Promise<Node[]> {
    const agents = await api.agents(wid);
    return agents.length ? agents.map((a) => ({ id: `agent:${a.id}`, label: a.name, description: `${a.title}${a.status === 'paused' ? ' · paused' : ''}`, ...(a.status === 'paused' ? statusIcon('paused') : { icon: 'account' }) })) : empty('No AI employees yet.');
  }
}

export class ChatsTree extends FetchTree {
  protected async roots(api: AgentHiveApi, wid: string): Promise<Node[]> {
    const list = await api.listSessions(wid);
    if (!list.length) return empty('No chats yet. Press + to start one.');
    return list.map((s) => ({
      id: `chat:${s.id}`,
      label: s.title,
      description: `${s.status.replace('_', ' ')} · ${relativeTime(s.updatedAt)}${s.source === 'vscode' ? '' : ' · website'}`,
      ...statusIcon(s.status === 'awaiting_answer' ? 'waiting' : s.status),
      command: { command: 'agenthive.openChatSession', title: 'Open chat', arguments: [s.id] },
    }));
  }
}
