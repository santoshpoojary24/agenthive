import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { pkcePair, randomToken } from '../lib/crypto.ts';
import { AppError, badRequest } from '../lib/errors.ts';
import { getConnector, GOOGLE_LOGIN, OAUTH_FAMILIES } from '../connectors/registry.ts';
import type { OAuthDef } from '../connectors/types.ts';
import type { Actor } from './audit.ts';
import type { ConnectionService, ConnectionView } from './connections.ts';
import type { PlatformSettings } from './settings.ts';

const STATE_TTL_MS = 10 * 60 * 1000;

export type OAuthOutcome =
  | { kind: 'connect'; connection: ConnectionView; notice?: string; returnTo: string; workspaceId: string }
  | { kind: 'login'; identity: { sub: string; email: string; name: string; picture?: string }; returnTo: string };

export class OAuthService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly settings: PlatformSettings,
    private readonly connections: ConnectionService,
  ) {}

  /** Redirect URI registered with the provider. APP_URL wins; otherwise derived from the incoming request. */
  redirectUri(family: string, requestBase: string): string {
    return `${(this.config.appUrl ?? requestBase).replace(/\/+$/, '')}/api/oauth/callback/${family}`;
  }

  /** Details the admin needs to register the app at the provider. */
  setupInfo(requestBase: string) {
    return Object.entries(OAUTH_FAMILIES).map(([family, info]) => ({ family, ...info, redirectUri: this.redirectUri(family, requestBase) }));
  }

  private creds(def: OAuthDef): { id: string; secret: string } {
    const id = this.settings.get(def.platformKeys.id);
    const secret = this.settings.get(def.platformKeys.secret);
    if (!id || !secret) {
      const fam = OAUTH_FAMILIES[def.family]?.label ?? def.family;
      throw new AppError(
        409,
        'oauth_not_configured',
        `One-click sign-in for ${fam} isn’t set up on this server yet. An admin can add the ${fam} app credentials in Settings → Platform (takes about two minutes).`,
      );
    }
    return { id, secret };
  }

  private begin(def: OAuthDef, args: { provider: string; purpose: 'connect' | 'login'; workspaceId?: string; userId?: string; returnTo?: string; requestBase: string }) {
    const { id } = this.creds(def);
    const state = randomToken(32);
    const pkce = def.pkce ? pkcePair() : undefined;
    const redirectUri = this.redirectUri(def.family, args.requestBase);
    const now = Date.now();
    this.db.run('DELETE FROM oauth_states WHERE expires_at < ?', new Date(now).toISOString());
    this.db.run(
      `INSERT INTO oauth_states (state, purpose, provider, workspace_id, user_id, code_verifier, redirect_uri, return_to, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      state,
      args.purpose,
      args.provider,
      args.workspaceId ?? null,
      args.userId ?? null,
      pkce?.verifier ?? null,
      redirectUri,
      safeReturn(args.returnTo),
      nowIso(),
      new Date(now + STATE_TTL_MS).toISOString(),
    );
    const url = def.buildAuthUrl({
      env: this.connections.env(),
      clientId: id,
      redirectUri,
      state,
      challenge: pkce?.challenge,
      scopes: def.scopes,
    });
    return { url, state };
  }

  startConnect(args: { provider: string; workspaceId: string; userId: string; returnTo?: string; requestBase: string }) {
    const def = getConnector(args.provider);
    if (!def?.oauth) throw badRequest('This app does not support one-click sign-in.');
    return this.begin(def.oauth, { ...args, purpose: 'connect' });
  }

  startLogin(args: { returnTo?: string; requestBase: string }) {
    return this.begin(GOOGLE_LOGIN, { provider: 'google_login', purpose: 'login', returnTo: args.returnTo, requestBase: args.requestBase });
  }

  /** Completes either flow. `cookieState` must equal the state in the URL (binds the flow to the browser that began it). */
  async complete(args: { family: string; code: string; state: string; cookieState?: string }): Promise<OAuthOutcome> {
    const row = this.db.get<any>('SELECT * FROM oauth_states WHERE state = ?', args.state);
    // single use, always
    this.db.run('DELETE FROM oauth_states WHERE state = ?', args.state);
    if (!row || new Date(row.expires_at).getTime() < Date.now()) throw badRequest('This sign-in link expired. Please start again.');
    if (!args.cookieState || args.cookieState !== args.state) throw badRequest('This sign-in was started in a different browser. Please start again from AgentHive.');

    const def = row.purpose === 'login' ? GOOGLE_LOGIN : getConnector(row.provider)?.oauth;
    if (!def || def.family !== args.family) throw badRequest('Unexpected sign-in response.');
    const { id, secret } = this.creds(def);
    const result = await def.exchange({
      env: this.connections.env(),
      clientId: id,
      clientSecret: secret,
      redirectUri: row.redirect_uri,
      code: args.code,
      verifier: row.code_verifier ?? undefined,
    });

    if (row.purpose === 'login') {
      const m = (result.account.meta ?? {}) as Record<string, any>;
      const email = String(m.email || '').toLowerCase();
      if (!email) throw badRequest('Google did not share an email address.');
      // Only an address Google has confirmed belongs to this person may sign them in or be matched to an account.
      if (m.emailVerified !== true) throw badRequest('Google has not confirmed that this email address is yours, so it cannot be used to sign in. Verify it with Google, or sign up with a password instead.');
      return { kind: 'login', identity: { sub: result.account.id, email, name: String(m.name || email.split('@')[0]), picture: m.picture }, returnTo: row.return_to || '/' };
    }

    const actor: Actor = { type: 'user', id: row.user_id ?? undefined };
    const saved = await this.connections.saveOAuthConnection(row.workspace_id, row.user_id, row.provider, result, def.scopes, actor);
    return { kind: 'connect', connection: saved.connection, notice: saved.notice, returnTo: row.return_to || '/apps', workspaceId: row.workspace_id };
  }
}

/** Only allow same-site relative paths as post-login destinations. */
export function safeReturn(p?: string | null): string {
  if (!p || !p.startsWith('/') || p.startsWith('//') || p.includes('\\')) return '/';
  return p.slice(0, 300);
}
