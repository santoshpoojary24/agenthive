import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : v === true || v === 'true' || v === '1'));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  /** Public base URL (used for OAuth redirects and webhook URLs). e.g. https://app.example.com */
  APP_URL: z.string().url().optional(),
  DATA_DIR: z.string().default('./data'),
  SUPABASE_DB_URL: z.string().url().optional(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_STORAGE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/).default('agenthive-media'),
  /** Master key used to encrypt stored credentials. Required (32+ chars) in production. */
  APP_SECRET: z.string().optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  ALLOW_SIGNUP: bool(true),
  TRUST_PROXY: bool(false),
  /** Allow the HTTP node / URL import to reach private network addresses (off by default: SSRF protection). */
  ALLOW_PRIVATE_NETWORK_REQUESTS: bool(false),
  COOKIE_SECURE: z.string().optional(),
  /** New accounts allowed per hour from one IP address. */
  SIGNUP_RATE_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(20),
  LOGIN_RATE_PER_15_MIN: z.coerce.number().int().min(1).max(100000).default(20),
  TWO_FACTOR_RATE_PER_15_MIN: z.coerce.number().int().min(1).max(100000).default(15),
  OTP_SEND_RATE_PER_15_MIN: z.coerce.number().int().min(1).max(100000).default(10),
  /** Code checks (sign-up, password change, forgot password) allowed per 15 minutes from one IP address. */
  OTP_VERIFY_RATE_PER_15_MIN: z.coerce.number().int().min(1).max(100000).default(30),
  /** Booking requests allowed per hour from one address on the public booking page (the "Use on your website" feature). */
  PUBLIC_BOOKING_RATE_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(10),

  GEMINI_API_KEY: z.string().optional(),
  GOOGLE_KEY: z.string().optional(),
  AGNES_KEY: z.string().optional(),
  BLAZE_KEY: z.string().optional(),
  COHERE_KEY: z.string().optional(),
  NVIDIA_KEY: z.string().optional(),
  OPENROUTER_KEY: z.string().optional(),
  REQUESTY_KEY: z.string().optional(),
  XKIRO_KEY: z.string().optional(),
  AI_PROVIDER_ORDER: z.string().default('google,openrouter,nvidia,cohere,requesty,agnes,blaze,xkiro'),
  AGNES_MODEL: z.string().default('agnes-2.0-flash'),
  AGNES_MODEL_SMART: z.string().optional(),
  AGNES_MODEL_BALANCED: z.string().optional(),
  AGNES_MODEL_ECONOMY: z.string().optional(),
  BLAZE_MODEL: z.string().default('free/deepseek-v4.1-flash-temp'),
  BLAZE_MODEL_SMART: z.string().optional(),
  BLAZE_MODEL_BALANCED: z.string().optional(),
  BLAZE_MODEL_ECONOMY: z.string().optional(),
  COHERE_MODEL: z.string().default('command-a-03-2025'),
  COHERE_MODEL_SMART: z.string().optional(),
  COHERE_MODEL_BALANCED: z.string().optional(),
  COHERE_MODEL_ECONOMY: z.string().optional(),
  NVIDIA_MODEL: z.string().default('nvidia/nemotron-3-ultra-550b-a55b'),
  NVIDIA_MODEL_SMART: z.string().optional(),
  NVIDIA_MODEL_BALANCED: z.string().optional(),
  NVIDIA_MODEL_ECONOMY: z.string().optional(),
  OPENROUTER_MODEL: z.string().default('openrouter/auto'),
  OPENROUTER_MODEL_SMART: z.string().optional(),
  OPENROUTER_MODEL_BALANCED: z.string().optional(),
  OPENROUTER_MODEL_ECONOMY: z.string().optional(),
  REQUESTY_MODEL: z.string().default('vertex/gemini-4-neon'),
  REQUESTY_MODEL_SMART: z.string().optional(),
  REQUESTY_MODEL_BALANCED: z.string().optional(),
  REQUESTY_MODEL_ECONOMY: z.string().optional(),
  XKIRO_MODEL: z.string().default('mistralai/mistral-medium-3.5'),
  XKIRO_MODEL_SMART: z.string().optional(),
  XKIRO_MODEL_BALANCED: z.string().optional(),
  XKIRO_MODEL_ECONOMY: z.string().optional(),
  // Explicit model IDs (Google's docs, Nov 2026). The -latest aliases are not documented any more, so they are not relied on.
  // Smart = Gemini 4 Argon, which Google sells on paid plans only: a free key falls back to the next model by itself.
  GEMINI_MODEL_SMART: z.string().default('gemini-4-argon'),
  GEMINI_MODEL_BALANCED: z.string().default('gemini-3.8-flash'),
  GEMINI_MODEL_ECONOMY: z.string().default('gemini-3.5-flash-lite'),
  // Tried after the three above when a model is out of quota or overloaded: they have their own allowance.
  GEMINI_FALLBACK_MODELS: z.string().default('gemini-3.6-flash,gemini-3.1-flash-lite,gemini-2.5-flash,gemini-2.5-flash-lite'),
  GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  GEMINI_LIVE_MODEL: z.string().default('gemini-3.8-live'),
  GEMINI_VIDEO_MODEL: z.string().default('gemini-omni-1.1-flash'),
  /** Most AI videos one workspace may make per day: video is the most expensive thing the AI does. */
  VIDEO_MAX_PER_DAY: z.coerce.number().int().min(0).max(500).default(5),
  GEMINI_LIVE_URL: z.string().default('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'),

  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  RUN_TIMEOUT_SECONDS: z.coerce.number().int().min(10).default(600),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(40).default(12),

  LEGAL_ENTITY_NAME: z.string().default('AgentHive'),
  LEGAL_ENTITY_ADDRESS: z.string().default('India (Online SaaS Workspace Platform)'),
  GRIEVANCE_OFFICER_NAME: z.string().default('Data Protection & Grievance Officer'),
  GRIEVANCE_OFFICER_EMAIL: z.string().default('grievance@agenthive.app'),
  GRIEVANCE_RESPONSE_DAYS: z.coerce.number().int().min(1).max(30).default(15),

  // Optional platform-level OAuth apps / webhook secrets (can also be entered in Settings → Server)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  META_LOGIN_CONFIG_ID: z.string().optional(),
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  NOTION_CLIENT_ID: z.string().optional(),
  NOTION_CLIENT_SECRET: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  BREVO_API_KEY: z.string().optional(),
  BREVO_SMTP_KEY: z.string().optional(),
  BREVO_SMTP_LOGIN: z.string().optional(),
  BREVO_SMTP_HOST: z.string().default('smtp-relay.brevo.com'),
  BREVO_SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  BREVO_MCP_KEY: z.string().optional(),
  BREVO_SENDER_EMAIL: z.string().optional(),
  BREVO_SENDER_NAME: z.string().default('AgentHive'),
  BREVO_SMS_SENDER: z.string().default('AgentHive'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  AI_CREDIT_INR_PER_USD: z.coerce.number().finite().positive().max(100000).default(90),
});

