import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ConnectorDef, type ConnectorEnv, type Credentials } from './types.ts';

/** Bluesky is open and free to post to. People connect with their handle and an *app password* (never the real password). */
const MAX_GRAPHEMES = 300;

const graphemes = (s: string) => {
  const Seg = (Intl as any).Segmenter;
  return Seg ? [...new Seg(undefined, { granularity: 'grapheme' }).segment(s)].length : [...s].length;
};

/** When the session token stops working, as an ISO time (read from the token itself, with a safe guess if it cannot be read). */
function expiryOf(jwt: string): string {
  try {
    const exp = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')).exp;
    if (Number.isFinite(exp)) return new Date(exp * 1000).toISOString();
  } catch {
    /* fall through */
  }
  return new Date(Date.now() + 100 * 60_000).toISOString();
}

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const code = String((e.body as any)?.error ?? '');
  if (e.status === 401 || /^(ExpiredToken|InvalidToken|AuthenticationRequired|AuthMissing)$/.test(code)) return new AppError(401, 'bluesky_token_invalid', 'Bluesky stopped accepting the saved sign-in. Connect Bluesky again with a fresh app password.');
  if (e.status === 429) return new AppError(429, 'bluesky_rate_limited', `Bluesky asked us to slow down${e.retryAfterSec ? ` (try again in ${e.retryAfterSec}s)` : ''}.`);
  return new AppError(502, 'bluesky_error', `Bluesky error: ${e.message}`);
}

async function createSession(env: Pick<ConnectorEnv, 'fetch' | 'endpoints'>, identifier: string, password: string) {
  try {
    return await api<any>(env.fetch, `${env.endpoints.blueskyApi}/xrpc/com.atproto.server.createSession`, { method: 'POST', json: { identifier, password } });
  } catch (e) {
    if (e instanceof UpstreamError && (e.status === 401 || (e.status === 400 && /AuthenticationRequired|Invalid/i.test(String((e.body as any)?.error ?? ''))))) {
      throw new AppError(400, 'bad_request', 'Bluesky did not accept that handle and app password. Use a handle like you.bsky.social and an app password from Settings → Privacy and security → App passwords (not your normal password).');
    }
    throw friendly(e);
  }
}

const toCredentials = (s: any, handle: string, appPassword: string): Credentials => ({
  accessToken: String(s.accessJwt),
  refreshToken: String(s.refreshJwt ?? ''),
  expiresAt: expiryOf(String(s.accessJwt)),
  extra: { handle: String(s.handle ?? handle), did: String(s.did), appPassword },
});

