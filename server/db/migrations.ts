import type { Db } from './index.ts';

export interface Migration {
  id: number;
  name: string;
  sql: string;
  run?: (db: Db) => void;
}

const CREDIT_WALLETS_SQL = `
CREATE TABLE IF NOT EXISTS credit_wallets (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
  updated_at TEXT NOT NULL
);`;

const CREDIT_TRANSACTIONS_SQL = `
CREATE TABLE IF NOT EXISTS credit_transactions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('topup','usage')),
  amount_paise INTEGER NOT NULL,
  balance_paise INTEGER NOT NULL CHECK (balance_paise >= 0),
  reference_id TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_transactions_ws ON credit_transactions(workspace_id, created_at);`;

const CREDIT_TOPUPS_SQL = `
CREATE TABLE IF NOT EXISTS credit_topups (
  order_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('created','paid')),
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_credit_topups_ws ON credit_topups(workspace_id, created_at);`;

function tableColumns(db: Db, table: string): Set<string> {
  if (db.kind === 'postgres') {
    const rows = db.all<{ column_name: string }>(
      'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?',
      table,
    );
    return new Set(rows.map((row) => row.column_name));
  }
  const rows = db.all<{ name: string }>(`PRAGMA table_info("${table.replace(/"/g, '""')}")`);
  return new Set(rows.map((row) => row.name));
}

function ensureTableColumns(db: Db, table: string, requiredColumns: readonly string[], createSql: string): void {
  const columns = tableColumns(db, table);
  if (requiredColumns.every((column) => columns.has(column))) return;
  if (columns.size > 0) db.exec(`DROP TABLE IF EXISTS "${table.replace(/"/g, '""')}"`);
  db.exec(createSql);
}

/**
 * Append-only list of schema migrations. Never edit an applied migration; add a new one.
 * All timestamps are ISO-8601 UTC strings. All ids are prefixed random strings.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'initial_schema',
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT,
  google_sub TEXT UNIQUE,
  avatar_url TEXT,
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  business_type TEXT,
  description TEXT,
  website TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  ai_tier TEXT NOT NULL DEFAULT 'balanced' CHECK (ai_tier IN ('smart','balanced','economy')),
  monthly_budget_usd REAL NOT NULL DEFAULT 10,
  paused INTEGER NOT NULL DEFAULT 0,
  gemini_key_enc TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX idx_members_user ON members(user_id);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','member','viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE system_settings (
  key TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

/* ----------------------------- connected apps ----------------------------- */
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  external_account_id TEXT NOT NULL,
  external_account_name TEXT,
  auth_type TEXT NOT NULL CHECK (auth_type IN ('oauth2','token')),
  credentials_enc TEXT NOT NULL,
  scopes TEXT,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','error','expired')),
  status_detail TEXT,
  expires_at TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  UNIQUE (workspace_id, provider, external_account_id)
);
CREATE INDEX idx_connections_ws ON connections(workspace_id);
CREATE INDEX idx_connections_provider_ext ON connections(provider, external_account_id);

CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('connect','login')),
  provider TEXT NOT NULL,
  workspace_id TEXT,
  user_id TEXT,
  code_verifier TEXT,
  redirect_uri TEXT,
  return_to TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

/* -------------------------------- agents --------------------------------- */
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  role_key TEXT,
  persona TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  goals TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT 'friendly and professional',
  language TEXT NOT NULL DEFAULT 'the same language the customer writes in',
  tier TEXT CHECK (tier IN ('smart','balanced','economy')),
  avatar_color TEXT NOT NULL DEFAULT '#6366f1',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  autonomy TEXT NOT NULL DEFAULT 'ask' CHECK (autonomy IN ('ask','auto')),
  monthly_budget_usd REAL,
  reports_to TEXT REFERENCES agents(id) ON DELETE SET NULL,
  is_manager INTEGER NOT NULL DEFAULT 0,
  can_delegate INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_agents_ws ON agents(workspace_id);