/** Upstream API base URLs. Overridable so tests (and proxies) can redirect traffic. */
export const DEFAULT_ENDPOINTS = {
  gemini: 'https://generativelanguage.googleapis.com',
  instagramGraph: 'https://graph.instagram.com',
  instagramApi: 'https://api.instagram.com',
  instagramAuth: 'https://www.instagram.com/oauth/authorize',
  facebookGraph: 'https://graph.facebook.com',
  facebookAuth: 'https://www.facebook.com/dialog/oauth',
  googleAuth: 'https://accounts.google.com/o/oauth2/v2/auth',
  googleToken: 'https://oauth2.googleapis.com/token',
  googleUserinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
  gmail: 'https://gmail.googleapis.com',
  googleSheets: 'https://sheets.googleapis.com',
  googleDrive: 'https://www.googleapis.com',
  googleCalendar: 'https://www.googleapis.com',
  slackAuth: 'https://slack.com/oauth/v2/authorize',
  slackApi: 'https://slack.com/api',
  githubAuth: 'https://github.com/login/oauth/authorize',
  githubToken: 'https://github.com/login/oauth/access_token',
  githubApi: 'https://api.github.com',
  notionAuth: 'https://api.notion.com/v1/oauth/authorize',
  notionApi: 'https://api.notion.com',
  telegramApi: 'https://api.telegram.org',
  razorpayApi: 'https://api.razorpay.com',
  twilioApi: 'https://api.twilio.com',
  youtubeApi: 'https://www.googleapis.com',
  blueskyApi: 'https://bsky.social',
  discordApi: 'https://discord.com',
  resendApi: 'https://api.resend.com',
  brevoApi: 'https://api.brevo.com/v3',
  brevoMcp: 'https://mcp.brevo.com/v1/brevo/mcp',
  googleRevoke: 'https://oauth2.googleapis.com/revoke',
} as const;
export type Endpoints = Record<keyof typeof DEFAULT_ENDPOINTS, string>;

