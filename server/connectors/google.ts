import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import type { ActionContext, ConnectorEnv, OAuthDef } from './types.ts';

export const GOOGLE_IDENTITY_SCOPES = ['openid', 'email', 'profile'];

/** One OAuth app (Google Cloud project) powers Gmail, Sheets, Drive and Calendar; each connection asks only for its own scopes. */
export function googleOAuth(scopes: string[]): OAuthDef {
  return {
    family: 'google',
    platformKeys: { id: 'google.client_id', secret: 'google.client_secret' },
    scopes: [...GOOGLE_IDENTITY_SCOPES, ...scopes],
    pkce: true,
    buildAuthUrl: ({ env, clientId, redirectUri, state, challenge, scopes: s }) => {
      const u = new URL(env.endpoints.googleAuth);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', s.join(' '));
      u.searchParams.set('state', state);
      u.searchParams.set('access_type', 'offline');
      u.searchParams.set('prompt', 'consent');
      u.searchParams.set('include_granted_scopes', 'false');
      if (challenge) {
        u.searchParams.set('code_challenge', challenge);
        u.searchParams.set('code_challenge_method', 'S256');
      }
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code, verifier }) => {
      const t = await api<any>(env.fetch, env.endpoints.googleToken, {
        method: 'POST',
        form: { code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier },
      });
      if (!t?.access_token) throw new AppError(502, 'google_error', 'Google did not return an access token.');
      const info = await api<any>(env.fetch, env.endpoints.googleUserinfo, { headers: { authorization: `Bearer ${t.access_token}` } });
      return {
        credentials: {
          accessToken: t.access_token,
          refreshToken: t.refresh_token,
          expiresAt: new Date(Date.now() + Number(t.expires_in ?? 3600) * 1000).toISOString(),
        },
        account: { id: String(info.sub || info.email), name: info.email || info.name || 'Google account', meta: { email: info.email, name: info.name, picture: info.picture, emailVerified: info.email_verified === true || info.email_verified === 'true' } },
      };
    },
    refresh: async ({ env, clientId, clientSecret, credentials }) => {
      if (!credentials.refreshToken) throw new AppError(401, 'google_token_invalid', 'Google access expired and cannot be renewed. Reconnect the app.');
      const t = await api<any>(env.fetch, env.endpoints.googleToken, {
        method: 'POST',
        form: { client_id: clientId, client_secret: clientSecret, refresh_token: credentials.refreshToken, grant_type: 'refresh_token' },
      });
      return {
        ...credentials,
        accessToken: t.access_token,
        refreshToken: t.refresh_token || credentials.refreshToken,
        expiresAt: new Date(Date.now() + Number(t.expires_in ?? 3600) * 1000).toISOString(),
      };
    },
  };
}

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const status = e.status;
  const reason = (e.body as any)?.error?.errors?.[0]?.reason || (e.body as any)?.error?.status;
  if (status === 401) return new AppError(401, 'google_token_invalid', 'Google rejected the access token. Reconnect the app.');
  if (status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(`${reason} ${e.message}`)) {
    return new AppError(403, 'google_api_disabled', `That Google API is not enabled for your Google Cloud project: ${e.message}`);
  }
  if (status === 403 && /insufficient|scope/i.test(`${reason} ${e.message}`)) {
    return new AppError(403, 'google_scope', 'Google did not grant the permission needed for this. Disconnect and connect the app again, approving all requested access.');
  }
  if (status === 403 && /rateLimit|quota/i.test(`${reason} ${e.message}`)) return new AppError(429, 'google_rate_limited', 'Google rate limit reached. It will retry shortly.');
  if (status === 404) return new AppError(404, 'google_not_found', `Google could not find that item: ${e.message}`);
  if (status === 429) return new AppError(429, 'google_rate_limited', 'Google rate limit reached. It will retry shortly.');
  return new AppError(502, 'google_error', `Google error: ${e.message}`);
}

export async function gapi<T = any>(
  ctx: Pick<ActionContext, 'fetch' | 'credentials'> | { fetch: ConnectorEnv['fetch']; credentials: { accessToken: string } },
  url: string,
  req: Parameters<typeof api>[2] = {},
): Promise<T> {
  try {
    return await api<T>(ctx.fetch, url, { ...req, headers: { authorization: `Bearer ${ctx.credentials.accessToken}`, ...(req.headers || {}) } });
  } catch (e) {
    throw friendly(e);
  }
}

/** Accepts a bare id or a full Google Docs/Sheets/Drive URL and returns the id. */
export function googleIdFrom(input: string): string {
  const s = String(input || '').trim();
  const m = /\/d\/([a-zA-Z0-9_-]{10,})/.exec(s) || /[?&]id=([a-zA-Z0-9_-]{10,})/.exec(s) || /\/folders\/([a-zA-Z0-9_-]{10,})/.exec(s);
  return m ? m[1] : s;
}