CREATE TABLE agent_app_access (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  allowed_actions_json TEXT,
  approval_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (approval_mode IN ('inherit','always','never')),
  created_at TEXT NOT NULL,
  UNIQUE (agent_id, connection_id)
);

CREATE TABLE agent_memory (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, key)
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','automation','delegation','chat','schedule')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting_approval','done','failed','cancelled')),
  result_text TEXT,
  result_json TEXT,
  error TEXT,
  parent_task_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  node_id TEXT,
  created_by_user TEXT,
  created_by_agent TEXT,
  context_json TEXT,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  pending_json TEXT,
  output_format TEXT NOT NULL DEFAULT 'text' CHECK (output_format IN ('text','json')),
  json_schema TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX idx_tasks_ws_status ON tasks(workspace_id, status);
CREATE INDEX idx_tasks_agent ON tasks(agent_id, created_at);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('user','agent','system')),
  text TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_chat_agent ON chat_messages(agent_id, user_id, created_at);

/* ------------------------------ knowledge base ----------------------------- */
CREATE TABLE knowledge_docs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('text','upload','url')),
  source_url TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  embedded INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_kdocs_ws ON knowledge_docs(workspace_id);

CREATE TABLE knowledge_chunks (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES knowledge_docs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT
);
CREATE INDEX idx_kchunks_doc ON knowledge_chunks(doc_id);
CREATE INDEX idx_kchunks_ws ON knowledge_chunks(workspace_id);

CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  text,
  chunk_id UNINDEXED,
  doc_id UNINDEXED,
  workspace_id UNINDEXED,
  tokenize = 'porter unicode61'
);

/* ------------------------------- automations ------------------------------- */
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused')),
  graph_json TEXT NOT NULL,
  trigger_type TEXT,
  trigger_config_json TEXT NOT NULL DEFAULT '{}',
  webhook_token TEXT UNIQUE,
  webhook_secret_enc TEXT,
  next_run_at TEXT,
  last_run_at TEXT,
  template_key TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_automations_ws ON automations(workspace_id);
CREATE INDEX idx_automations_due ON automations(status, next_run_at);

CREATE TABLE automation_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','succeeded','failed','cancelled')),
  mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live','test')),
  trigger_type TEXT NOT NULL,
  trigger_json TEXT NOT NULL DEFAULT '{}',
  graph_json TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT,
  error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (automation_id, dedupe_key)
);
CREATE INDEX idx_runs_ws ON automation_runs(workspace_id, created_at);
CREATE INDEX idx_runs_automation ON automation_runs(automation_id, created_at);

CREATE TABLE run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  node_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','waiting','skipped')),
  attempt INTEGER NOT NULL DEFAULT 1,
  input_json TEXT,
  output_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_steps_run ON run_steps(run_id, started_at);

/* --------------------------------- inbox ---------------------------------- */
CREATE TABLE contacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  handle TEXT,
  name TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, channel, external_id)
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  external_thread_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  handler TEXT NOT NULL DEFAULT 'ai' CHECK (handler IN ('ai','human')),
  last_message_at TEXT NOT NULL,
  last_inbound_at TEXT,
  last_preview TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, channel, external_thread_id)
);
CREATE INDEX idx_conv_ws ON conversations(workspace_id, last_message_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  sender TEXT NOT NULL CHECK (sender IN ('customer','agent','human','external')),
  agent_id TEXT,
  external_id TEXT,
  text TEXT NOT NULL,
  attachments_json TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','sent','failed','pending_approval')),
  error TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_messages_conv ON messages(conversation_id, created_at);
CREATE UNIQUE INDEX idx_messages_external ON messages(conversation_id, external_id) WHERE external_id IS NOT NULL;

/* -------------------------------- approvals -------------------------------- */
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('action','gate')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  title TEXT NOT NULL,
  summary TEXT,
  agent_id TEXT,
  task_id TEXT,
  run_id TEXT,
  node_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT
);
CREATE INDEX idx_approvals_ws ON approvals(workspace_id, status, created_at);

