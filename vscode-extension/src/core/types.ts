/** The shapes the AgentHive server sends (see docs/ENGINEER_API.md). Kept small: only what the extension uses. */

export type SessionStatus = 'running' | 'awaiting_answer' | 'done' | 'failed' | 'cancelled';

export interface Question {
  id: string;
  question: string;
  why?: string;
  options?: string[];
}

export interface Session {
  id: string;
  title: string;
  status: SessionStatus;
  stage: string;
  turn: number;
  source: string;
  error: string | null;
  llmCalls: number;
  questions: Question[];
  mine: boolean;
  createdAt: string;
  updatedAt: string;
}

export type Speaker = 'You' | 'Analyst' | 'Architect' | 'Developer' | 'Tester' | 'Reviewer' | 'System';

export interface ChatEvent {
  id: number;
  turn: number;
  agent: string;
  kind: string;
  text: string;
  data: Record<string, any> | null;
  createdAt: string;
}

export interface EventsPage {
  events: ChatEvent[];
  lastId: number;
  status: SessionStatus;
  stage: string;
  questions: Question[];
}

export interface FileMeta {
  path: string;
  purpose: string;
  kind: string;
  version: number;
  bytes: number;
  updatedAt: string;
}
export interface ProposedFile extends FileMeta {
  content: string;
}

export interface ChatContext {
  tree?: string[];
  files?: { path: string; content: string }[];
  note?: string;
}

export interface Whoami {
  user: { id: string; name: string; email: string };
  workspace: { id: string; name: string } | null;
  via: 'token' | 'session';
}

export interface AutomationSummary {
  id: string;
  name: string;
  description?: string | null;
  status: string;
  triggerType?: string;
  triggerSummary?: string;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastRun?: { status: string; error: string | null; createdAt?: string } | null;
}
export interface AutomationNode {
  id: string;
  type: string;
  name: string;
}
export interface AutomationDetail extends AutomationSummary {
  graph: { nodes: AutomationNode[]; edges: { source: string; target: string }[] };
}
export interface RunSummary {
  id: string;
  automationId: string;
  automationName: string;
  status: string;
  mode: string;
  error: string | null;
  createdAt: string;
}
export interface RunDetail extends RunSummary {
  steps: { id?: string; nodeId?: string; name?: string; status: string; error?: string | null }[];
}
export interface AgentInfo {
  id: string;
  name: string;
  title: string;
  status: string;
}