/** Link, @mention-free "facets": makes web addresses clickable (Bluesky does not turn text into links by itself). */
function linkFacets(text: string) {
  const enc = new TextEncoder();
  const facets: any[] = [];
  const re = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = enc.encode(text.slice(0, m.index)).length;
    facets.push({ index: { byteStart: start, byteEnd: start + enc.encode(m[0]).length }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  return facets;
}

export const bluesky: ConnectorDef = {
  key: 'bluesky',
  name: 'Bluesky',
  category: 'Social & video',
  description: 'Publish posts to your Bluesky account. Free to use, no developer account needed.',
  color: '#1185FE',
  icon: 'Cloud',

  token: {
    helpUrl: 'https://bsky.app/settings/app-passwords',
    notes: [{ tone: 'ok', title: 'Use an app password', body: 'An app password is a separate password that only lets apps post for you. You can delete it any time from Bluesky without changing your real password.' }],
    instructions: [
      'Open Bluesky → **Settings → Privacy and security → App passwords → Add App Password**.',
      'Name it “AgentHive” and copy the password (it looks like abcd-efgh-ijkl-mnop).',
      'Enter your handle (for example **you.bsky.social**) and the app password here.',
    ],
    fields: [
      { key: 'handle', label: 'Your handle', placeholder: 'you.bsky.social' },
      { key: 'appPassword', label: 'App password', secret: true, placeholder: 'abcd-efgh-ijkl-mnop' },
    ],
    troubleshooting: [
      { problem: 'It says the handle and password were not accepted', fix: 'Check you used an app password, not your normal password, and that the handle has no @ in front.' },
      { problem: 'Posting stopped working after some time', fix: 'The app password was deleted in Bluesky. Make a new one and connect again.' },
    ],
    verify: async (env, input) => {
      const handle = String(input.handle ?? '').trim().replace(/^@/, '');
      const appPassword = String(input.appPassword ?? '').trim();
      if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(handle)) throw new AppError(400, 'bad_request', 'A Bluesky handle looks like you.bsky.social (a name, a dot, then the domain).');
      if (!/^[a-z0-9]{4}(-[a-z0-9]{4}){3}$/i.test(appPassword)) throw new AppError(400, 'bad_request', 'That does not look like an app password. It has four groups of four letters and numbers, like abcd-efgh-ijkl-mnop. Your normal password will not work here.');
      const s = await createSession(env, handle, appPassword);
      if (!s?.accessJwt || !s?.did) throw new AppError(502, 'bluesky_error', 'Bluesky did not return a session.');
      return { credentials: toCredentials(s, handle, appPassword), account: { id: String(s.did), name: `@${s.handle ?? handle}`, meta: { handle: s.handle ?? handle, did: s.did } } };
    },
  },

  /** The session lasts about two hours. Renew it from the saved refresh token, or sign in again with the app password. */
  renewSession: async ({ env, credentials }) => {
    const { handle = '', appPassword = '' } = credentials.extra ?? {};
    if (credentials.refreshToken) {
      try {
        const s = await api<any>(env.fetch, `${env.endpoints.blueskyApi}/xrpc/com.atproto.server.refreshSession`, { method: 'POST', headers: { authorization: `Bearer ${credentials.refreshToken}` } });
        if (s?.accessJwt) return toCredentials(s, handle, appPassword);
      } catch {
        /* fall back to a fresh sign-in below */
      }
    }
    if (!handle || !appPassword) throw new AppError(401, 'bluesky_token_invalid', 'Bluesky sign-in expired. Connect Bluesky again.');
    return toCredentials(await createSession(env, handle, appPassword), handle, appPassword);
  },

  triggers: [],

  actions: [
    {
      key: 'post',
      title: 'Publish a post',
      description: `Publish a post from the connected Bluesky account. Up to ${MAX_GRAPHEMES} characters. Web addresses in the text become clickable links.`,
      risk: 'external',
      params: S.object({ text: S.string(`The post text (up to ${MAX_GRAPHEMES} characters)`), language: S.string('Optional language code such as en or hi') }, ['text']),
      summarize: (p) => `Bluesky post: “${clip(p.text, 200)}”`,
      run: async (ctx, p) => {
        const text = String(p.text ?? '').trim();
        if (!text) throw new AppError(400, 'bad_request', 'The post is empty.');
        const n = graphemes(text);
        if (n > MAX_GRAPHEMES) throw new AppError(400, 'bad_request', `Bluesky posts can be at most ${MAX_GRAPHEMES} characters (this one is ${n}). Shorten it.`);
        const did = ctx.credentials.extra?.did ?? ctx.connection.accountId;
        const facets = linkFacets(text);
        let r: any;
        try {
          r = await api<any>(ctx.fetch, `${ctx.endpoints.blueskyApi}/xrpc/com.atproto.repo.createRecord`, {
            method: 'POST',
            headers: { authorization: `Bearer ${ctx.credentials.accessToken}` },
            json: {
              repo: did,
              collection: 'app.bsky.feed.post',
              record: { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString(), ...(facets.length ? { facets } : {}), ...(p.language ? { langs: [String(p.language).slice(0, 8)] } : {}) },
            },
          });
        } catch (e) {
          throw friendly(e);
        }
        const rkey = String(r?.uri ?? '').split('/').pop();
        const handle = ctx.credentials.extra?.handle ?? ctx.connection.meta.handle;
        return { posted: true, uri: r?.uri, cid: r?.cid, url: rkey && handle ? `https://bsky.app/profile/${handle}/post/${rkey}` : undefined };
      },
    },
  ],
};
