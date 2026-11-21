import crypto from 'node:crypto';
import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { randomToken, sha256Hex, type SecretBox } from '../lib/crypto.ts';
import { AppError, badRequest, forbidden, notFound } from '../lib/errors.ts';
import type { AuditService } from './audit.ts';
import { publicUser, type SessionUser } from './auth.ts';
import type { WorkspaceService } from './workspaces.ts';

/** Letters and digits that cannot be mistaken for each other, and no vowels, so a code never spells a word. */
const CODE_CHARS = 'BCDFGHJKLMNPQRSTVWXZ23456789';
const DEVICE_TTL_MS = 10 * 60_000;
const POLL_INTERVAL_SEC = 3;
const TOKEN_TTL_DAYS = 90;
const MAX_TOKENS_PER_PERSON = 10;
const MAX_PENDING_CODES = 500;
export const TOKEN_PREFIX = 'ahp_';

export interface ApiTokenInfo {
  id: string;
  workspaceId: string;
  client: string;
}

/**
 * What a developer token may call, by method and path (relative to /api). Everything else is refused before any route
 * runs, so a token that leaks from an editor can never reach billing, members, connections, admin, or another
 * workspace. The AI Engineer is fully open to it; the team's work is read-only.
 */
export function tokenMayCall(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (/^\/w\/[^/]+\/engineer(\/|$)/.test(path)) return true;
  if (m !== 'GET' && m !== 'HEAD') return false;
  return (
    path === '/dev/whoami' ||
    /^\/w\/[^/]+\/agents\/?$/.test(path) ||
    /^\/w\/[^/]+\/automations\/?$/.test(path) ||
    /^\/w\/[^/]+\/automations\/[^/]+\/?$/.test(path) ||
    /^\/w\/[^/]+\/runs\/?$/.test(path) ||
    /^\/w\/[^/]+\/runs\/[^/]+\/?$/.test(path)
  );
}

interface DeviceRow {
  id: string;
  device_hash: string;
  user_code: string;
  client: string;
  name: string;
  status: 'pending' | 'approved' | 'denied' | 'collected';
  user_id: string | null;
  workspace_id: string | null;
  token_id: string | null;
  token_enc: string | null;
  last_polled_at: string | null;
  created_at: string;
  expires_at: string;
}

interface TokenRow {
  id: string;
  user_id: string;
  workspace_id: string;
  name: string;
  client: string;
  token_hash: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
}

const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');
const prettyCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

/**
 * Personal access tokens for tools outside the website, and the sign-in handshake that hands one to a tool.
 * The tool never sees the person's password or their browser session; it gets a narrow, revocable token.
 */
