import type { Config } from '../config.ts';
import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { hmacSha256Hex, newId, sha256Hex } from '../lib/crypto.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import type { Actor, AuditService } from './audit.ts';

export const NOTICE_VERSION = '2026-11-dpdp-v1';

export type ConsentPurposeKey = 'essential' | 'preferences' | 'analytics' | 'ai_processing' | 'communications';
export type ConsentAction = 'grant' | 'update' | 'withdraw' | 'accept_all' | 'reject_non_essential';
export type ConsentSource = 'banner' | 'consent_page' | 'cookies_page' | 'signup' | 'settings';
export type ConsentLanguage = 'en' | 'hi';

export interface ConsentPurposes {
  essential: boolean;
  preferences: boolean;
  analytics: boolean;
  ai_processing: boolean;
  communications: boolean;
}

export interface PurposeDescriptor {
  key: ConsentPurposeKey;
  required: boolean;
  legalBasis: string;
  retention: string;
  titleEn: string;
  titleHi: string;
  descriptionEn: string;
  descriptionHi: string;
  personalDataUsed: string[];
}

export const CONSENT_PURPOSES: PurposeDescriptor[] = [
  {
    key: 'essential',
    required: true,
    legalBasis: 'Strictly Necessary & DPDP Act 2023 Sec 7(a) (Requested Service)',
    retention: 'Session lifetime (up to 30 days) or while account is active',
    titleEn: 'Strictly Necessary & Security Cookies',
    titleHi: 'अत्यावश्यक और सुरक्षा कुकीज़',
    descriptionEn: 'Required for authentication sessions, two-factor verification, CSRF origin checks, OAuth security state, and consent receipt storage. Cannot be disabled.',
    descriptionHi: 'प्रमाणीकरण सत्र, दो-चरणीय सत्यापन, CSRF सुरक्षा और सहमति रसीद संग्रहण के लिए आवश्यक। इन्हें बंद नहीं किया जा सकता।',
    personalDataUsed: ['Session token hash', 'Consent receipt ID', 'Hashed IP for security rate limiting'],
  },
  {
    key: 'preferences',
    required: false,
    legalBasis: 'Explicit Consent (DPDP Act 2023 Sec 6)',
    retention: 'Until withdrawn or local browser data is cleared',
    titleEn: 'UI Preferences & Personalisation',
    titleHi: 'UI प्राथमिकताएँ और वैयक्तिकरण',
    descriptionEn: 'Remembers your theme (light/dark), compact spacing, currency display (INR/USD), sidebar layout, and last active workspace.',
    descriptionHi: 'आपकी थीम (लाइट/डार्क), स्पेसिंग, मुद्रा (INR/USD), साइडबार लेआउट और अंतिम कार्यस्थान को याद रखता है।',
    personalDataUsed: ['Theme & density preferences', 'Display currency preference'],
  },
  {
    key: 'analytics',
    required: false,
    legalBasis: 'Explicit Consent (DPDP Act 2023 Sec 6)',
    retention: 'Up to 12 months in workspace telemetry',
    titleEn: 'Service Usage & Reliability Diagnostics',
    titleHi: 'सेवा उपयोग और विश्वसनीयता निदान',
    descriptionEn: 'Records AI token usage counts, provider latency/error diagnostics, and workspace operational metrics to keep services reliable and enforce spending limits.',
    descriptionHi: 'सेवाओं को विश्वसनीय बनाए रखने और खर्च सीमा लागू करने के लिए AI टोकन उपयोग और निदान मेट्रिक्स दर्ज करता है।',
    personalDataUsed: ['Workspace activity counters', 'API error diagnostics (redacted)'],
  },
  {
    key: 'ai_processing',
    required: false,
    legalBasis: 'Explicit Consent (DPDP Act 2023 Sec 6)',
    retention: 'Conversation/task lifetime until deleted by workspace admin or user',
    titleEn: 'AI Assistant, Agents & Automated Processing',
    titleHi: 'AI सहायक, एजेंट और स्वचालित प्रोसेसिंग',
    descriptionEn: 'Processes prompts, knowledge docs, and workspace instructions via selected AI model providers (NVIDIA NIM, Google Gemini, OpenRouter, Cohere, Requesty, Agnes AI, BlazeAPI, xKiro) with automatic fallback.',
    descriptionHi: 'चयनित AI मॉडल प्रदाताओं के माध्यम से प्रॉम्प्ट और कार्य निर्देशों को प्रोसेस करता है।',
    personalDataUsed: ['Prompts & task instructions', 'Agent chat transcripts'],
  },
  {
    key: 'communications',
    required: false,
    legalBasis: 'Explicit Consent (DPDP Act 2023 Sec 6)',
    retention: 'Until consent is withdrawn',
    titleEn: 'Account Alerts & Service Notifications',
    titleHi: 'खाता अलर्ट और सेवा सूचनाएँ',
    descriptionEn: 'Delivers workspace alerts, approval reminders, budget warnings, and security updates via configured notification channels.',
    descriptionHi: 'कार्यस्थान अलर्ट, अनुमोदन अनुस्मारक और सुरक्षा अपडेट प्रदान करता है।',
    personalDataUsed: ['Name', 'Email address', 'Notification preferences'],
  },
];