/* ---------------------------------- ops ----------------------------------- */
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  locked_by TEXT,
  locked_at TEXT,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_jobs_ready ON jobs(status, run_at);

CREATE TABLE usage_ledger (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT,
  task_id TEXT,
  run_id TEXT,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_usage_ws ON usage_ledger(workspace_id, created_at);
CREATE INDEX idx_usage_agent ON usage_ledger(agent_id, created_at);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_notifications_ws ON notifications(workspace_id, created_at);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  ok INTEGER NOT NULL,
  workspace_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_webhook_events ON webhook_events(provider, created_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','agent','system','webhook')),
  actor_id TEXT,
  actor_name TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail_json TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_ws ON audit_log(workspace_id, id);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`,
  },
  {
    id: 2,
    name: 'assistant',
    sql: `
CREATE TABLE assistant_conversations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  context_automation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_assistant_conv ON assistant_conversations(workspace_id, user_id, updated_at);

CREATE TABLE assistant_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('working','done','error')),
  steps_json TEXT,
  artifacts_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_assistant_msg ON assistant_messages(conversation_id, created_at);
`,
  },
  {
    id: 3,
    name: 'voice',
    sql: `
CREATE TABLE agent_voice (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  voice TEXT NOT NULL DEFAULT 'Kore',
  language_code TEXT,
  greeting TEXT NOT NULL DEFAULT '',
  max_minutes INTEGER NOT NULL DEFAULT 10,
  updated_at TEXT NOT NULL
);

CREATE TABLE voice_calls (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK (channel IN ('web','phone','whatsapp')),
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','in_progress','completed','failed','missed')),
  from_number TEXT,
  to_number TEXT,
  external_id TEXT,
  started_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  end_reason TEXT,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  notes_json TEXT NOT NULL DEFAULT '[]',
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_by TEXT
);
CREATE INDEX idx_voice_calls_ws ON voice_calls(workspace_id, started_at);
CREATE INDEX idx_voice_calls_ext ON voice_calls(external_id);
`,
  },
  {
    id: 4,
    name: 'people_and_priority',
    sql: `
CREATE TABLE people (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT,
  email TEXT,
  notes TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  vip INTEGER NOT NULL DEFAULT 0,
  do_not_contact INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_people_ws ON people(workspace_id, updated_at);
CREATE INDEX idx_people_phone ON people(workspace_id, phone);

ALTER TABLE contacts ADD COLUMN person_id TEXT REFERENCES people(id) ON DELETE SET NULL;
CREATE INDEX idx_contacts_person ON contacts(person_id);
ALTER TABLE voice_calls ADD COLUMN person_id TEXT REFERENCES people(id) ON DELETE SET NULL;

-- every existing contact becomes a person of its own (the app merges people later, by phone number or by hand)
INSERT INTO people (id, workspace_id, name, phone, created_at, updated_at)
  SELECT 'per_' || substr(id, 5), workspace_id, COALESCE(NULLIF(name, ''), handle, external_id),
         CASE WHEN channel = 'whatsapp' THEN external_id END, created_at, created_at FROM contacts;
UPDATE contacts SET person_id = 'per_' || substr(id, 5);

ALTER TABLE conversations ADD COLUMN priority INTEGER NOT NULL DEFAULT 1;
ALTER TABLE conversations ADD COLUMN sentiment TEXT NOT NULL DEFAULT 'neutral';
ALTER TABLE conversations ADD COLUMN priority_reason TEXT;
ALTER TABLE conversations ADD COLUMN waiting_since TEXT;
ALTER TABLE conversations ADD COLUMN sla_alerted_at TEXT;
CREATE INDEX idx_conv_waiting ON conversations(workspace_id, waiting_since);
`,
  },
  {
    id: 5,
    name: 'learning_and_drafts',
    sql: `
ALTER TABLE conversations ADD COLUMN escalated_at TEXT;
ALTER TABLE workspaces ADD COLUMN gaps_digest_at TEXT;

CREATE TABLE reply_drafts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  based_on_message_id TEXT,
  text TEXT NOT NULL,
  escalate INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_drafts_conv ON reply_drafts(conversation_id, created_at);

CREATE TABLE corrections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  customer_text TEXT NOT NULL,
  ai_text TEXT,
  human_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  lesson_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_corrections_ws ON corrections(workspace_id, created_at);

CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'suggested',
  source TEXT NOT NULL DEFAULT 'correction',
  correction_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_lessons_ws ON lessons(workspace_id, status);

CREATE TABLE knowledge_gaps (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  norm TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',
  reason TEXT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  last_conversation_id TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  answered_at TEXT
);
CREATE INDEX idx_gaps_ws ON knowledge_gaps(workspace_id, status, last_seen_at);
`,
  },
  {
    id: 6,
    name: 'followups_and_practice',
    sql: `
ALTER TABLE conversations ADD COLUMN followups_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN last_followup_at TEXT;

CREATE TABLE followups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  approval_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_followups_ws ON followups(workspace_id, created_at);

CREATE TABLE practice_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  scenario_id TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  reply TEXT NOT NULL,
  escalate INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_practice_agent ON practice_runs(agent_id, created_at);
`,
  },
  {
    id: 7,
    name: 'bookings',
    sql: `
CREATE TABLE bookings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  customer_email TEXT,
  service TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled','completed','no_show')),
  notes TEXT,
  booked_by TEXT NOT NULL DEFAULT 'team',
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  calendar_event_id TEXT,
  reminder_sent_at TEXT,
  reminder_result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_bookings_ws ON bookings(workspace_id, status, start_at);
CREATE INDEX idx_bookings_person ON bookings(person_id, start_at);
`,
  },
  {
    id: 8,
    name: 'voice_features',
    sql: `
ALTER TABLE voice_calls ADD COLUMN handoff_json TEXT;
ALTER TABLE voice_calls ADD COLUMN transferred_to TEXT;
ALTER TABLE voice_calls ADD COLUMN recap_json TEXT;
`,
  },
  {
    id: 9,
    name: 'phone_approvals',
    sql: `
CREATE TABLE phone_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  chat_name TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, user_id)
);
CREATE INDEX idx_phone_links_ws ON phone_links(workspace_id);