export class DevAccess {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: Config,
    private readonly audit: AuditService,
    private readonly workspaces: WorkspaceService,
  ) {}

  /* ------------------------------ the handshake ------------------------------ */

  /** Step 1, from the tool (no sign-in): get a code to show the person. */
  startDevice(input: { client: string; name?: string }): { deviceCode: string; userCode: string; verifyPath: string; expiresInSec: number; intervalSec: number } {
    const pending = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM device_codes WHERE status = 'pending' AND expires_at > ?`, nowIso())?.n ?? 0;
    if (pending >= MAX_PENDING_CODES) throw new AppError(503, 'busy', 'Too many sign-ins are waiting right now. Try again in a few minutes.');
    const client = input.client === 'vscode' ? 'vscode' : 'cli';
    const name = (input.name ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) || (client === 'vscode' ? 'VS Code' : 'A tool');
    const deviceCode = randomToken(32);
    let userCode = '';
    for (let tries = 0; tries < 8; tries++) {
      let c = '';
      for (let i = 0; i < 8; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      if (!this.db.get('SELECT 1 FROM device_codes WHERE user_code = ?', c)) {
        userCode = c;
        break;
      }
    }
    if (!userCode) throw new AppError(503, 'busy', 'Could not make a code. Try again.');
    const now = Date.now();
    this.db.run(
      'INSERT INTO device_codes (id, device_hash, user_code, client, name, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
      `dev_${randomToken(9)}`,
      sha256Hex(deviceCode),
      userCode,
      client,
      name,
      'pending',
      new Date(now).toISOString(),
      new Date(now + DEVICE_TTL_MS).toISOString(),
    );
    return { deviceCode, userCode: prettyCode(userCode), verifyPath: `/connect/vscode?code=${prettyCode(userCode)}`, expiresInSec: DEVICE_TTL_MS / 1000, intervalSec: POLL_INTERVAL_SEC };
  }

  private byUserCode(userCode: string): DeviceRow | undefined {
    const c = normalizeCode(userCode);
    if (c.length !== 8) return undefined;
    return this.db.get<DeviceRow>('SELECT * FROM device_codes WHERE user_code = ?', c);
  }

  /** What the approval page shows: who is asking, and whether the code is still good. */
  lookup(userCode: string): { userCode: string; client: string; name: string; valid: boolean; reason?: string } {
    const row = this.byUserCode(userCode);
    if (!row) return { userCode, client: '', name: '', valid: false, reason: 'That code was not found. Start the sign-in again from your editor.' };
    const base = { userCode: prettyCode(row.user_code), client: row.client, name: row.name };
    if (new Date(row.expires_at).getTime() <= Date.now()) return { ...base, valid: false, reason: 'That code has expired. Start the sign-in again from your editor.' };
    if (row.status !== 'pending') return { ...base, valid: false, reason: row.status === 'denied' ? 'That sign-in was declined.' : 'That code was already used.' };
    return { ...base, valid: true };
  }

  /** Step 2, from the website while signed in: the person says yes and picks the workspace. */
  approve(user: SessionUser, userCode: string, workspaceId: string): { workspaceId: string } {
    const row = this.byUserCode(userCode);
    if (!row || row.status !== 'pending' || new Date(row.expires_at).getTime() <= Date.now()) throw badRequest('That code is not valid any more. Start the sign-in again from your editor.');
    // A viewer can read things but not ask the AI to build; there is nothing useful a token could do for them.
    this.workspaces.requireRole(user.id, workspaceId, 'member');
    const token = TOKEN_PREFIX + randomToken(32);
    const tokenId = `tok_${randomToken(9)}`;
    const now = new Date();
    this.db.tx(() => {
      // Keep the list tidy: when someone connects an eleventh editor, the oldest stops working.
      const live = this.db.all<{ id: string }>('SELECT id FROM api_tokens WHERE user_id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC', user.id, workspaceId, nowIso());
      for (const old of live.slice(MAX_TOKENS_PER_PERSON - 1)) this.db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', nowIso(), old.id);
      this.db.run(
        'INSERT INTO api_tokens (id, user_id, workspace_id, name, client, token_hash, prefix, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
        tokenId,
        user.id,
        workspaceId,
        row.name,
        row.client,
        sha256Hex(token),
        token.slice(0, 8),
        now.toISOString(),
        new Date(now.getTime() + TOKEN_TTL_DAYS * 86_400_000).toISOString(),
      );
      this.db.run(`UPDATE device_codes SET status = 'approved', user_id = ?, workspace_id = ?, token_id = ?, token_enc = ? WHERE id = ?`, user.id, workspaceId, tokenId, this.box.encrypt(token, `device:${row.id}`), row.id);
    });
    this.audit.log({ workspaceId, actor: { type: 'user', id: user.id, name: user.name }, action: 'devtoken.create', target: { type: 'api_token', id: tokenId }, detail: { client: row.client, name: row.name } });
    return { workspaceId };
  }

  deny(userCode: string): void {
    const row = this.byUserCode(userCode);
    if (row && row.status === 'pending') this.db.run(`UPDATE device_codes SET status = 'denied' WHERE id = ?`, row.id);
  }

  /** Step 3, from the tool: ask whether the person has said yes yet. The token is handed over exactly once. */
  collect(deviceCode: string): { status: 'pending' | 'slow_down' | 'denied' | 'expired' | 'approved'; token?: string; workspace?: { id: string; name: string }; user?: { id: string; name: string; email: string }; expiresAt?: string } {
    if (!deviceCode || deviceCode.length < 20 || deviceCode.length > 100) return { status: 'expired' };
    const row = this.db.get<DeviceRow>('SELECT * FROM device_codes WHERE device_hash = ?', sha256Hex(deviceCode));
    if (!row) return { status: 'expired' };
    const now = Date.now();
    if (row.status === 'collected') return { status: 'expired' };
    if (row.status === 'denied') return { status: 'denied' };
    if (new Date(row.expires_at).getTime() <= now && row.status === 'pending') return { status: 'expired' };
    if (row.status === 'pending') {
      const last = row.last_polled_at ? new Date(row.last_polled_at).getTime() : 0;
      this.db.run('UPDATE device_codes SET last_polled_at = ? WHERE id = ?', new Date(now).toISOString(), row.id);
      return { status: now - last < (POLL_INTERVAL_SEC - 1) * 1000 ? 'slow_down' : 'pending' };
    }
    // approved: hand over the token once, then forget it
    const out = this.db.tx(() => {
      const fresh = this.db.get<DeviceRow>('SELECT * FROM device_codes WHERE id = ?', row.id);
      if (!fresh || fresh.status !== 'approved' || !fresh.token_enc) return null;
      this.db.run(`UPDATE device_codes SET status = 'collected', token_enc = NULL WHERE id = ?`, row.id);
      return this.box.decrypt(fresh.token_enc, `device:${row.id}`);
    });
    if (!out) return { status: 'expired' };
    const tok = this.db.get<TokenRow>('SELECT * FROM api_tokens WHERE id = ?', row.token_id);
    const u = this.db.get<{ id: string; name: string; email: string }>('SELECT id, name, email FROM users WHERE id = ?', row.user_id);
    const w = this.db.get<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE id = ?', row.workspace_id);
    return { status: 'approved', token: out, workspace: w, user: u, expiresAt: tok?.expires_at };
  }

  /* ------------------------------ using a token ------------------------------ */

  /** The person and workspace behind a token, or null (unknown, revoked, expired, or no longer a member). */
  resolve(token: string): { user: SessionUser; token: ApiTokenInfo } | null {
    if (!token.startsWith(TOKEN_PREFIX) || token.length < 30 || token.length > 120) return null;
    const row = this.db.get<TokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', sha256Hex(token));
    if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
    const member = this.db.get('SELECT 1 FROM members WHERE workspace_id = ? AND user_id = ?', row.workspace_id, row.user_id);
    if (!member) return null;
    const u = this.db.get<any>('SELECT * FROM users WHERE id = ?', row.user_id);
    if (!u) return null;
    const last = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
    if (Date.now() - last > 60_000) this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), row.id);
    // A token never carries platform-admin powers, whatever the person is allowed to do on the website.
    return { user: { ...publicUser(u), isPlatformAdmin: false, sessionId: `token:${row.id}` }, token: { id: row.id, workspaceId: row.workspace_id, client: row.client } };
  }

  /* ------------------------------ managing tokens ------------------------------ */

  /** Tokens for the workspace: a person sees their own; an owner or admin sees everyone's. */
  list(workspaceId: string, userId: string, all: boolean) {
    const rows = this.db.all<TokenRow & { user_name: string }>(
      `SELECT t.*, u.name AS user_name FROM api_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.workspace_id = ? AND t.revoked_at IS NULL AND t.expires_at > ? ${all ? '' : 'AND t.user_id = ?'} ORDER BY t.created_at DESC`,
      ...(all ? [workspaceId, nowIso()] : [workspaceId, nowIso(), userId]),
    );
    return rows.map((r) => ({ id: r.id, name: r.name, client: r.client, prefix: r.prefix, person: r.user_name, mine: r.user_id === userId, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at }));
  }

  revoke(workspaceId: string, id: string, actor: { id: string; name: string }, isAdmin: boolean): void {
    const row = this.db.get<TokenRow>('SELECT * FROM api_tokens WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!row || row.revoked_at) throw notFound('That connection');
    if (row.user_id !== actor.id && !isAdmin) throw forbidden('You can only disconnect your own editors.');
    this.db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', nowIso(), id);
    this.audit.log({ workspaceId, actor: { type: 'user', id: actor.id, name: actor.name }, action: 'devtoken.revoke', target: { type: 'api_token', id } });
  }

  /** Housekeeping: old codes and long-dead tokens. */
  purge(): number {
    const a = this.db.run('DELETE FROM device_codes WHERE expires_at <= ?', new Date(Date.now() - 3_600_000).toISOString()).changes;
    const b = this.db.run('DELETE FROM api_tokens WHERE (revoked_at IS NOT NULL AND revoked_at <= ?) OR expires_at <= ?', new Date(Date.now() - 30 * 86_400_000).toISOString(), new Date(Date.now() - 30 * 86_400_000).toISOString()).changes;
    return a + b;
  }
}
