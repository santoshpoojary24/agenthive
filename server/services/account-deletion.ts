import type { Config } from '../config.ts';
import { nowIso, type Db } from '../db/index.ts';
import { newId, sha256Hex, verifyPassword, type SecretBox } from '../lib/crypto.ts';
import { AppError, badRequest, conflict, tooMany, unauthorized } from '../lib/errors.ts';
import type { Fetcher } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import type { AuditService } from './audit.ts';
import type { UserRow } from './auth.ts';
import { formatIstTimestamp } from './compliance.ts';
import { LoginGuard, minutesWord, PER_ACCOUNT } from './login-guard.ts';
import type { SecurityService } from './security.ts';
import type { WorkspaceService } from './workspaces.ts';

const GOOGLE_OAUTH_PROVIDERS = new Set(['google', 'gmail', 'google_workspace', 'google_sheets', 'google_drive', 'google_calendar', 'youtube']);

export const USER_DIRECT_TABLES = [
  'users',
  'sessions',
  'recovery_codes',
  'login_challenges',
  'login_attempts',
  'members',
  'api_tokens',
  'device_codes',
  'oauth_states',
  'chat_messages',
  'notifications',
  'assistant_conversations',
  'engineer_sessions',
  'phone_links',
  'phone_link_codes',
  'tap_links',
  'dpdp_requests',
  'grievance_tickets',
  'consent_records',
  'invites',
  'credit_topups',
] as const;

export const WORKSPACE_CASCADED_TABLES = [
  'workspaces',
  'connections',
  'agents',
  'agent_app_access',
  'agent_memory',
  'tasks',
  'knowledge_docs',
  'knowledge_chunks',
  'automations',
  'automation_runs',
  'run_steps',
  'contacts',
  'conversations',
  'messages',
  'approvals',
  'usage_ledger',
  'webhook_events',
  'assistant_messages',
  'agent_voice',
  'voice_calls',
  'people',
  'reply_drafts',
  'corrections',
  'lessons',
  'knowledge_gaps',
  'followups',
  'practice_runs',
  'bookings',
  'booking_share',
  'media_files',
  'engineer_events',
  'engineer_files',
  'workspace_ai_keys',
  'engineer_profiles',
  'credit_wallets',
  'credit_transactions',
] as const;

export interface AccountDeletionInput {
  userId: string;
  sessionId: string;
  confirmEmail: string;
  password?: string;
  code?: string;
  visitorId?: string;
  ip?: string;
}

export interface AccountDeletionReceipt {
  deleted: true;
  receiptId: string;
  deletedAtUtc: string;
  deletedAtIst: string;
  deletedWorkspaces: { id: string; name: string }[];
  externalServicesDisconnected: { workspaceId: string; provider: string; label: string; tokenRevoked: boolean }[];
  thirdPartyRetentionNotes: string[];
  erasedTables: string[];
  emailConfirmation: {
    status: 'sent' | 'failed' | 'not_configured';
    provider?: string;
    detail?: string;
  };
}