export interface CookieInventoryItem {
  name: string;
  storageType: 'Cookie' | 'LocalStorage';
  category: 'essential' | 'preferences';
  purpose: string;
  retention: string;
  securityFlags: string;
}

export const COOKIE_INVENTORY: CookieInventoryItem[] = [
  {
    name: '__Host-ah_session / ah_session',
    storageType: 'Cookie',
    category: 'essential',
    purpose: 'Maintains your signed-in authenticated session and protects against session fixation.',
    retention: 'Up to 30 days (or until sign-out)',
    securityFlags: 'HttpOnly, SameSite=Lax, Secure (HTTPS)',
  },
  {
    name: '__Secure-ah_oauth / ah_oauth',
    storageType: 'Cookie',
    category: 'essential',
    purpose: 'Binds OAuth sign-in / app connection state to prevent CSRF during redirects.',
    retention: '5 minutes (cleared immediately after callback)',
    securityFlags: 'HttpOnly, SameSite=Lax, Secure (HTTPS)',
  },
  {
    name: '__Secure-ah_2fa / ah_2fa',
    storageType: 'Cookie',
    category: 'essential',
    purpose: 'Holds temporary two-factor authentication challenge between password/Google login and OTP verification.',
    retention: '5 minutes (cleared upon verification)',
    securityFlags: 'HttpOnly, SameSite=Lax, Path=/api/auth, Secure (HTTPS)',
  },
  {
    name: 'ah_visitor',
    storageType: 'Cookie',
    category: 'essential',
    purpose: 'Anonymous consent receipt identifier linking your browser to timestamped consent records on the server.',
    retention: '365 days',
    securityFlags: 'HttpOnly, SameSite=Lax, Secure (HTTPS)',
  },
  {
    name: 'ah.theme / ah.density / ah.currency / ah.rail / ah.lastWorkspace',
    storageType: 'LocalStorage',
    category: 'preferences',
    purpose: 'Stores your chosen UI theme, compact layout spacing, currency display (INR/USD), sidebar collapse state, and active workspace shortcut.',
    retention: 'Persistent until cleared or Preferences consent is withdrawn',
    securityFlags: 'First-party browser storage only (never sent to third parties)',
  },
];

export const POLICY_HASH = sha256Hex(
  JSON.stringify({
    version: NOTICE_VERSION,
    purposes: CONSENT_PURPOSES,
    cookies: COOKIE_INVENTORY,
  }),
);

interface ConsentRow {
  id: string;
  visitor_id: string;
  user_id: string | null;
  notice_version: string;
  policy_hash: string;
  action: ConsentAction;
  purposes_json: string;
  source: ConsentSource;
  language: ConsentLanguage;
  ip_hash: string | null;
  user_agent: string | null;
  created_at: string;
}

