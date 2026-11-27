import type { Config, Endpoints } from '../config.ts';
import type { Fetcher } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import type { PlatformKey, PlatformSettings } from '../services/settings.ts';

/** read = harmless lookups; write = changes data inside the connected app; external = sends/publishes/spends outside. */
export type Risk = 'read' | 'write' | 'external';

export type JsonSchema = Record<string, any>;

export interface Credentials {
  accessToken: string;
  refreshToken?: string;
  /** ISO time at which accessToken stops working */
  expiresAt?: string;
  /** Additional provider secrets (app secret, phone number id, shop domain, ...) */
  extra?: Record<string, string>;
}

export interface AccountInfo {
  id: string;
  name: string;
  meta?: Record<string, unknown>;
}

export interface ConnectionRef {
  id: string;
  workspaceId: string;
  provider: string;
  accountId: string;
  accountName: string;
  meta: Record<string, any>;
}

export interface ConnectorEnv {
  fetch: Fetcher;
  config: Config;
  endpoints: Endpoints;
  settings: PlatformSettings;
  log: Logger;
  /** Public base URL of this server (no trailing slash) if known. */
  publicUrl?: string;
}

/** Files made inside AgentHive (for example a generated video). Refer to one as `media:<id>`. */
export interface MediaAccess {
  read(ref: string): Promise<{ bytes: Buffer; mime: string } | null>;
}

export interface ActionContext extends ConnectorEnv {
  /** Files made earlier in the same workspace, when the server provides them. */
  media?: MediaAccess;
  connection: ConnectionRef;
  credentials: Credentials;
  /** Persist rotated credentials / mutated meta */
  saveMeta(patch: Record<string, unknown>): void;
}

export interface ActionDef {
  key: string;
  title: string;
  description: string;
  risk: Risk;
  params: JsonSchema;
  run(ctx: ActionContext, params: Record<string, any>): Promise<unknown>;
  /** Human-readable summary shown on approvals */
  summarize?(params: Record<string, any>): string;
}

export interface TriggerDef {
  key: string;
  title: string;
  description: string;
  /** Fields available as {{ trigger.<field> }} */
  fields: { name: string; description: string }[];
}

export interface TokenField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
  /** Keep visible in the main Connect form instead of hiding inside "More options". */
  prominent?: boolean;
  help?: string;
}

export interface OAuthDef {
  /** Which platform credential family powers this ("google", "meta", "slack", ...) */
  family: string;
  platformKeys: { id: PlatformKey; secret: PlatformKey };
  scopes: string[];
  buildAuthUrl(args: { env: ConnectorEnv; clientId: string; redirectUri: string; state: string; challenge?: string; scopes: string[] }): string;
  exchange(args: {
    env: ConnectorEnv;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
    verifier?: string;
  }): Promise<{ credentials: Credentials; account: AccountInfo }>;
  refresh?(args: { env: ConnectorEnv; clientId: string; clientSecret: string; credentials: Credentials }): Promise<Credentials>;
  pkce?: boolean;
}

/** A callout shown above the steps: a requirement, a warning or an answer to a question people ask. */
export interface GuideNote {
  tone: 'info' | 'signal' | 'ok';
  title: string;
  body: string;
}

export interface TokenDef {
  fields: TokenField[];
  /** Numbered steps. `**bold**` is allowed. */
  instructions: string[];
  /** Callouts shown before the steps ("You need a professional account", "Private accounts"). */
  notes?: GuideNote[];
  /** "If something goes wrong" entries shown after the form. */
  troubleshooting?: { problem: string; fix: string }[];
  helpUrl?: string;
  verify(env: ConnectorEnv, input: Record<string, string>): Promise<{ credentials: Credentials; account: AccountInfo }>;
}

export interface InboundEvent {
  /** 'message' = direct message in a chat channel; others are app specific */
  kind: string;
  externalId: string;
  threadId?: string;
  sender?: { id: string; handle?: string; name?: string };
  text?: string;
  receivedAt: string;
  payload: Record<string, unknown>;
}

/** One line of a connection check, shown to the person as a ✓ / ! / ✗ with what to do about it. */
export interface CheckStep {
  key: string;
  title: string;
  status: 'ok' | 'info' | 'warn' | 'fail';
  detail: string;
  /** What to do, in plain words (only when status is warn or fail). */
  fix?: string;
}