export class AccountDeletionService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
    private readonly security: SecurityService,
    private readonly workspaces: WorkspaceService,
    private readonly fetcher: Fetcher,
    private readonly log: Logger,
  ) {}

  private async tryRevokeGoogleConnection(connId: string, credentialsEnc: string): Promise<boolean> {
    try {
      const creds = this.box.decryptJson<Record<string, unknown>>(credentialsEnc, `conn:${connId}`);
      const token = String(creds.refreshToken || creds.accessToken || creds.refresh_token || creds.access_token || '').trim();
      if (!token) return false;
      const body = new URLSearchParams({ token }).toString();
      const res = await this.fetcher(this.config.endpoints.googleRevoke, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async sendConfirmationEmail(
    email: string,
    name: string,
    receipt: Omit<AccountDeletionReceipt, 'emailConfirmation'>,
  ): Promise<AccountDeletionReceipt['emailConfirmation']> {
    const key = this.config.email?.resendApiKey;
    const from = this.config.email?.from;
    const text = [
      `Hello ${name},`,
      '',
      'This email confirms that your AgentHive account and personal data have been permanently deleted.',
      '',
      `Deletion Receipt ID: ${receipt.receiptId}`,
      `Deleted at (UTC): ${receipt.deletedAtUtc}`,
      `Deleted at (IST): ${receipt.deletedAtIst}`,
      `Workspaces deleted: ${receipt.deletedWorkspaces.length ? receipt.deletedWorkspaces.map((w) => w.name).join(', ') : 'None (shared workspaces retained without your membership)'}`,
      `External connections disconnected: ${receipt.externalServicesDisconnected.length}`,
      '',
      'If you did not request this deletion, contact support or your server administrator immediately.',
    ].join('\n');

    if (key && from) {
      try {
        const res = await this.fetcher(`${this.config.endpoints.resendApi.replace(/\/$/, '')}/emails`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: [email],
            subject: 'Your AgentHive account has been permanently deleted',
            text,
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          const msg = (await res.text()).slice(0, 200);
          this.log.warn('account deletion confirmation email failed', { status: res.status, msg });
          return { status: 'failed', provider: 'resend', detail: `Email provider returned HTTP ${res.status}` };
        }
        return { status: 'sent', provider: 'resend' };
      } catch (e) {
        this.log.warn('account deletion confirmation email error', { error: (e as Error).message });
        return { status: 'failed', provider: 'resend', detail: (e as Error).message };
      }
    }

    const { resolveBrevoSender, sendBrevoEmail, hasBrevoSmtpFallback } = await import('../lib/brevo.ts');
    try {
      const sender = await resolveBrevoSender(this.config, this.fetcher, this.log, { throwOnApiError: true });
      if (sender && (this.config.brevo?.apiKey || hasBrevoSmtpFallback(this.config))) {
        const { transport } = await sendBrevoEmail(
          this.config,
          this.fetcher,
          {
            toEmail: email,
            toName: name,
            subject: 'Your AgentHive account has been permanently deleted',
            text,
            from: sender,
          },
          this.log,
        );
        return { status: 'sent', provider: transport === 'brevo_smtp' ? 'brevo-smtp' : 'brevo' };
      }
    } catch (e) {
      this.log.warn('account deletion confirmation email error via Brevo', { error: (e as Error).message });
      return { status: 'failed', provider: 'brevo', detail: (e as Error).message };
    }

    return {
      status: 'not_configured',
      detail: 'No outbound mailer configured (RESEND_API_KEY / EMAIL_FROM or BREVO_API_KEY). Download your Deletion Receipt directly.',
    };
  }

  async deleteAccount(input: AccountDeletionInput): Promise<AccountDeletionReceipt> {
    const u = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', input.userId);
    if (!u) throw unauthorized();

    if (input.confirmEmail.trim().toLowerCase() !== u.email.toLowerCase()) {
      throw badRequest('Type your exact account email address to confirm permanent deletion.');
    }

    const guard = new LoginGuard(this.db);
    const guardKey = LoginGuard.key('mfa', u.id);
    const locked = guard.lockedFor([guardKey]);
    if (locked) throw tooMany(`Too many wrong verification attempts. Try again in about ${minutesWord(locked)}.`);

    if (u.password_hash) {
      if (!input.password || !(await verifyPassword(input.password, u.password_hash))) {
        guard.fail(guardKey, PER_ACCOUNT);
        throw new AppError(400, 'wrong_password', 'Your password is not correct.');
      }
      guard.clear(guardKey);
    } else {
      this.security.requireRecentSignIn(u.id, input.sessionId);
    }

    if (u.totp_enabled_at) {
      if (!input.code?.trim()) {
        throw badRequest('Enter your current two-step authentication code (or a recovery code) to delete your account.');
      }
      this.security.verifySecondFactor(u.id, input.code, input.ip);
    }

    const memberships = this.db.all<{ workspace_id: string; name: string; role: string }>(
      'SELECT m.workspace_id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?',
      u.id,
    );

    const soleWorkspaces: { id: string; name: string }[] = [];
    for (const m of memberships) {
      const totalMembers = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE workspace_id = ?', m.workspace_id)?.n ?? 0;
      const ownerCount = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE workspace_id = ? AND role = 'owner'", m.workspace_id)?.n ?? 0;
      if (m.role === 'owner' && ownerCount <= 1 && totalMembers > 1) {
        throw conflict(
          `You are the only owner of “${m.name}”. Make another team member an owner (or remove other members) before deleting your account.`,
        );
      }
      if (totalMembers <= 1) {
        soleWorkspaces.push({ id: m.workspace_id, name: m.name });
      }
    }

    const actor = { type: 'user' as const, id: u.id, name: u.name };
    const externalServicesDisconnected: AccountDeletionReceipt['externalServicesDisconnected'] = [];
    const deletedWorkspaces: { id: string; name: string }[] = [];

    for (const ws of soleWorkspaces) {
      const conns = this.db.all<{ id: string; provider: string; label: string; credentials_enc: string }>(
        'SELECT id, provider, label, credentials_enc FROM connections WHERE workspace_id = ?',
        ws.id,
      );
      for (const c of conns) {
        let tokenRevoked = false;
        if (GOOGLE_OAUTH_PROVIDERS.has(c.provider)) {
          tokenRevoked = await this.tryRevokeGoogleConnection(c.id, c.credentials_enc);
        }
        externalServicesDisconnected.push({
          workspaceId: ws.id,
          provider: c.provider,
          label: c.label,
          tokenRevoked,
        });
      }
      await this.workspaces.remove(ws.id, actor);
      deletedWorkspaces.push(ws);
    }

    const receiptId = newId('del', 12);
    const deletedAtUtc = nowIso();
    const deletedAtIst = formatIstTimestamp(deletedAtUtc);
    const userHash = sha256Hex(u.id).slice(0, 16);

    this.db.tx(() => {
      this.db.run('DELETE FROM sessions WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM recovery_codes WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM login_challenges WHERE user_id = ?', u.id);
      this.db.run(
        'DELETE FROM login_attempts WHERE key IN (?, ?)',
        LoginGuard.key('acct', u.email),
        LoginGuard.key('mfa', u.id),
      );
      this.db.run('DELETE FROM api_tokens WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM device_codes WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM oauth_states WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM chat_messages WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM notifications WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM assistant_conversations WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM engineer_sessions WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM phone_links WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM phone_link_codes WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM tap_links WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM dpdp_requests WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM grievance_tickets WHERE user_id = ? OR LOWER(email) = LOWER(?)', u.id, u.email);
      if (input.visitorId?.trim()) {
        this.db.run('DELETE FROM consent_records WHERE user_id = ? OR visitor_id = ?', u.id, input.visitorId.trim());
      } else {
        this.db.run('DELETE FROM consent_records WHERE user_id = ?', u.id);
      }
      this.db.run('DELETE FROM invites WHERE LOWER(email) = LOWER(?)', u.email);
      this.db.run('DELETE FROM credit_topups WHERE user_id = ?', u.id);

      // Anonymize creator/decider references inside any shared workspaces that remain active.
      this.db.run('UPDATE workspaces SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE connections SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE invites SET invited_by = NULL WHERE invited_by = ?', u.id);
      this.db.run('UPDATE agents SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE tasks SET created_by_user = NULL WHERE created_by_user = ?', u.id);
      this.db.run('UPDATE knowledge_docs SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE automations SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE approvals SET decided_by = NULL WHERE decided_by = ?', u.id);
      this.db.run('UPDATE voice_calls SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE corrections SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE lessons SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE practice_runs SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE workspace_ai_keys SET created_by = NULL WHERE created_by = ?', u.id);
      this.db.run('UPDATE engineer_profiles SET created_by = NULL WHERE created_by = ?', u.id);

      this.db.run('DELETE FROM members WHERE user_id = ?', u.id);
      this.db.run('DELETE FROM users WHERE id = ?', u.id);

      this.audit.log({
        actor: { type: 'system' },
        action: 'user.account_deleted',
        target: { type: 'user_hash', id: userHash },
        detail: {
          receiptId,
          deletedWorkspacesCount: deletedWorkspaces.length,
          externalDisconnectedCount: externalServicesDisconnected.length,
        },
        ip: input.ip,
      });
    });

    const thirdPartyRetentionNotes = [
      'Saved encrypted OAuth tokens and AI API keys in AgentHive were deleted immediately.',
      'External AI model providers (Gemini, OpenRouter, NVIDIA NIM, Cohere, or custom hosts) and third-party channel platforms (Meta, Twilio, Slack, GitHub, Notion, Razorpay) retain their own upstream server logs according to their vendor retention policies.',
      'Database backups expire according to your host backup rotation schedule (--retain / Supabase backups).',
      'Immutable audit_log records contain zero account email or name for this deletion.',
    ];

    const partialReceipt: Omit<AccountDeletionReceipt, 'emailConfirmation'> = {
      deleted: true,
      receiptId,
      deletedAtUtc,
      deletedAtIst,
      deletedWorkspaces,
      externalServicesDisconnected,
      thirdPartyRetentionNotes,
      erasedTables: [
        ...USER_DIRECT_TABLES,
        ...(deletedWorkspaces.length ? WORKSPACE_CASCADED_TABLES : []),
      ],
    };

    const emailConfirmation = await this.sendConfirmationEmail(u.email, u.name, partialReceipt);

    return {
      ...partialReceipt,
      emailConfirmation,
    };
  }
}