interface RightsRequestRow {
  id: string;
  user_id: string;
  request_type: string;
  details: string;
  status: string;
  resolution_note: string | null;
  due_at: string;
  created_at: string;
  resolved_at: string | null;
}

interface GrievanceRow {
  id: string;
  user_id: string | null;
  name: string;
  email: string;
  category: string;
  description: string;
  status: string;
  resolution_note: string | null;
  due_at: string;
  created_at: string;
  resolved_at: string | null;
}

const DEFAULT_PURPOSES: ConsentPurposes = {
  essential: true,
  preferences: false,
  analytics: false,
  ai_processing: false,
  communications: false,
};

export function formatIstTimestamp(iso: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(iso)) + ' IST';
  } catch {
    return iso;
  }
}

function addDaysIso(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export class ComplianceService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly audit: AuditService,
  ) {}

  legalInfo() {
    return {
      noticeVersion: NOTICE_VERSION,
      policyHash: POLICY_HASH,
      purposes: CONSENT_PURPOSES,
      cookies: COOKIE_INVENTORY,
      india: {
        governingLaw: 'Laws of India — Digital Personal Data Protection Act, 2023 (DPDP Act), Information Technology Act, 2000 & IT Rules, 2011 / 2021',
        jurisdiction: 'India (with GDPR / UK GDPR & US State Privacy parity controls)',
        childAgeThreshold: 18,
        dataRetentionDefault: 'Active account duration + statutory audit retention; prompt erasure upon valid withdrawal/erasure request or self-service deletion unless retention is legally mandated.',
        crossBorderNote: 'AI inference requests may be processed by your workspace-selected AI providers (e.g., Google Gemini, NVIDIA, OpenRouter, Cohere, OpenAI-compatible hosts) outside your country in accordance with Section 16 of the DPDP Act, 2023, GDPR Chapter V safeguards, and US state privacy rules.',
        securityPractices: 'AES-256-GCM encryption for stored credentials, scrypt password hashing, TLS/HSTS in transit, Row Level Security (PostgreSQL), self-hosted fonts, strict CSP, and tamper-evident append-only audit logs.',
        boardEscalation: 'If a grievance is not resolved satisfactorily within the statutory period, you may escalate to the Data Protection Board of India (DPDP Sec 13 & 27), your EU/UK Supervisory Authority / ICO, or applicable US State Attorney General.',
      },
      global: {
        frameworks: ['India DPDP Act, 2023 & IT Rules 2021', 'EU GDPR & UK GDPR / ePrivacy', 'US CCPA/CPRA, CAN-SPAM & COPPA'],
        gpcHonored: true,
        noSaleOrAdSharing: true,
        aiDisclosures: 'AI-assisted replies, workflows, and generated artifacts are clearly labeled inside AgentHive; workspace owners choose AI providers and retention tiers.',
        takedownContact: this.config.legal.grievanceOfficerEmail,
      },
      entity: this.config.legal,
    };
  }

  private normalizePurposes(input: Partial<ConsentPurposes> | undefined, action: ConsentAction): ConsentPurposes {
    if (action === 'accept_all') {
      return { essential: true, preferences: true, analytics: true, ai_processing: true, communications: true };
    }
    if (action === 'reject_non_essential' || action === 'withdraw') {
      return { essential: true, preferences: false, analytics: false, ai_processing: false, communications: false };
    }
    return {
      essential: true, // strictly necessary cookies/security cannot be switched off
      preferences: Boolean(input?.preferences),
      analytics: Boolean(input?.analytics),
      ai_processing: Boolean(input?.ai_processing),
      communications: Boolean(input?.communications),
    };
  }

  private viewRecord(r: ConsentRow) {
    const purposes = { ...DEFAULT_PURPOSES, ...parseJson<Partial<ConsentPurposes>>(r.purposes_json, {}), essential: true };
    return {
      receiptId: r.id,
      visitorId: r.visitor_id,
      userId: r.user_id,
      noticeVersion: r.notice_version,
      policyHash: r.policy_hash,
      action: r.action,
      purposes,
      source: r.source,
      language: r.language,
      ipHash: r.ip_hash,
      timestampUtc: r.created_at,
      timestampIst: formatIstTimestamp(r.created_at),
    };
  }

  private hashIp(ip?: string): string | null {
    const clean = ip?.trim();
    if (!clean) return null;
    return hmacSha256Hex(this.config.appSecret, `dpdp-ip:${clean}`).slice(0, 24);
  }

  recordConsent(input: {
    visitorId?: string;
    userId?: string | null;
    action: ConsentAction;
    purposes?: Partial<ConsentPurposes>;
    source: ConsentSource;
    language?: ConsentLanguage;
    ip?: string;
    userAgent?: string;
  }) {
    const visitorId = input.visitorId?.trim() || newId('vis', 16);
    const id = newId('cns', 14);
    const now = nowIso();
    const language: ConsentLanguage = input.language === 'hi' ? 'hi' : 'en';
    const purposes = this.normalizePurposes(input.purposes, input.action);
    const ipHash = this.hashIp(input.ip);
    const userAgent = input.userAgent ? String(input.userAgent).slice(0, 240) : null;

    this.db.run(
      `INSERT INTO consent_records (id, visitor_id, user_id, notice_version, policy_hash, action, purposes_json, source, language, ip_hash, user_agent, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      visitorId,
      input.userId ?? null,
      NOTICE_VERSION,
      POLICY_HASH,
      input.action,
      toJson(purposes),
      input.source,
      language,
      ipHash,
      userAgent,
      now,
    );

    if (input.userId) {
      const actor: Actor = { type: 'user', id: input.userId };
      this.audit.log({
        actor,
        action: input.action === 'withdraw' ? 'consent.withdrawn' : 'consent.recorded',
        target: { type: 'consent', id },
        detail: { noticeVersion: NOTICE_VERSION, policyHash: POLICY_HASH, action: input.action, purposes, source: input.source, language },
        ip: input.ip,
      });
    }

    const row = this.db.get<ConsentRow>('SELECT * FROM consent_records WHERE id = ?', id)!;
    return {
      visitorId,
      record: this.viewRecord(row),
    };
  }

  linkVisitorToUser(visitorId: string | undefined, userId: string): number {
    const vid = visitorId?.trim();
    if (!vid) return 0;
    return this.db.run(
      'UPDATE consent_records SET user_id = ? WHERE visitor_id = ? AND user_id IS NULL',
      userId,
      vid,
    ).changes;
  }

  history(opts: { userId?: string; visitorId?: string; limit?: number }) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    if (!opts.userId && !opts.visitorId) return [];
    const rows = opts.userId && opts.visitorId
      ? this.db.all<ConsentRow>(
          `SELECT * FROM consent_records WHERE user_id = ? OR visitor_id = ? ORDER BY created_at DESC LIMIT ?`,
          opts.userId,
          opts.visitorId,
          limit,
        )
      : opts.userId
        ? this.db.all<ConsentRow>(
            `SELECT * FROM consent_records WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
            opts.userId,
            limit,
          )
        : this.db.all<ConsentRow>(
            `SELECT * FROM consent_records WHERE visitor_id = ? ORDER BY created_at DESC LIMIT ?`,
            opts.visitorId!,
            limit,
          );
    return rows.map((r) => this.viewRecord(r));
  }

  currentState(opts: { userId?: string; visitorId?: string }) {
    const records = this.history({ ...opts, limit: 25 });
    const latest = records[0] ?? null;
    const hasConsented = Boolean(latest);
    const needsUpdate = !latest || latest.noticeVersion !== NOTICE_VERSION || latest.policyHash !== POLICY_HASH;
    const needsCookieBanner = !records.some((r) => r.noticeVersion === NOTICE_VERSION && r.policyHash === POLICY_HASH && r.source !== 'signup');
    return {
      hasConsented,
      needsUpdate,
      needsCookieBanner,
      noticeVersion: NOTICE_VERSION,
      policyHash: POLICY_HASH,
      visitorId: opts.visitorId ?? latest?.visitorId ?? null,
      purposes: latest ? latest.purposes : { ...DEFAULT_PURPOSES },
      latestReceipt: latest,
      history: records,
    };
  }

  getReceipt(id: string, opts: { userId?: string; visitorId?: string }) {
    const row = this.db.get<ConsentRow>('SELECT * FROM consent_records WHERE id = ?', id);
    if (!row) throw notFound('Consent receipt');
    const matchesUser = Boolean(opts.userId && row.user_id === opts.userId);
    const matchesVisitor = Boolean(opts.visitorId && row.visitor_id === opts.visitorId);
    if (!matchesUser && !matchesVisitor) throw notFound('Consent receipt');
    return this.viewRecord(row);
  }

  /* ------------------------ DPDP Data Principal Rights ------------------------ */

  exportUserData(userId: string, ip?: string) {
    const user = this.db.get<{
      id: string;
      email: string;
      name: string;
      google_sub: string | null;
      avatar_url: string | null;
      created_at: string;
      last_login_at: string | null;
      email_verified_at: string | null;
      totp_enabled_at: string | null;
      password_changed_at: string | null;
    }>(
      'SELECT id, email, name, google_sub, avatar_url, created_at, last_login_at, email_verified_at, totp_enabled_at, password_changed_at FROM users WHERE id = ?',
      userId,
    );
    if (!user) throw notFound('User');
    const memberships = this.db.all<{ workspace_id: string; workspace_name: string; role: string; joined_at: string }>(
      `SELECT m.workspace_id, w.name AS workspace_name, m.role, m.created_at AS joined_at
       FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?`,
      userId,
    );
    const activeSessions = this.db.all<{ id: string; user_agent: string | null; ip: string | null; created_at: string; last_seen_at: string; expires_at: string }>(
      `SELECT id, user_agent, ip, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
      userId,
    );
    const consents = this.history({ userId, limit: 200 });
    const rightsRequests = this.listRightsRequests(userId);
    const grievances = this.listGrievances(userId);
    const assistantConversations = this.db
      .all<{ id: string; workspace_id: string; title: string; created_at: string; updated_at: string }>(
        'SELECT id, workspace_id, title, created_at, updated_at FROM assistant_conversations WHERE user_id = ? ORDER BY updated_at DESC',
        userId,
      )
      .map((c) => ({
        ...c,
        messages: this.db.all<{ id: string; role: string; text: string; status: string; created_at: string }>(
          'SELECT id, role, text, status, created_at FROM assistant_messages WHERE conversation_id = ? ORDER BY created_at ASC',
          c.id,
        ),
      }));
    const engineerSessions = this.db
      .all<{ id: string; workspace_id: string; title: string; status: string; stage: string; source: string; ai_provider: string | null; ai_model: string | null; created_at: string; updated_at: string }>(
        'SELECT id, workspace_id, title, status, stage, source, ai_provider, ai_model, created_at, updated_at FROM engineer_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100',
        userId,
      )
      .map((s) => ({
        ...s,
        events: this.db.all<{ turn: number; agent: string; kind: string; text: string; created_at: string }>(
          'SELECT turn, agent, kind, text, created_at FROM engineer_events WHERE session_id = ? ORDER BY id ASC LIMIT 200',
          s.id,
        ),
        files: this.db.all<{ path: string; purpose: string | null; kind: string; version: number; content: string; updated_at: string }>(
          'SELECT path, purpose, kind, version, content, updated_at FROM engineer_files WHERE session_id = ? ORDER BY path ASC LIMIT 100',
          s.id,
        ),
      }));
    const agentChatMessages = this.db.all<{ id: string; workspace_id: string; agent_id: string; role: string; text: string; created_at: string }>(
      'SELECT id, workspace_id, agent_id, role, text, created_at FROM chat_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT 500',
      userId,
    );
    const phoneLinks = this.db.all<{ id: string; workspace_id: string; connection_id: string; chat_id: string; chat_name: string | null; created_at: string }>(
      'SELECT id, workspace_id, connection_id, chat_id, chat_name, created_at FROM phone_links WHERE user_id = ? ORDER BY created_at DESC',
      userId,
    );
    const editorTokens = this.db.all<{ id: string; workspace_id: string; name: string; client: string; prefix: string; created_at: string; last_used_at: string | null; expires_at: string; revoked_at: string | null }>(
      'SELECT id, workspace_id, name, client, prefix, created_at, last_used_at, expires_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC',
      userId,
    );
    const deviceCodes = this.db.all<{ id: string; client: string; name: string; status: string; workspace_id: string | null; created_at: string; expires_at: string }>(
      'SELECT id, client, name, status, workspace_id, created_at, expires_at FROM device_codes WHERE user_id = ? ORDER BY created_at DESC LIMIT 50',
      userId,
    );
    const notifications = this.db.all<{ id: string; workspace_id: string; kind: string; title: string; body: string; created_at: string; read_at: string | null }>(
      'SELECT id, workspace_id, kind, title, body, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 200',
      userId,
    );
    const invites = this.db.all<{ id: string; workspace_id: string; email: string; role: string; invited_by: string | null; expires_at: string; accepted_at: string | null; created_at: string }>(
      'SELECT id, workspace_id, email, role, invited_by, expires_at, accepted_at, created_at FROM invites WHERE LOWER(email) = LOWER(?) OR invited_by = ? ORDER BY created_at DESC LIMIT 100',
      user.email,
      userId,
    );
    const securityActivity = this.db.all<{ action: string; workspace_id: string | null; ip: string | null; created_at: string }>(
      `SELECT action, workspace_id, ip, created_at FROM audit_log WHERE (actor_id = ? OR (target_type = 'user' AND target_id = ?)) ORDER BY id DESC LIMIT 100`,
      userId,
      userId,
    );

    this.audit.log({
      actor: { type: 'user', id: userId, name: user.name },
      action: 'dpdp.data_exported',
      target: { type: 'user', id: userId },
      ip,
    });

    return {
      exportedAtUtc: nowIso(),
      exportedAtIst: formatIstTimestamp(nowIso()),
      framework: 'India DPDP Act, 2023 (Section 11), EU/UK GDPR (Art. 15 & 20), US State Privacy Right to Know',
      noticeVersion: NOTICE_VERSION,
      policyHash: POLICY_HASH,
      dataPrincipal: {
        id: user.id,
        name: user.name,
        email: user.email,
        googleLinked: Boolean(user.google_sub),
        avatarUrl: user.avatar_url,
        emailVerifiedAt: user.email_verified_at,
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at,
        passwordChangedAt: user.password_changed_at,
        twoFactorEnabled: Boolean(user.totp_enabled_at),
      },
      workspaces: memberships,
      activeSessions,
      consentHistory: consents,
      rightsRequests,
      grievances,
      assistantConversations,
      engineerSessions,
      agentChatMessages,
      phoneLinks,
      editorTokens,
      deviceCodes,
      notifications,
      invites,
      securityActivity,
      dataLocations: {
        databaseTablesHoldingUserData: [
          'users',
          'members',
          'sessions',
          'recovery_codes',
          'login_challenges',
          'consent_records',
          'dpdp_requests',
          'grievance_tickets',
          'assistant_conversations',
          'assistant_messages',
          'engineer_sessions',
          'engineer_events',
          'engineer_files',
          'chat_messages',
          'phone_links',
          'phone_link_codes',
          'tap_links',
          'api_tokens',
          'device_codes',
          'oauth_states',
          'notifications',
          'invites',
          'audit_log',
        ],
        externalServicesIfConfiguredByWorkspace: [
          'AI Model Providers (Google Gemini, NVIDIA NIM, OpenRouter, Cohere, Requesty, Agnes AI, BlazeAPI, xKiro, custom OpenAI endpoints)',
          'Google OAuth / Gmail / Calendar / Drive / Sheets / YouTube',
          'Meta (Instagram & WhatsApp)',
          'Telegram, Slack, GitHub, Notion, Twilio, Razorpay, Bluesky, Discord, Shopify',
          'Supabase Postgres & Private Storage Bucket (when hosted with SUPABASE_DB_URL)',
        ],
      },
    };
  }

  createRightsRequest(
    userId: string,
    input: { requestType: 'access' | 'correction' | 'erasure' | 'nomination'; details: string },
    ip?: string,
  ) {
    const details = input.details.trim();
    if (details.length < 5) throw badRequest('Please describe your request clearly (at least 5 characters).');
    const id = newId('dpr', 12);
    const now = nowIso();
    const dueAt = addDaysIso(30);
    this.db.run(
      `INSERT INTO dpdp_requests (id, user_id, request_type, details, status, due_at, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      id,
      userId,
      input.requestType,
      details.slice(0, 2000),
      'open',
      dueAt,
      now,
    );
    this.audit.log({
      actor: { type: 'user', id: userId },
      action: `dpdp.request_${input.requestType}`,
      target: { type: 'dpdp_request', id },
      detail: { dueAt },
      ip,
    });
    const row = this.db.get<RightsRequestRow>('SELECT * FROM dpdp_requests WHERE id = ?', id)!;
    return this.viewRightsRequest(row);
  }

  listRightsRequests(userId: string) {
    return this.db
      .all<RightsRequestRow>('SELECT * FROM dpdp_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', userId)
      .map((r) => this.viewRightsRequest(r));
  }

  private viewRightsRequest(r: RightsRequestRow) {
    return {
      id: r.id,
      requestType: r.request_type,
      details: r.details,
      status: r.status,
      resolutionNote: r.resolution_note,
      dueAt: r.due_at,
      createdAt: r.created_at,
      createdAtIst: formatIstTimestamp(r.created_at),
      resolvedAt: r.resolved_at,
    };
  }

  /* ------------------------ Grievance Officer (Sec 13 / IT Rules 2021) ------------------------ */

  submitGrievance(
    input: { userId?: string | null; name: string; email: string; category: string; description: string },
    ip?: string,
  ) {
    const name = input.name.trim();
    const email = input.email.trim().toLowerCase();
    const description = input.description.trim();
    if (!name) throw badRequest('Name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw badRequest('Enter a valid email address.');
    if (description.length < 10) throw badRequest('Please describe the grievance in at least 10 characters.');

    const id = newId('grv', 12);
    const now = nowIso();
    const dueAt = addDaysIso(this.config.legal.grievanceResponseDays);
    this.db.run(
      `INSERT INTO grievance_tickets (id, user_id, name, email, category, description, status, due_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id,
      input.userId ?? null,
      name.slice(0, 120),
      email.slice(0, 200),
      input.category,
      description.slice(0, 4000),
      'acknowledged',
      dueAt,
      now,
    );
    if (input.userId) {
      this.audit.log({
        actor: { type: 'user', id: input.userId, name },
        action: 'dpdp.grievance_submitted',
        target: { type: 'grievance', id },
        detail: { category: input.category, dueAt },
        ip,
      });
    }
    const row = this.db.get<GrievanceRow>('SELECT * FROM grievance_tickets WHERE id = ?', id)!;
    return this.viewGrievance(row);
  }

  listGrievances(userId: string) {
    return this.db
      .all<GrievanceRow>('SELECT * FROM grievance_tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', userId)
      .map((r) => this.viewGrievance(r));
  }

  private viewGrievance(r: GrievanceRow) {
    return {
      id: r.id,
      name: r.name,
      email: r.email,
      category: r.category,
      description: r.description,
      status: r.status,
      resolutionNote: r.resolution_note,
      dueAt: r.due_at,
      dueAtIst: formatIstTimestamp(r.due_at),
      createdAt: r.created_at,
      createdAtIst: formatIstTimestamp(r.created_at),
      resolvedAt: r.resolved_at,
    };
  }
}