/** Decodes Brevo's base64 MCP token (`{"api_key":"xkeysib-..."}`) into a REST API key if valid. */
export function decodeBrevoMcpApiKey(mcpKey?: string): string | undefined {
  const trimmed = mcpKey?.trim();
  if (!trimmed) return undefined;
  try {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { api_key?: unknown }).api_key === 'string') {
      const apiKey = (parsed as { api_key: string }).api_key.trim();
      return apiKey || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export type AiProviderId = 'google' | 'agnes' | 'blaze' | 'cohere' | 'nvidia' | 'openrouter' | 'requesty' | 'xkiro';

export interface AiProviderConfig {
  id: AiProviderId;
  name: string;
  apiKey?: string;
  baseUrl: string;
  model: string;
  models: { smart: string; balanced: string; economy: string };
  dashboardUrl: string;
  quotaEndpoint?: 'openrouter' | 'xkiro';
}

const thinkingModels = (model: string, smart?: string, balanced?: string, economy?: string) => ({
  model: balanced || model,
  models: { smart: smart || model, balanced: balanced || model, economy: economy || model },
});

export type Config = {
  env: 'development' | 'production' | 'test';
  port: number;
  host: string;
  appUrl?: string;
  dataDir: string;
  dbPath: string;
  supabaseDatabaseUrl?: string;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseStorageBucket: string;
  appSecret: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  sessionTtlDays: number;
  allowSignup: boolean;
  trustProxy: boolean;
  allowPrivateNetwork: boolean;
  cookieSecure: boolean;
  signupRatePerHour: number;
  loginRatePer15Min: number;
  twoFactorRatePer15Min: number;
  otpSendRatePer15Min: number;
  otpVerifyRatePer15Min: number;
  publicBookingRatePerHour: number;
  videoMaxPerDay: number;
  gemini: {
    apiKey?: string;
    models: { smart: string; balanced: string; economy: string };
    fallbackModels: string[];
    embeddingModel: string;
    /** Real-time voice model and WebSocket address (the address is only changed in tests). */
    liveModel: string;
    /** Text-to-video model (Gemini Omni). */
    videoModel: string;
    liveUrl: string;
  };
  aiProviders: {
    order: AiProviderId[];
    providers: AiProviderConfig[];
  };
  workerConcurrency: number;
  runTimeoutSeconds: number;
  agentMaxSteps: number;
  legal: {
    entityName: string;
    entityAddress: string;
    grievanceOfficerName: string;
    grievanceOfficerEmail: string;
    grievanceResponseDays: number;
  };
  email?: {
    resendApiKey?: string;
    from?: string;
  };
  brevo?: {
    apiKey?: string;
    smtpKey?: string;
    smtpLogin?: string;
    smtpHost?: string;
    smtpPort?: number;
    mcpKey?: string;
    senderEmail?: string;
    senderName?: string;
    smsSender?: string;
  };
  razorpay: {
    keyId?: string;
    keySecret?: string;
    inrPerUsd: number;
  };
  platform: Record<string, string | undefined>;
  endpoints: Endpoints;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${msg}`);
  }
  const e = parsed.data;
  const providerIds: AiProviderId[] = ['google', 'agnes', 'blaze', 'cohere', 'nvidia', 'openrouter', 'requesty', 'xkiro'];
  const aiProviderOrder = e.AI_PROVIDER_ORDER.split(',').map((id) => id.trim()).filter(Boolean);
  if (!aiProviderOrder.length || aiProviderOrder.some((id) => !providerIds.includes(id as AiProviderId)) || new Set(aiProviderOrder).size !== aiProviderOrder.length) {
    throw new Error(`AI_PROVIDER_ORDER must contain unique provider IDs from: ${providerIds.join(', ')}.`);
  }
  if (e.SUPABASE_DB_URL && (!e.SUPABASE_URL || !e.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when SUPABASE_DB_URL is configured.');
  }
  if (Boolean(e.RAZORPAY_KEY_ID) !== Boolean(e.RAZORPAY_KEY_SECRET)) {
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured together.');
  }
  if (e.RAZORPAY_KEY_ID && !/^rzp_test_[A-Za-z0-9]+$/.test(e.RAZORPAY_KEY_ID)) {
    throw new Error('Only Razorpay test-mode keys (rzp_test_...) are supported for wallet top-ups.');
  }
  if (!e.SUPABASE_DB_URL && (e.SUPABASE_URL || e.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('SUPABASE_DB_URL is required to enable Supabase persistence.');
  }
  const dataDir = path.resolve(overrides.dataDir ?? e.DATA_DIR);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700); // the database, backups and the dev secret live here: nobody else on the machine needs to look
  } catch {
    /* not every file system supports modes */
  }

  let appSecret = overrides.appSecret ?? e.APP_SECRET;
  if (!appSecret) {
    if (e.NODE_ENV === 'production') {
      throw new Error('APP_SECRET is required in production (use a random string of 32+ characters, e.g. `openssl rand -base64 48`).');
    }
    // Development convenience: generate once and keep it next to the database.
    const secretFile = path.join(dataDir, '.app-secret');
    if (fs.existsSync(secretFile)) appSecret = fs.readFileSync(secretFile, 'utf8').trim();
    else {
      appSecret = crypto.randomBytes(48).toString('base64url');
      fs.writeFileSync(secretFile, appSecret, { mode: 0o600 });
    }
  }
  if (appSecret.length < 32) throw new Error('APP_SECRET must be at least 32 characters.');

  const appUrl = overrides.appUrl ?? e.APP_URL?.replace(/\/+$/, '');
  const googleApiKey = (e.GOOGLE_KEY || e.GEMINI_API_KEY) !== 'MY_GEMINI_API_KEY' ? e.GOOGLE_KEY || e.GEMINI_API_KEY : undefined;
  const providerModels = {
    agnes: thinkingModels(e.AGNES_MODEL, e.AGNES_MODEL_SMART, e.AGNES_MODEL_BALANCED, e.AGNES_MODEL_ECONOMY),
    blaze: thinkingModels(e.BLAZE_MODEL, e.BLAZE_MODEL_SMART, e.BLAZE_MODEL_BALANCED, e.BLAZE_MODEL_ECONOMY),
    cohere: thinkingModels(e.COHERE_MODEL, e.COHERE_MODEL_SMART, e.COHERE_MODEL_BALANCED, e.COHERE_MODEL_ECONOMY),
    nvidia: thinkingModels(e.NVIDIA_MODEL, e.NVIDIA_MODEL_SMART, e.NVIDIA_MODEL_BALANCED, e.NVIDIA_MODEL_ECONOMY),
    openrouter: thinkingModels(e.OPENROUTER_MODEL, e.OPENROUTER_MODEL_SMART, e.OPENROUTER_MODEL_BALANCED, e.OPENROUTER_MODEL_ECONOMY),
    requesty: thinkingModels(e.REQUESTY_MODEL, e.REQUESTY_MODEL_SMART, e.REQUESTY_MODEL_BALANCED, e.REQUESTY_MODEL_ECONOMY),
    xkiro: thinkingModels(e.XKIRO_MODEL, e.XKIRO_MODEL_SMART, e.XKIRO_MODEL_BALANCED, e.XKIRO_MODEL_ECONOMY),
  };
  const cookieSecure =
    overrides.cookieSecure ?? (e.COOKIE_SECURE !== undefined ? e.COOKIE_SECURE === 'true' : Boolean(appUrl?.startsWith('https://')));

  const base: Config = {
    env: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    appUrl,
    dataDir,
    dbPath: path.join(dataDir, 'agenthive.db'),
    supabaseDatabaseUrl: e.SUPABASE_DB_URL,
    supabaseUrl: e.SUPABASE_URL?.replace(/\/+$/, ''),
    supabaseServiceRoleKey: e.SUPABASE_SERVICE_ROLE_KEY,
    supabaseStorageBucket: e.SUPABASE_STORAGE_BUCKET,
    appSecret,
    logLevel: e.LOG_LEVEL,
    sessionTtlDays: e.SESSION_TTL_DAYS,
    allowSignup: e.ALLOW_SIGNUP,
    trustProxy: e.TRUST_PROXY,
    allowPrivateNetwork: e.ALLOW_PRIVATE_NETWORK_REQUESTS,
    cookieSecure,
    signupRatePerHour: e.SIGNUP_RATE_PER_HOUR,
    loginRatePer15Min: e.LOGIN_RATE_PER_15_MIN,
    twoFactorRatePer15Min: e.TWO_FACTOR_RATE_PER_15_MIN,
    otpSendRatePer15Min: e.OTP_SEND_RATE_PER_15_MIN,
    otpVerifyRatePer15Min: e.OTP_VERIFY_RATE_PER_15_MIN,
    publicBookingRatePerHour: e.PUBLIC_BOOKING_RATE_PER_HOUR,
    videoMaxPerDay: e.VIDEO_MAX_PER_DAY,
    gemini: {
      apiKey: googleApiKey,
      models: { smart: e.GEMINI_MODEL_SMART, balanced: e.GEMINI_MODEL_BALANCED, economy: e.GEMINI_MODEL_ECONOMY },
      fallbackModels: e.GEMINI_FALLBACK_MODELS.split(',').map((m) => m.trim()).filter(Boolean),
      embeddingModel: e.GEMINI_EMBEDDING_MODEL,
      liveModel: e.GEMINI_LIVE_MODEL,
      videoModel: e.GEMINI_VIDEO_MODEL,
      liveUrl: e.GEMINI_LIVE_URL,
    },
    aiProviders: {
      order: aiProviderOrder as AiProviderId[],
      providers: [
        { id: 'google', name: 'Google Gemini', apiKey: googleApiKey, baseUrl: 'https://generativelanguage.googleapis.com', model: e.GEMINI_MODEL_BALANCED, models: { smart: e.GEMINI_MODEL_SMART, balanced: e.GEMINI_MODEL_BALANCED, economy: e.GEMINI_MODEL_ECONOMY }, dashboardUrl: 'https://aistudio.google.com/rate-limit' },
        { id: 'agnes', name: 'Agnes AI', apiKey: e.AGNES_KEY || undefined, baseUrl: 'https://apihub.agnes-ai.com/v1', ...providerModels.agnes, dashboardUrl: 'https://platform.agnes-ai.com' },
        { id: 'blaze', name: 'BlazeAPI', apiKey: e.BLAZE_KEY || undefined, baseUrl: 'https://api.blazeapi.org/paid/v1', ...providerModels.blaze, dashboardUrl: 'https://blazeapi.org' },
        { id: 'cohere', name: 'Cohere', apiKey: e.COHERE_KEY || undefined, baseUrl: 'https://api.cohere.ai/compatibility/v1', ...providerModels.cohere, dashboardUrl: 'https://dashboard.cohere.com' },
        { id: 'nvidia', name: 'NVIDIA NIM', apiKey: e.NVIDIA_KEY || undefined, baseUrl: 'https://integrate.api.nvidia.com/v1', ...providerModels.nvidia, dashboardUrl: 'https://build.nvidia.com' },
        { id: 'openrouter', name: 'OpenRouter', apiKey: e.OPENROUTER_KEY || undefined, baseUrl: 'https://openrouter.ai/api/v1', ...providerModels.openrouter, dashboardUrl: 'https://openrouter.ai/settings/keys', quotaEndpoint: 'openrouter' },
        { id: 'requesty', name: 'Requesty', apiKey: e.REQUESTY_KEY || undefined, baseUrl: 'https://router.requesty.ai/v1', ...providerModels.requesty, dashboardUrl: 'https://requesty.ai' },
        { id: 'xkiro', name: 'xKiro', apiKey: e.XKIRO_KEY || undefined, baseUrl: 'https://api.xkiro.com/v1', ...providerModels.xkiro, dashboardUrl: 'https://xkiro.com', quotaEndpoint: 'xkiro' },
      ],
    },
    workerConcurrency: e.WORKER_CONCURRENCY,
    runTimeoutSeconds: e.RUN_TIMEOUT_SECONDS,
    agentMaxSteps: e.AGENT_MAX_STEPS,
    legal: {
      entityName: e.LEGAL_ENTITY_NAME,
      entityAddress: e.LEGAL_ENTITY_ADDRESS,
      grievanceOfficerName: e.GRIEVANCE_OFFICER_NAME,
      grievanceOfficerEmail: e.GRIEVANCE_OFFICER_EMAIL,
      grievanceResponseDays: e.GRIEVANCE_RESPONSE_DAYS,
    },
    ...(e.RESEND_API_KEY ? { email: { resendApiKey: e.RESEND_API_KEY, from: e.EMAIL_FROM || 'AgentHive Privacy <noreply@agenthive.app>' } } : {}),
    brevo: {
      apiKey: e.BREVO_API_KEY?.trim() || decodeBrevoMcpApiKey(e.BREVO_MCP_KEY),
      smtpKey: e.BREVO_SMTP_KEY?.trim() || undefined,
      smtpLogin: e.BREVO_SMTP_LOGIN?.trim() || undefined,
      smtpHost: e.BREVO_SMTP_HOST.trim() || 'smtp-relay.brevo.com',
      smtpPort: e.BREVO_SMTP_PORT,
      mcpKey: e.BREVO_MCP_KEY?.trim() || undefined,
      senderEmail: e.BREVO_SENDER_EMAIL?.trim() || undefined,
      senderName: e.BREVO_SENDER_NAME.trim() || 'AgentHive',
      smsSender: e.BREVO_SMS_SENDER.trim() || 'AgentHive',
    },
    razorpay: {
      keyId: e.RAZORPAY_KEY_ID,
      keySecret: e.RAZORPAY_KEY_SECRET,
      inrPerUsd: e.AI_CREDIT_INR_PER_USD,
    },
    platform: {
      'google.client_id': e.GOOGLE_CLIENT_ID,
      'google.client_secret': e.GOOGLE_CLIENT_SECRET,
      'meta.app_id': e.META_APP_ID?.trim() || undefined,
      'meta.app_secret': e.META_APP_SECRET?.trim() || undefined,
      'meta.verify_token': e.META_WEBHOOK_VERIFY_TOKEN?.trim() || undefined,
      'meta.config_id': e.META_LOGIN_CONFIG_ID?.trim() || undefined,
      'slack.client_id': e.SLACK_CLIENT_ID,
      'slack.client_secret': e.SLACK_CLIENT_SECRET,
      'github.client_id': e.GITHUB_CLIENT_ID,
      'github.client_secret': e.GITHUB_CLIENT_SECRET,
      'notion.client_id': e.NOTION_CLIENT_ID,
      'notion.client_secret': e.NOTION_CLIENT_SECRET,
    },
    endpoints: { ...DEFAULT_ENDPOINTS },
  };
  const { platform, endpoints, gemini, aiProviders, razorpay, brevo, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    appSecret,
    appUrl,
    cookieSecure,
    dataDir,
    dbPath: overrides.dbPath ?? base.dbPath,
    gemini: { ...base.gemini, ...(gemini ?? {}) },
    aiProviders: {
      ...base.aiProviders,
      ...(aiProviders ?? {}),
      order: aiProviders?.order ?? base.aiProviders.order,
      providers: aiProviders?.providers ?? base.aiProviders.providers,
    },
    razorpay: { ...base.razorpay, ...(razorpay ?? {}) },
    brevo: { ...base.brevo, ...(brevo ?? {}) },
    platform: { ...base.platform, ...(platform ?? {}) },
    endpoints: { ...base.endpoints, ...(endpoints ?? {}) },
  };
}
