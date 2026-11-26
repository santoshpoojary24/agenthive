import { type Db, nowIso, parseJson, toJson } from '../db/index.ts';
import { newId, randomToken, sha256Hex, type SecretBox } from '../lib/crypto.ts';
import { isValidTimezone } from '../lib/cron.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import type { AgentService } from './agents.ts';
import type { Actor, AuditService } from './audit.ts';
import type { ConnectionService } from './connections.ts';
import type { LlmGateway } from './llm/index.ts';
import type { NotificationService } from './notifications.ts';
import type { MediaService } from './media.ts';
import type { AiProviderId } from '../config.ts';
import { BudgetError, type UsageService } from './usage.ts';

export type Role = 'owner' | 'admin' | 'member' | 'viewer';
const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export interface WorkspaceRow {
  id: string;
  name: string;
  business_type: string | null;
  description: string | null;
  website: string | null;
  timezone: string;
  ai_tier: 'smart' | 'balanced' | 'economy';
  monthly_budget_usd: number;
  credit_balance_usd: number;
  paused: number;
  gemini_key_enc: string | null;
  settings_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceInput {
  name?: string;
  businessType?: string;
  description?: string;
  website?: string;
  timezone?: string;
  aiTier?: 'smart' | 'balanced' | 'economy';
  monthlyBudgetUsd?: number;
}

/**
 * Google issues two kinds of Gemini API key: the older "AIza…" keys and the newer "AQ.…" auth keys (which contain a
 * dot). Both are accepted; Google itself decides whether a key works. This only catches obvious copy-and-paste slips.
 */
export function geminiKeyProblem(k: string): string | null {
  if (/\s/.test(k)) return 'The key has a space or line break in it. Copy it again without extra characters.';
  if (k.includes('@')) return 'That looks like an email address. Paste the API key from Google AI Studio (aistudio.google.com/apikey).';
  if (/^sk-/.test(k)) return 'That looks like an OpenAI key. AgentHive uses Google Gemini keys (they start with AQ. or AIza).';
  if (!/^[\w.~-]{20,300}$/.test(k)) return 'That does not look like a Gemini API key. Gemini keys start with AQ. or AIza and are 39 or more characters long.';
  return null;
}

export class WorkspaceService {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
    private readonly agents: AgentService,
    private readonly llm: LlmGateway,
    private readonly usage: UsageService,
    private readonly notifications: NotificationService,
    private readonly connections: ConnectionService,
    private readonly media?: MediaService,
    private readonly initialCreditsUsd: number = 0,
  ) {}

  /* ----------------------------------- access ----------------------------------- */

  /** Throws unless the user belongs to the workspace with at least `min` role. Returns their role. */
  requireRole(userId: string, workspaceId: string, min: Role = 'viewer'): Role {
    const m = this.db.get<{ role: Role }>('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    // 404 (not 403) so workspace ids can't be probed
    if (!m) throw notFound('Workspace');
    if (RANK[m.role] < RANK[min]) throw forbidden(min === 'owner' ? 'Only the workspace owner can do that.' : 'You need more permissions in this workspace to do that.');
    return m.role;
  }

  /* ----------------------------------- reads ----------------------------------- */

  private view(w: WorkspaceRow, role?: Role) {
    const settings = parseJson<{ brand?: { name?: string; color?: string }; aiProvider?: AiProviderId | null; aiModel?: string | null }>(w.settings_json, {});
    const brand = (settings.brand ?? {}) as { name?: string; color?: string };
    const creditBalanceUsd = Math.max(0, Math.round((Number(w.credit_balance_usd ?? 0) || 0) * 1_000_000) / 1_000_000);
    const creditsExhausted = creditBalanceUsd <= 0;
    return {
      id: w.id,
      name: w.name,
      businessType: w.business_type,
      description: w.description,
      website: w.website,
      timezone: w.timezone,
      aiTier: w.ai_tier,
      aiProvider: settings.aiProvider ?? null,
      aiModel: settings.aiModel ?? null,
      monthlyBudgetUsd: w.monthly_budget_usd,
      creditBalanceUsd,
      creditsExhausted,
      nonGeminiLocked: creditsExhausted,
      paused: Boolean(w.paused),
      ownGeminiKey: Boolean(w.gemini_key_enc || this.llm.externalGoogleKey(w.id)),
      aiKeySource: this.llm.keySource(w.id),
      createdAt: w.created_at,
      brand: { name: brand.name ?? '', color: brand.color ?? '' },
      role,
    };
  }

  row(id: string): WorkspaceRow {
    const w = this.db.get<WorkspaceRow>('SELECT * FROM workspaces WHERE id = ?', id);
    if (!w) throw notFound('Workspace');
    return w;
  }

  get(workspaceId: string, role?: Role) {
    return this.view(this.row(workspaceId), role);
  }

  listForUser(userId: string) {
    return this.db
      .all<WorkspaceRow & { role: Role }>('SELECT w.*, m.role FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.created_at', userId)
      .map((w) => this.view(w, w.role));
  }

  /* ----------------------------------- writes ----------------------------------- */

  create(userId: string, input: WorkspaceInput, actor: Actor) {
    const name = (input.name ?? '').trim();
    if (!name) throw badRequest('Give your workspace a name.');
    if (name.length > 80) throw badRequest('That name is too long.');
    const tz = input.timezone && isValidTimezone(input.timezone) ? input.timezone : 'UTC';
    const id = newId('ws');
    const now = nowIso();
    const startingCredits = Math.max(0, Math.round((this.initialCreditsUsd || 0) * 1_000_000) / 1_000_000);
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO workspaces (id, name, business_type, description, website, timezone, ai_tier, monthly_budget_usd, credit_balance_usd, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        name,
        input.businessType?.slice(0, 80) ?? null,
        input.description?.slice(0, 2000) ?? null,
        this.cleanWebsite(input.website),
        tz,
        input.aiTier ?? 'balanced',
        input.monthlyBudgetUsd !== undefined ? this.cleanBudget(input.monthlyBudgetUsd) : 10,
        startingCredits,
        userId,
        now,
        now,
      );
      if (startingCredits > 0) {
        this.db.run(
          `INSERT INTO credit_transactions (id, workspace_id, order_id, kind, amount_usd, balance_after_usd, description, provider, model, purpose, actor_user_id, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          newId('ctx'),
          id,
          null,
          'adjustment',
          startingCredits,
          startingCredits,
          'Starter AI workspace credits',
          'system',
          null,
          'initial_credits',
          userId,
          now,
        );
      }
      this.db.run('INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?,?,?,?)', id, userId, 'owner', now);
      this.agents.createManager(id, userId);
    });
    this.audit.log({ workspaceId: id, actor, action: 'workspace.created', target: { type: 'workspace', id }, detail: { name } });
    return this.get(id, 'owner');
  }

  private cleanWebsite(v?: string): string | null {
    if (!v || !v.trim()) return null;
    const t = v.trim();
    const withProto = /^https?:\/\//i.test(t) ? t : `https://${t}`;
    try {
      const u = new URL(withProto);
      return u.hostname.includes('.') ? u.toString().slice(0, 300) : null;
    } catch {
      throw badRequest('That website address does not look right.');
    }
  }

  private cleanBudget(n: number): number {
    if (!Number.isFinite(n) || n < 0 || n > 100000) throw badRequest('Enter a monthly budget between 0 and 100,000 US dollars (the app converts from your currency).');
    // Keep sub-cent precision: a small positive budget must never round down to 0, which means "no limit".
    return Math.round(n * 10000) / 10000;
  }

  update(workspaceId: string, patch: WorkspaceInput, actor: Actor) {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const set = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      args.push(v);
    };
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw badRequest('Give your workspace a name.');
      set('name', patch.name.trim().slice(0, 80));
    }
    if (patch.businessType !== undefined) set('business_type', patch.businessType.slice(0, 80) || null);
    if (patch.description !== undefined) set('description', patch.description.slice(0, 2000) || null);
    if (patch.website !== undefined) set('website', this.cleanWebsite(patch.website));
    if (patch.timezone !== undefined) {
      if (!isValidTimezone(patch.timezone)) throw badRequest('Unknown timezone.');
      set('timezone', patch.timezone);
    }
    if (patch.aiTier !== undefined) {
      if (!['smart', 'balanced', 'economy'].includes(patch.aiTier)) throw badRequest('Unknown AI quality level.');
      set('ai_tier', patch.aiTier);
    }
    if (patch.monthlyBudgetUsd !== undefined) set('monthly_budget_usd', this.cleanBudget(patch.monthlyBudgetUsd));
    if (sets.length) {
      set('updated_at', nowIso());
      this.db.run(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ?`, ...args, workspaceId);
      this.audit.log({ workspaceId, actor, action: 'workspace.updated', target: { type: 'workspace', id: workspaceId }, detail: Object.keys(patch) });
    }
    return this.get(workspaceId);
  }

  /** Kill switch: while paused, no AI call, task or automation step is allowed to run. */
  setPaused(workspaceId: string, paused: boolean, actor: Actor) {
    this.db.run('UPDATE workspaces SET paused = ?, updated_at = ? WHERE id = ?', paused ? 1 : 0, nowIso(), workspaceId);
    if (paused) {
      this.db.run(`UPDATE tasks SET status = 'cancelled', finished_at = ?, error = 'The workspace was paused.' WHERE workspace_id = ? AND status IN ('queued','waiting_approval')`, nowIso(), workspaceId);
    }
    this.audit.log({ workspaceId, actor, action: paused ? 'workspace.paused' : 'workspace.resumed', target: { type: 'workspace', id: workspaceId } });
    this.notifications.create({
      workspaceId,
      kind: 'workspace',
      title: paused ? 'AI team paused' : 'AI team resumed',
      body: paused ? 'Your AI employees will not act until someone resumes the workspace.' : 'Your AI employees are working again.',
    });
    return this.get(workspaceId);
  }

  async setGeminiKey(workspaceId: string, key: string | null, actor: Actor) {
    if (key === null || key.trim() === '') {
      this.db.run('UPDATE workspaces SET gemini_key_enc = NULL, updated_at = ? WHERE id = ?', nowIso(), workspaceId);
    } else {
      const k = key.trim();
      const bad = geminiKeyProblem(k);
      if (bad) throw badRequest(bad);
      await this.llm.validateKey(k);
      this.db.run('UPDATE workspaces SET gemini_key_enc = ?, updated_at = ? WHERE id = ?', this.box.encrypt(k, `ws-gemini:${workspaceId}`), nowIso(), workspaceId);
    }
    this.llm.forgetKey();
    this.audit.log({ workspaceId, actor, action: key ? 'workspace.ai_key_set' : 'workspace.ai_key_removed', target: { type: 'workspace', id: workspaceId } });
    return this.get(workspaceId);
  }

  setAiProvider(workspaceId: string, provider: string | null, actor: Actor, model?: string | null) {
    if (provider && provider !== 'google' && this.usage.creditState(workspaceId).creditsExhausted) {
      throw new BudgetError(
        `Your AI credits reached 0, so "${provider}" and all non-Gemini keys are locked. Add Razorpay credits to unlock them, or use your workspace Gemini key.`,
        'credits',
      );
    }
    if (provider && !this.llm.isProviderAvailable(workspaceId, provider)) {
      throw badRequest('That AI provider is not configured on the server.');
    }
    const cleanModel = provider ? (model?.trim() || null) : null;
    this.patchSettings(workspaceId, { aiProvider: provider as AiProviderId | null, aiModel: cleanModel });
    this.audit.log({
      workspaceId,
      actor,
      action: 'workspace.ai_provider_set',
      target: { type: 'workspace', id: workspaceId },
      detail: { provider: provider ?? 'auto', model: cleanModel },
    });
    return this.get(workspaceId);
  }

  /** Gives another workspace the same AI key (an agency using one key for its clients). The key never leaves the server. */
  copyAiKey(fromWorkspaceId: string, toWorkspaceId: string, actor: Actor): boolean {
    const from = this.row(fromWorkspaceId);
    const key = from.gemini_key_enc
      ? this.box.decrypt(from.gemini_key_enc, `ws-gemini:${fromWorkspaceId}`)
      : this.llm.externalGoogleKey(fromWorkspaceId);
    if (!key) return false;
    this.db.run('UPDATE workspaces SET gemini_key_enc = ?, updated_at = ? WHERE id = ?', this.box.encrypt(key, `ws-gemini:${toWorkspaceId}`), nowIso(), toWorkspaceId);
    this.llm.forgetKey();
    this.audit.log({ workspaceId: toWorkspaceId, actor, action: 'workspace.ai_key_set', target: { type: 'workspace', id: toWorkspaceId }, detail: { copiedFromYourOtherWorkspace: true } });
    return true;
  }

  async remove(workspaceId: string, actor: Actor): Promise<void> {
    for (const c of this.db.all<{ id: string }>('SELECT id FROM connections WHERE workspace_id = ?', workspaceId)) {
      try {
        await this.connections.disconnect(workspaceId, c.id, actor);
      } catch {
        /* best effort: remote cleanup must not block deletion */
      }
    }
    if (this.media) {
      try {
        await this.media.purgeWorkspace(workspaceId);
      } catch {
        /* best effort: media cleanup must not block deletion */
      }
    }
    this.audit.log({ workspaceId, actor, action: 'workspace.deleted', target: { type: 'workspace', id: workspaceId } });
    // The audit trail is append-only and keeps its rows; everything else cascades.
    this.db.run('DELETE FROM workspaces WHERE id = ?', workspaceId);
  }

  /* ----------------------------------- members ----------------------------------- */

  listMembers(workspaceId: string) {
    return this.db
      .all<{ user_id: string; role: Role; created_at: string; email: string; name: string; avatar_url: string | null }>(
        'SELECT m.user_id, m.role, m.created_at, u.email, u.name, u.avatar_url FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at',
        workspaceId,
      )
      .map((m) => ({ userId: m.user_id, role: m.role, joinedAt: m.created_at, email: m.email, name: m.name, avatarUrl: m.avatar_url }));
  }

  private ownerCount(workspaceId: string): number {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM members WHERE workspace_id = ? AND role = 'owner'`, workspaceId)?.n ?? 0;
  }

  changeRole(workspaceId: string, actorRole: Role, targetUserId: string, role: Role, actor: Actor): void {
    if (!(role in RANK)) throw badRequest('Unknown role.');
    const cur = this.db.get<{ role: Role }>('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', workspaceId, targetUserId);
    if (!cur) throw notFound('Member');
    if ((role === 'owner' || cur.role === 'owner') && actorRole !== 'owner') throw forbidden('Only an owner can change owners.');
    // Like removing someone: an admin cannot change another admin's role (only an owner can), though they may step down themselves.
    if (cur.role === 'admin' && actorRole !== 'owner' && actor.id !== targetUserId) throw forbidden('Only an owner can change an admin’s role.');
    if (cur.role === 'owner' && role !== 'owner' && this.ownerCount(workspaceId) <= 1) throw conflict('A workspace needs at least one owner. Make someone else an owner first.');
    this.db.run('UPDATE members SET role = ? WHERE workspace_id = ? AND user_id = ?', role, workspaceId, targetUserId);
    this.audit.log({ workspaceId, actor, action: 'member.role_changed', target: { type: 'user', id: targetUserId }, detail: { role } });
  }

  removeMember(workspaceId: string, actorRole: Role, targetUserId: string, actor: Actor): void {
    const cur = this.db.get<{ role: Role }>('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', workspaceId, targetUserId);
    if (!cur) throw notFound('Member');
    const self = actor.id === targetUserId;
    if (cur.role === 'owner' && this.ownerCount(workspaceId) <= 1) throw conflict('You are the only owner. Make someone else an owner (or delete the workspace) first.');
    if (!self && RANK[cur.role] >= RANK[actorRole] && actorRole !== 'owner') throw forbidden('You can only remove people with a lower role than yours.');
    this.db.run('DELETE FROM members WHERE workspace_id = ? AND user_id = ?', workspaceId, targetUserId);
    this.audit.log({ workspaceId, actor, action: self ? 'member.left' : 'member.removed', target: { type: 'user', id: targetUserId } });
  }

  /* ----------------------------------- invites ----------------------------------- */

  /** Returns the raw token once: the caller builds the link. Only a hash is stored. */
  invite(workspaceId: string, invitedBy: string, email: string, role: 'admin' | 'member' | 'viewer', actor: Actor): { id: string; token: string; email: string; role: string; expiresAt: string } {
    const e = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw badRequest('Enter a valid email address.');
    if (!['admin', 'member', 'viewer'].includes(role)) throw badRequest('Unknown role.');
    const already = this.db.get('SELECT 1 AS x FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.email = ?', workspaceId, e);
    if (already) throw conflict('That person is already in this workspace.');
    this.db.run('DELETE FROM invites WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL', workspaceId, e);
    const token = randomToken(32);
    const id = newId('inv');
    const expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString();
    this.db.run('INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?)', id, workspaceId, e, role, sha256Hex(token), invitedBy, expiresAt, nowIso());
    this.audit.log({ workspaceId, actor, action: 'member.invited', target: { type: 'invite', id }, detail: { email: e, role } });
    return { id, token, email: e, role, expiresAt };
  }

  listInvites(workspaceId: string) {
    return this.db
      .all<any>('SELECT id, email, role, expires_at, created_at FROM invites WHERE workspace_id = ? AND accepted_at IS NULL AND expires_at > ? ORDER BY created_at DESC', workspaceId, nowIso())
      .map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expires_at, createdAt: i.created_at }));
  }

  revokeInvite(workspaceId: string, id: string, actor: Actor): void {
    const r = this.db.run('DELETE FROM invites WHERE id = ? AND workspace_id = ? AND accepted_at IS NULL', id, workspaceId);
    if (!r.changes) throw notFound('Invite');
    this.audit.log({ workspaceId, actor, action: 'member.invite_revoked', target: { type: 'invite', id } });
  }

  /** Public preview of an invite (used by the sign-up page). Reveals only the workspace name and invited email. */
  previewInvite(token: string) {
    const i = this.db.get<any>('SELECT i.email, i.role, i.expires_at, w.name AS workspace_name FROM invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ? AND i.accepted_at IS NULL', sha256Hex(token));
    if (!i || new Date(i.expires_at).getTime() < Date.now()) throw new AppError(404, 'invite_invalid', 'This invite link is invalid or has expired. Ask for a new one.');
    return { email: i.email as string, role: i.role as string, workspaceName: i.workspace_name as string };
  }

  acceptInvite(token: string, user: { id: string; email: string; name: string }): { workspaceId: string } {
    const i = this.db.get<{ id: string; workspace_id: string; email: string; role: string; expires_at: string }>('SELECT * FROM invites WHERE token_hash = ? AND accepted_at IS NULL', sha256Hex(token));
    if (!i || new Date(i.expires_at).getTime() < Date.now()) throw new AppError(404, 'invite_invalid', 'This invite link is invalid or has expired. Ask for a new one.');
    if (i.email.toLowerCase() !== user.email.toLowerCase()) throw forbidden(`This invite was sent to ${i.email}. Sign in with that email to accept it.`);
    this.db.tx(() => {
      this.db.run('INSERT OR IGNORE INTO members (workspace_id, user_id, role, created_at) VALUES (?,?,?,?)', i.workspace_id, user.id, i.role, nowIso());
      this.db.run('UPDATE invites SET accepted_at = ? WHERE id = ?', nowIso(), i.id);
    });
    this.audit.log({ workspaceId: i.workspace_id, actor: { type: 'user', id: user.id, name: user.name }, action: 'member.joined', target: { type: 'user', id: user.id }, detail: { role: i.role } });
    return { workspaceId: i.workspace_id };
  }

  /* ----------------------------------- overview ----------------------------------- */

  usageSummary(workspaceId: string) {
    return this.usage.summary(workspaceId);
  }

  settings(workspaceId: string): Record<string, unknown> {
    return parseJson(this.row(workspaceId).settings_json, {});
  }

  patchSettings(workspaceId: string, patch: Record<string, unknown>): Record<string, unknown> {
    const merged = { ...this.settings(workspaceId), ...patch };
    this.db.run('UPDATE workspaces SET settings_json = ?, updated_at = ? WHERE id = ?', toJson(merged), nowIso(), workspaceId);
    return merged;
  }
}
