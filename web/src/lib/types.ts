export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  isPlatformAdmin: boolean;
  hasPassword: boolean;
  twoFactor?: boolean;
  sessionId?: string;
}
export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export interface Workspace {
  id: string;
  name: string;
  businessType: string | null;
  description: string | null;
  website: string | null;
  timezone: string;
  aiTier: 'smart' | 'balanced' | 'economy';
  aiProvider: string | null;
  aiModel: string | null;
  monthlyBudgetUsd: number;
  creditBalanceUsd: number;
  creditsExhausted: boolean;
  nonGeminiLocked: boolean;
  paused: boolean;
  ownGeminiKey: boolean;
  aiKeySource: 'workspace' | 'platform' | 'none' | string;
  createdAt: string;
  role: Role;
  /** The workspace's own name and colour for the app, when set (agency mode). */
  brand: { name: string; color: string };
}
export interface Agent {
  id: string;
  workspaceId: string;
  name: string;
  title: string;
  roleKey: string | null;
  persona: string;
  instructions: string;
  goals: string;
  tone: string;
  language: string;
  tier: 'smart' | 'balanced' | 'economy' | null;
  aiProvider: string | null;
  aiModel: string | null;
  avatarColor: string;
  status: 'active' | 'paused';
  autonomy: 'ask' | 'auto';
  monthlyBudgetUsd: number | null;
  reportsTo: string | null;
  isManager: boolean;
  canDelegate: boolean;
  activity: string;
  appCount: number;
  tasksDone: number;
  monthSpendUsd: number;
}
export interface AgentTemplate {
  key: string;
  name: string;
  title: string;
  description: string;
  persona: string;
  instructions: string;
  goals: string;
  tone: string;
  tier: string;
  autonomy: 'ask' | 'auto';
  avatarColor: string;
  suggestedApps: string[];
}
export interface AgentAccess {
  connectionId: string;
  provider?: string;
  label?: string;
  allowedActions: string[] | null;
  approvalMode: 'inherit' | 'always' | 'never';
  [k: string]: any;
}
export interface AgentMemory {
  key: string;
  content: string;
  updatedAt?: string;
}
export interface TaskStep {
  type: 'tool' | 'answer' | 'note' | string;
  id?: string;
  name?: string;
  args?: any;
  result?: any;
  text?: string;
}
export interface Task {
  id: string;
  agentId: string;
  title: string;
  source: string;
  status: 'queued' | 'running' | 'waiting_approval' | 'waiting_task' | 'done' | 'failed' | 'cancelled' | string;
  resultText: string | null;
  resultJson: any;
  error: string | null;
  instructions: string;
  costUsd: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  agentName: string;
  agentTitle: string;
  agentColor: string | null;
  steps?: TaskStep[];
  waitingOn?: any;
}
export interface ConnectorField {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  placeholder?: string;
  help?: string;
}
export interface ConnectorAction {
  key: string;
  title: string;
  description: string;
  risk: 'read' | 'write' | 'external' | 'destructive' | string;
  params: { type: 'object'; properties: Record<string, { type: string; description?: string; enum?: string[] }>; required?: string[] };
}
export interface ConnectorTrigger {
  key: string;
  title: string;
  description: string;
  fields: { name: string; description: string }[];
}
export interface AppDef {
  key: string;
  name: string;
  category: string;
  description: string;
  color: string;
  icon: string;
  channel: boolean;
  connect: {
    oauth: { family: string; ready: boolean; familyLabel: string } | null;
    token: { fields: ConnectorField[]; instructions: string[]; helpUrl?: string | null; notes?: { tone: 'info' | 'signal' | 'ok'; title: string; body: string }[]; troubleshooting?: { problem: string; fix: string }[] } | null;
  };
  actions: ConnectorAction[];
  triggers: ConnectorTrigger[];
}
export interface Connection {
  id: string;
  provider: string;
  label: string;
  accountId: string | null;
  accountName: string | null;
  authType: 'oauth' | 'token';
  status: 'connected' | 'needs_attention' | 'error' | string;
  statusDetail: string | null;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  meta: Record<string, any>;
  agents: string[];
}
export interface Conversation {
  id: string;
  connectionId: string;
  channel: string;
  contactId: string;
  externalThreadId: string;
  status: 'open' | 'resolved';
  handler: 'ai' | 'human';
  lastMessageAt: string;
  lastInboundAt: string | null;
  lastPreview: string;
  unreadCount: number;
  contactName: string | null;
  contactHandle: string | null;
  contactExternalId: string;
  contactNotes?: string | null;
  priority?: number;
  sentiment?: 'angry' | 'upset' | 'neutral' | 'happy';
  priorityReason?: string | null;
  waitingSince?: string | null;
  waitingMinutes?: number | null;
  overdue?: boolean;
  vip?: boolean;
  personId?: string | null;
}
export interface Person {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  notes: string;
  tags: string[];
  vip: boolean;
  doNotContact: boolean;
  channels?: string[];
  lastActivity?: string | null;
  conversationCount?: number;
}
export interface Message {
  id: string;
  direction: 'in' | 'out';
  sender: 'customer' | 'agent' | 'human' | 'system' | string;
  agentId: string | null;
  agentName: string | null;
  text: string;
  status: string;
  error: string | null;
  createdAt: string;
  attachments?: any[] | null;
}
export interface Approval {
  id: string;
  kind: 'action' | 'gate' | string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  title: string;
  summary: string;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  runId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  expiresAt: string;
  payload: any;
}
export interface Doc {
  id: string;
  name: string;
  source: string;
  sourceUrl: string | null;
  charCount: number;
  chunkCount: number;
  embedded: boolean;
  /** Still has [[blanks]] from a starter pack that the owner needs to fill in. */
  hasBlanks: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface Notification {
  id: string;
  title: string;
  body: string | null;
  link: string | null;
  kind: string;
  readAt: string | null;
  createdAt: string;
}
export interface AuditEntry {
  id: number;
  actorType: 'user' | 'agent' | 'system' | string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: any;
  createdAt: string;
}
export interface Usage {
  month: string;
  budgetUsd: number;
  spentUsd: number;
  unpricedCalls?: number;
  byAgent: { agentId: string | null; name: string | null; costUsd: number; tokensIn: number; tokensOut: number }[];
  byDay: { day: string; costUsd: number }[];
}
export interface Overview {
  setup: { key: string; title: string; hint: string; done: boolean; to: string }[];
  numbers: { tasks24h: number; repliesSent24h: number; runs24h: number; failedRuns24h: number; channels: number; activeAutomations: number };
  usage: Usage;
  pendingApprovals: Approval[];
  recentTasks: Task[];
  recentConversations: Conversation[];
  runs: RunSummary[];
  ai: { configured: boolean; source: string };
}

/* ---------------- automations ---------------- */
export interface GNode {
  id: string;
  type: string;
  name: string;
  position: { x: number; y: number };
  config: Record<string, any>;
  onError?: 'stop' | 'continue';
  retries?: number;
}
export interface GEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
}
export interface Graph {
  nodes: GNode[];
  edges: GEdge[];
}
export interface Issue {
  nodeId?: string;
  message: string;
}
export interface AutomationSummary {
  id: string;
  name: string;
  description: string;
  status: 'draft' | 'active' | 'paused';
  triggerType: string;
  triggerSummary: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  templateKey: string | null;
  createdAt: string;
  updatedAt: string;
  runs7d: number;
  failed7d: number;
  lastRun: { id: string; status: string; at?: string } | null;
  nodeCount: number;
}
export interface Automation extends AutomationSummary {
  graph: Graph;
  issues: Issue[];
  webhook: { url: string; requiresSecret: boolean } | null;
}
export interface CatalogField {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  help?: string;
  placeholder?: string;
  default?: any;
  options?: { value: string; label: string }[];
}
export interface CatalogNode {
  type: string;
  category: 'trigger' | 'logic' | 'action';
  title: string;
  description: string;
  icon: string;
  color: string;
  fields: CatalogField[];
  defaultConfig: Record<string, any>;
  handles: { id: string; label: string }[];
}
export interface TemplateInput {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select';
  required?: boolean;
  placeholder?: string;
  help?: string;
  default?: string;
  options?: { value: string; label: string }[];
}
export interface TemplateTheme {
  key: string;
  title: string;
  hint: string;
}
export interface TemplateDef {
  key: string;
  title: string;
  description: string;
  icon: string;
  needs: string[];
  optional?: string[];
  requireOneOf?: string[];
  inputs?: TemplateInput[];
  themes: string[];
  badge?: 'new' | 'trending';
  approvalOption?: boolean;
  approvalDefault?: boolean;
  schedule?: string;
  steps?: string[];
  note?: string;
}
export interface RunSummary {
  id: string;
  automationId: string;
  automationName: string;
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | string;
  mode: 'live' | 'test';
  triggerType: string;
  error: string | null;
  costUsd: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface RunStep {
  id: string;
  nodeId: string;
  nodeType: string;
  nodeName: string;
  status: 'succeeded' | 'failed' | 'waiting' | 'running' | 'skipped' | string;
  attempt: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  input: any;
  output: any;
}
export interface RunDetail extends RunSummary {
  trigger: any;
  graph: Graph;
  lastOutput: any;
  steps: RunStep[];
  approvals: { id: string; title: string; status: string }[];
}
export interface Member {
  userId: string;
  role: Role;
  joinedAt: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}
export interface Invite {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
}

/* ------------------------------------------------------------- assistant */
export interface AssistantStep {
  id: string;
  label: string;
  status: 'running' | 'done' | 'failed';
  detail?: string;
}
export type AssistantArtifact = { type: 'workflow'; automationId: string; name: string } | { type: 'employee'; agentId: string; name: string; title: string };
export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  status: 'working' | 'done' | 'error';
  steps: AssistantStep[];
  artifacts: AssistantArtifact[];
  createdAt: string;
}
export interface AssistantConversationSummary {
  id: string;
  title: string;
  contextAutomationId: string | null;
  aiProvider?: string | null;
  aiModel?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AssistantSuggestion {
  id: string;
  title: string;
  prompt: string;
  icon: string;
}

export interface CheckStep {
  key: string;
  title: string;
  status: 'ok' | 'info' | 'warn' | 'fail';
  detail: string;
  fix?: string;
}

/** An industry starter pack: a ready-made employee, notes to fill in, and (sometimes) booking details. */
export interface PackInfo {
  key: string;
  title: string;
  tagline: string;
  businessTypes: string[];
  employee: { name: string; title: string };
  docs: string[];
  books: boolean;
}
export interface PackResult {
  pack: string;
  agent: { id: string; name: string; created: boolean };
  docs: { id: string; name: string; created: boolean }[];
  bookingPrefilled: boolean;
  next: string[];
}

export interface CreditTransaction {
  id: string;
  orderId: string | null;
  kind: 'topup' | 'deduction' | 'adjustment' | string;
  amountUsd: number;
  balanceAfterUsd: number;
  description: string;
  provider: string | null;
  model: string | null;
  purpose: string | null;
  createdAt: string;
}

export interface CreditOrder {
  id: string;
  providerOrderId: string;
  providerPaymentId: string | null;
  mode: 'razorpay_test' | 'sandbox_test' | string;
  amountInr: number;
  amountPaise: number;
  amountUsd: number;
  currency: string;
  status: 'created' | 'paid' | 'failed' | string;
  method: string | null;
  checkoutUrl: string | null;
  createdAt: string;
  paidAt: string | null;
}

export interface BillingSummary {
  balanceUsd: number;
  creditsExhausted: boolean;
  nonGeminiLocked: boolean;
  ownGeminiKey: boolean;
  razorpayConfigured: boolean;
  razorpayMode: 'razorpay_test' | 'sandbox_test';
  testModeOnly: boolean;
  liveKeyBlocked: boolean;
  keyIdPreview: string;
  webhookConfigured: boolean;
  transactions: CreditTransaction[];
  orders: CreditOrder[];
}