CREATE TABLE phone_link_codes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE tap_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tap_links_approval ON tap_links(approval_id);
`,
  },
  {
    id: 10,
    name: 'security',
    sql: `
ALTER TABLE users ADD COLUMN totp_secret_enc TEXT;
ALTER TABLE users ADD COLUMN totp_enabled_at TEXT;
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN password_changed_at TEXT;

CREATE TABLE recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_recovery_user ON recovery_codes(user_id);

-- Passed the password, still owes the second step. Only the hash of the token is kept; it lives five minutes.
CREATE TABLE login_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_login_challenges_user ON login_challenges(user_id);

-- Failed sign-ins, kept per account (by a hash of the email, so unknown emails behave the same) and per network address.
CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    id: 11,
    name: 'verified_email',
    sql: `
-- Set only when Google has vouched that the person owns the address. A password sign-up alone proves nothing about
-- the mailbox, so an account without this can be claimed by whoever proves the address through Google.
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
UPDATE users SET email_verified_at = created_at WHERE google_sub IS NOT NULL;
`,
  },
  {
    id: 12,
    name: 'manager_follows_workspace_tier',
    sql: `
-- The manager used to be fixed to the biggest model, which many keys cannot use. It now follows the workspace's own level.
UPDATE agents SET tier = NULL WHERE is_manager = 1 AND tier = 'smart';
`,
  },
  {
    id: 13,
    name: 'booking_share',
    sql: `
-- "Use on your website": a public booking page and a read-only feed. The tokens are capability links (long, random, and
-- replaceable at any time), kept in plain text because the owner must be able to see them again to copy them.
CREATE TABLE booking_share (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  page_token TEXT NOT NULL UNIQUE,
  feed_key TEXT NOT NULL UNIQUE,
  embed_origins_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    id: 14,
    name: 'media_files',
    sql: `
-- Files made inside AgentHive (an AI-generated video, say), kept for a few days so a later step can publish them.
-- The bytes live on SQLite's disk or Supabase Storage; the row says whose they are and when they can be deleted.
CREATE TABLE media_files (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  file TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_media_ws ON media_files(workspace_id, kind, created_at);
`,
  },
  {
    id: 15,
    name: 'engineer_and_dev_access',
    sql: `
-- The AI Engineer: a chat where a developer describes what to build and a team of AI roles (analyst, architect,
-- developer, tester, reviewer) works through it as durable queue jobs. A session is one conversation; its state is
-- saved after every step, so a restart resumes where it stopped.
CREATE TABLE engineer_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',     -- running | awaiting_answer | done | failed | cancelled
  stage TEXT NOT NULL DEFAULT 'clarify',      -- clarify | plan | code | review | fix | done
  step_seq INTEGER NOT NULL DEFAULT 0,        -- bumped after every finished step; a repeated job with an old number does nothing
  turn INTEGER NOT NULL DEFAULT 1,
  state_json TEXT NOT NULL DEFAULT '{}',
  context_json TEXT NOT NULL DEFAULT '{}',    -- what the editor shared: project tree, a few open files
  source TEXT NOT NULL DEFAULT 'web',         -- web | vscode
  llm_calls INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_eng_sessions_ws ON engineer_sessions(workspace_id, updated_at);

CREATE TABLE engineer_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES engineer_sessions(id) ON DELETE CASCADE,
  turn INTEGER NOT NULL DEFAULT 1,
  agent TEXT NOT NULL,                        -- You | Analyst | Architect | Developer | Tester | Reviewer | System
  kind TEXT NOT NULL,                         -- user | status | thinking | message | question | plan | file | review | done | error
  text TEXT NOT NULL DEFAULT '',
  data_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_eng_events_session ON engineer_events(session_id, id);

-- Files the AI proposed. They only ever live here: AgentHive does not run them, and the editor writes them to disk
-- only after the developer has looked at the difference and said yes.
CREATE TABLE engineer_files (
  session_id TEXT NOT NULL REFERENCES engineer_sessions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  purpose TEXT,
  kind TEXT NOT NULL DEFAULT 'source',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, path)
);

-- Personal access tokens for tools that are not the website (the VS Code extension). Only a hash is stored. A token
-- belongs to one person and one workspace, and can only reach the AI Engineer and read-only views of the team's work.
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT 'vscode',
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_api_tokens_user ON api_tokens(workspace_id, user_id);

-- "Connect this tool to my account" without typing a password into it: the tool shows a short code, the person
-- approves that code on the website while signed in, and the tool then collects its token exactly once.
CREATE TABLE device_codes (
  id TEXT PRIMARY KEY,
  device_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,
  client TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending | approved | denied | collected
  user_id TEXT,
  workspace_id TEXT,
  token_id TEXT,
  token_enc TEXT,
  last_polled_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`,
  },
  {
    id: 16,
    name: 'ai_provider_usage',
    sql: `
ALTER TABLE usage_ledger ADD COLUMN provider TEXT NOT NULL DEFAULT 'google';
ALTER TABLE usage_ledger ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 1;
`,
  },
  {
    id: 17,
    name: 'agent_ai_provider',
    sql: `
ALTER TABLE agents ADD COLUMN ai_provider TEXT NULL;
`,
  },
  {
    id: 18,
    name: 'ai_model_selection',
    sql: `
ALTER TABLE agents ADD COLUMN ai_model TEXT NULL;
ALTER TABLE assistant_conversations ADD COLUMN ai_provider TEXT NULL;
ALTER TABLE assistant_conversations ADD COLUMN ai_model TEXT NULL;
ALTER TABLE engineer_sessions ADD COLUMN ai_provider TEXT NULL;
ALTER TABLE engineer_sessions ADD COLUMN ai_model TEXT NULL;
`,
  },
  {
    id: 19,
    name: 'india_dpdp_compliance',
    sql: `
CREATE TABLE consent_records (
  id TEXT PRIMARY KEY,
  visitor_id TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  notice_version TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  purposes_json TEXT NOT NULL,
  source TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  ip_hash TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_consent_visitor ON consent_records(visitor_id, created_at);
CREATE INDEX idx_consent_user ON consent_records(user_id, created_at);

CREATE TABLE dpdp_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_type TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolution_note TEXT,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX idx_dpdp_requests_user ON dpdp_requests(user_id, created_at);

CREATE TABLE grievance_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'acknowledged',
  resolution_note TEXT,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX idx_grievance_user ON grievance_tickets(user_id, created_at);
`,
  },
  {
    id: 20,
    name: 'workspace_external_ai_keys',
    sql: `
CREATE TABLE workspace_ai_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  default_model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_workspace_ai_keys_ws ON workspace_ai_keys(workspace_id);
`,
  },
  {
    id: 21,
    name: 'engineer_profiles_and_specialties',
    sql: `
CREATE TABLE engineer_profiles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  specialty TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  stack TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  avatar_color TEXT NOT NULL DEFAULT '#0E8A6B',
  ai_provider TEXT,
  ai_model TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_eng_profiles_ws ON engineer_profiles(workspace_id, updated_at);
ALTER TABLE engineer_sessions ADD COLUMN profile_id TEXT NULL;
ALTER TABLE engineer_sessions ADD COLUMN profile_name TEXT NULL;
`,
  },
  {
    id: 22,
    name: 'prepaid_ai_credits',
    sql: `
CREATE TABLE credit_wallets (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE credit_transactions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('topup','usage')),
  amount_paise INTEGER NOT NULL,
  balance_paise INTEGER NOT NULL CHECK (balance_paise >= 0),
  reference_id TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_credit_transactions_ws ON credit_transactions(workspace_id, created_at);
CREATE TABLE credit_topups (
  order_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('created','paid')),
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE INDEX idx_credit_topups_ws ON credit_topups(workspace_id, created_at);
`,
  },
  {
    id: 23,
    name: 'repair_prepaid_ai_credit_tables',
    sql: `
CREATE TABLE IF NOT EXISTS credit_wallets (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS credit_transactions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('topup','usage')),
  amount_paise INTEGER NOT NULL,
  balance_paise INTEGER NOT NULL CHECK (balance_paise >= 0),
  reference_id TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_transactions_ws ON credit_transactions(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS credit_topups (
  order_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('created','paid')),
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_credit_topups_ws ON credit_topups(workspace_id, created_at);
`,
  },
  {
    id: 24,
    name: 'repair_legacy_credit_transactions_schema',
    sql: '',
    run(db) {
      ensureTableColumns(db, 'credit_wallets', ['workspace_id', 'balance_paise', 'updated_at'], CREDIT_WALLETS_SQL);
      ensureTableColumns(
        db,
        'credit_transactions',
        ['id', 'workspace_id', 'type', 'amount_paise', 'balance_paise', 'reference_id', 'description', 'created_at'],
        CREDIT_TRANSACTIONS_SQL,
      );
      ensureTableColumns(
        db,
        'credit_topups',
        ['order_id', 'workspace_id', 'user_id', 'amount_paise', 'payment_id', 'status', 'created_at', 'paid_at'],
        CREDIT_TOPUPS_SQL,
      );
      db.exec('DROP TABLE IF EXISTS credit_orders');
      if (tableColumns(db, 'workspaces').has('credit_balance_usd')) {
        db.exec('ALTER TABLE workspaces DROP COLUMN credit_balance_usd');
      }
    },
  },
  {
    id: 25,
    name: 'auth_email_phone_otp',
    sql: `
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN phone_verified_at TEXT;
ALTER TABLE users ADD COLUMN phone_verification_required INTEGER NOT NULL DEFAULT 0;
CREATE TABLE auth_otp_challenges (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup','phone_setup','password_change')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  email_code_hash TEXT NOT NULL,
  phone_code_hash TEXT NOT NULL,
  email_attempts INTEGER NOT NULL DEFAULT 0,
  phone_attempts INTEGER NOT NULL DEFAULT 0,
  email_verified_at TEXT,
  phone_verified_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX idx_auth_otp_user ON auth_otp_challenges(user_id, purpose, created_at);
CREATE INDEX idx_auth_otp_expiry ON auth_otp_challenges(expires_at);
CREATE TABLE auth_otp_send_limits (
  destination_hash TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  sends INTEGER NOT NULL
);
`,
  },
  {
    id: 26,
    name: 'auth_otp_resend_cooldown',
    sql: `
ALTER TABLE auth_otp_send_limits ADD COLUMN last_sent_at TEXT;
`,
  },
  {
    id: 27,
    name: 'conversation_routing_note',
    sql: `
-- Why the AI did or did not answer the latest customer message, in plain words, shown in the Inbox.
ALTER TABLE conversations ADD COLUMN routing_note TEXT;
ALTER TABLE conversations ADD COLUMN routing_at TEXT;
`,
  },
  {
    id: 28,
    name: 'auth_otp_password_reset_purpose',
    // The table only accepted three purposes. "Forgot password" is a fourth.
    sql: '',
    run(db) {
      const purposes = "'signup','phone_setup','password_change','password_reset'";
      if (db.kind === 'postgres') {
        db.exec('ALTER TABLE auth_otp_challenges DROP CONSTRAINT IF EXISTS auth_otp_challenges_purpose_check');
        db.exec(`ALTER TABLE auth_otp_challenges ADD CONSTRAINT auth_otp_challenges_purpose_check CHECK (purpose IN (${purposes}))`);
        return;
      }
      // SQLite cannot change a CHECK in place: build the table again and keep every row, so nobody in the middle of a
      // sign-up or a password change has to ask for a new code because of an upgrade.
      db.exec(`
ALTER TABLE auth_otp_challenges RENAME TO auth_otp_challenges_old;
DROP INDEX IF EXISTS idx_auth_otp_user;
DROP INDEX IF EXISTS idx_auth_otp_expiry;
CREATE TABLE auth_otp_challenges (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN (${purposes})),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  email_code_hash TEXT NOT NULL,
  phone_code_hash TEXT NOT NULL,
  email_attempts INTEGER NOT NULL DEFAULT 0,
  phone_attempts INTEGER NOT NULL DEFAULT 0,
  email_verified_at TEXT,
  phone_verified_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
INSERT INTO auth_otp_challenges (id, purpose, user_id, email, phone, email_code_hash, phone_code_hash, email_attempts, phone_attempts, email_verified_at, phone_verified_at, created_at, expires_at, consumed_at)
  SELECT id, purpose, user_id, email, phone, email_code_hash, phone_code_hash, email_attempts, phone_attempts, email_verified_at, phone_verified_at, created_at, expires_at, consumed_at FROM auth_otp_challenges_old;
DROP TABLE auth_otp_challenges_old;
CREATE INDEX idx_auth_otp_user ON auth_otp_challenges(user_id, purpose, created_at);
CREATE INDEX idx_auth_otp_expiry ON auth_otp_challenges(expires_at);
`);
    },
  },
];