export interface ConnectorDef {
  key: string;
  name: string;
  category: 'Messaging' | 'Voice' | 'Google Workspace' | 'Commerce' | 'Developer' | 'Productivity' | 'Social & video';
  description: string;
  color: string;
  /** lucide-react icon name used by the UI */
  icon: string;
  oauth?: OAuthDef;
  token?: TokenDef;
  actions: ActionDef[];
  triggers: TriggerDef[];
  /** true when this connector delivers customer conversations to the Inbox */
  channel?: boolean;
  /** For apps without OAuth whose short-lived session must be renewed (e.g. Bluesky). Returns fresh credentials or throws. */
  renewSession?(args: { env: ConnectorEnv; credentials: Credentials }): Promise<Credentials>;
  onConnect?(ctx: ActionContext): Promise<{ meta?: Record<string, unknown>; notice?: string } | void>;
  onDisconnect?(ctx: ActionContext): Promise<void>;
  /** Deep health check used by "Test the connection". Each step says what was checked and what to do if it is not fine. */
  diagnose?(ctx: ActionContext): Promise<CheckStep[]>;
  /** Pull-based inbound events (used when webhooks are not available). */
  poll?: {
    intervalSec: number;
    when?(ctx: ActionContext): boolean;
    run(ctx: ActionContext, cursor: string | undefined): Promise<{ events: InboundEvent[]; cursor?: string }>;
  };
}

/* ------------------------------ schema helpers ------------------------------ */
export const S = {
  string: (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', description, ...extra }),
  number: (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'number', description, ...extra }),
  integer: (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'integer', description, ...extra }),
  boolean: (description: string): JsonSchema => ({ type: 'boolean', description }),
  enum: (values: string[], description: string): JsonSchema => ({ type: 'string', enum: values, description }),
  array: (items: JsonSchema, description: string): JsonSchema => ({ type: 'array', items, description }),
  object: (properties: Record<string, JsonSchema>, required: string[] = [], description?: string): JsonSchema => ({
    type: 'object',
    properties,
    required,
    ...(description ? { description } : {}),
  }),
};

/** Minimal runtime validation of tool arguments against our schema subset. Returns an error string or null. */
export function validateParams(schema: JsonSchema, params: unknown): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return 'Arguments must be an object.';
  const p = params as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (p[key] === undefined || p[key] === null || p[key] === '') return `Missing required field "${key}".`;
  }
  for (const [key, def] of Object.entries<JsonSchema>(schema.properties ?? {})) {
    const v = p[key];
    if (v === undefined || v === null) continue;
    switch (def.type) {
      case 'string':
        if (typeof v !== 'string') return `Field "${key}" must be text.`;
        if (def.enum && !def.enum.includes(v)) return `Field "${key}" must be one of: ${def.enum.join(', ')}.`;
        break;
      case 'number':
      case 'integer':
        if (typeof v !== 'number' || Number.isNaN(v)) return `Field "${key}" must be a number.`;
        break;
      case 'boolean':
        if (typeof v !== 'boolean') return `Field "${key}" must be true or false.`;
        break;
      case 'array':
        if (!Array.isArray(v)) return `Field "${key}" must be a list.`;
        break;
      case 'object':
        if (typeof v !== 'object' || Array.isArray(v)) return `Field "${key}" must be an object.`;
        break;
    }
  }
  return null;
}

/** Coerce string inputs coming from automation templates into the types the schema expects. */
export function coerceParams(schema: JsonSchema, params: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...params };
  for (const [key, def] of Object.entries<JsonSchema>(schema.properties ?? {})) {
    const v = out[key];
    if (typeof v !== 'string') continue;
    if (def.type === 'number' || def.type === 'integer') {
      const n = Number(v);
      if (v.trim() !== '' && Number.isFinite(n)) out[key] = n;
    } else if (def.type === 'boolean') {
      if (v === 'true') out[key] = true;
      else if (v === 'false') out[key] = false;
    } else if (def.type === 'array' || def.type === 'object') {
      try {
        out[key] = JSON.parse(v);
      } catch {
        /* leave as is; validation will report it */
      }
    }
  }
  return out;
}

export const clip = (s: unknown, n: number) => {
  const t = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
