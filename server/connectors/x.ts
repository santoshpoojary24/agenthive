import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ConnectorDef, type ConnectorEnv, type Credentials } from './types.ts';

const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'];

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const body: any = e.body ?? {};
  const detail = String(body.detail ?? body.title ?? e.message ?? '');
  if (e.status === 401) return new AppError(401, 'x_token_invalid', 'X rejected the saved sign-in. Connect X again.');
  if (e.status === 402 || /credits|CreditsDepleted/i.test(`${body.title} ${detail}`)) return new AppError(402, 'x_no_credits', 'X says this developer account has no credits left. X charges for each post made through its API. Add credits in the X developer portal, then try again.');
  if (e.status === 403 && /duplicate/i.test(detail)) return new AppError(400, 'x_error', 'X refused this post because it is the same as a recent one. Change the wording.');
  if (e.status === 403) return new AppError(403, 'x_forbidden', `X did not allow this: ${detail || 'the app does not have permission to post'}. Check the app has “Read and write” permission in the X developer portal and reconnect.`);
  if (e.status === 429) return new AppError(429, 'x_rate_limited', `X says too many requests${e.retryAfterSec ? ` (try again in ${e.retryAfterSec}s)` : ''}.`);
  return new AppError(502, 'x_error', `X error: ${detail}`);
}

async function tokenCall(env: ConnectorEnv, clientId: string, clientSecret: string, form: Record<string, string>) {
  try {
    return await api<any>(env.fetch, `${env.endpoints.xApi}/2/oauth2/token`, { method: 'POST', headers: { authorization: basic(clientId, clientSecret) }, form });
  } catch (e) {
    if (e instanceof UpstreamError && e.status === 400) throw new AppError(400, 'bad_request', `X did not accept the sign-in: ${String((e.body as any)?.error_description ?? e.message)}`);
    throw friendly(e);
  }
}

const toCreds = (t: any, prev?: Credentials): Credentials => ({
  accessToken: String(t.access_token),
  refreshToken: t.refresh_token ?? prev?.refreshToken,
  expiresAt: new Date(Date.now() + Number(t.expires_in ?? 7200) * 1000).toISOString(),
});

export const x: ConnectorDef = {
  key: 'x',
  name: 'X (Twitter)',
  category: 'Social & video',
  description: 'Publish posts and replies to your X account. X charges a small fee per post made through its API.',
  color: '#111111',
  icon: 'AtSign',

  oauth: {
    family: 'x',
    platformKeys: { id: 'x.client_id', secret: 'x.client_secret' },
    scopes: SCOPES,
    pkce: true,
    buildAuthUrl: ({ env, clientId, redirectUri, state, challenge, scopes }) => {
      const u = new URL(env.endpoints.xAuth);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', scopes.join(' '));
      u.searchParams.set('state', state);
      if (challenge) {
        u.searchParams.set('code_challenge', challenge);
        u.searchParams.set('code_challenge_method', 'S256');
      }
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code, verifier }) => {
      const t = await tokenCall(env, clientId, clientSecret, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier ?? '', client_id: clientId });
      if (!t?.access_token) throw new AppError(502, 'x_error', 'X did not return an access token.');
      let me: any;
      try {
        me = await api<any>(env.fetch, `${env.endpoints.xApi}/2/users/me`, { headers: { authorization: `Bearer ${t.access_token}` } });
      } catch (e) {
        throw friendly(e);
      }
      const u = me?.data ?? {};
      if (!u.id) throw new AppError(502, 'x_error', 'X did not say which account this is.');
      return { credentials: toCreds(t), account: { id: String(u.id), name: u.username ? `@${u.username}` : String(u.name ?? u.id), meta: { username: u.username, displayName: u.name } } };
    },
    // X rotates the refresh token every time it is used, so the new one must be saved.
    refresh: async ({ env, clientId, clientSecret, credentials }) => {
      if (!credentials.refreshToken) throw new AppError(401, 'x_token_invalid', 'X sign-in expired and cannot be renewed. Connect X again.');
      const t = await tokenCall(env, clientId, clientSecret, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken, client_id: clientId });
      if (!t?.access_token) throw new AppError(401, 'x_token_invalid', 'X would not renew the sign-in. Connect X again.');
      return toCreds(t, credentials);
    },
  },

  triggers: [],

  actions: [
    {
      key: 'post',
      title: 'Publish a post',
      description: 'Publish a post (or a reply, when reply_to_post_id is given) from the connected X account. Normal accounts can write up to 280 characters. X bills a small fee per post, more when the post contains a link.',
      risk: 'external',
      params: S.object(
        { text: S.string('The post text (280 characters on a standard account)'), reply_to_post_id: S.string('Optional: id of the post to reply to') },
        ['text'],
      ),
      summarize: (p) => `X post${p.reply_to_post_id ? ' (reply)' : ''}: “${clip(p.text, 200)}”`,
      run: async (ctx, p) => {
        const text = String(p.text ?? '').trim();
        if (!text) throw new AppError(400, 'bad_request', 'The post is empty.');
        if (text.length > 25_000) throw new AppError(400, 'bad_request', 'That post is far too long for X.');
        const reply = String(p.reply_to_post_id ?? '').trim();
        if (reply && !/^\d{5,25}$/.test(reply)) throw new AppError(400, 'bad_request', 'reply_to_post_id must be the number at the end of the post address.');
        let r: any;
        try {
          r = await api<any>(ctx.fetch, `${ctx.endpoints.xApi}/2/tweets`, {
            method: 'POST',
            headers: { authorization: `Bearer ${ctx.credentials.accessToken}` },
            json: { text, ...(reply ? { reply: { in_reply_to_tweet_id: reply } } : {}) },
          });
        } catch (e) {
          throw friendly(e);
        }
        const id = r?.data?.id;
        const user = ctx.connection.meta.username;
        return { posted: true, post_id: id, url: id && user ? `https://x.com/${user}/status/${id}` : undefined };
      },
    },
  ],
};
