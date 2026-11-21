import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef } from './types.ts';

const SCOPES = [
  'chat:write',
  'chat:write.public',
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'users:read',
  'users:read.email',
  'im:write',
];

type Ctx = Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

/** Turn a Slack `{ok:false,error}` body into a readable AppError. The Slack error code is kept in `details.error`. */
function slackError(code: string, body?: any): AppError {
  const details = { error: code };
  switch (code) {
    case 'invalid_auth':
    case 'token_revoked':
    case 'token_expired':
    case 'account_inactive':
    case 'not_authed':
      return new AppError(401, 'slack_token_invalid', 'Slack rejected the access token. Reconnect Slack in Apps.', details);
    case 'not_in_channel':
      return new AppError(
        502,
        'slack_error',
        'The AgentHive app is not a member of that channel. In Slack, open the channel and invite the app (type /invite @AgentHive, or Channel settings → Integrations → Add apps), then try again.',
        details,
      );
    case 'channel_not_found':
      return new AppError(
        502,
        'slack_error',
        'Slack could not find that channel. Use list_channels to get the channel id. Private channels only appear once the app has been invited to them.',
        details,
      );
    case 'is_archived':
      return new AppError(502, 'slack_error', 'That Slack channel is archived, so nothing can be posted to it.', details);
    case 'missing_scope':
      return new AppError(
        502,
        'slack_error',
        `The Slack app is missing the "${body?.needed ?? 'required'}" permission. Reconnect Slack in Apps to grant it.`,
        details,
      );
    case 'ratelimited':
    case 'rate_limited':
      return new AppError(429, 'slack_rate_limited', 'Slack is rate limiting this workspace. It will retry shortly.', details);
    case 'msg_too_long':
      return new AppError(502, 'slack_error', 'Slack says the message is too long.', details);
    case 'no_text':
      return new AppError(502, 'slack_error', 'Slack says the message has no text.', details);
    case 'thread_not_found':
      return new AppError(502, 'slack_error', 'Slack could not find that thread. Check thread_ts (it is the ts of the parent message).', details);
    case 'users_not_found':
      return new AppError(404, 'slack_error', 'Slack could not find a user with that email address.', details);
    default:
      return new AppError(502, 'slack_error', `Slack error: ${code.replace(/_/g, ' ')}`, details);
  }
}

function friendlyHttp(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  if (e.status === 401) return new AppError(401, 'slack_token_invalid', 'Slack rejected the access token. Reconnect Slack in Apps.');
  if (e.status === 429) {
    return new AppError(429, 'slack_rate_limited', `Slack is rate limiting this workspace${e.retryAfterSec ? ` (retry in ${e.retryAfterSec}s)` : ''}.`);
  }
  return new AppError(502, 'slack_error', `Slack error: ${e.message}`);
}

/** Call a Slack Web API method. Slack replies HTTP 200 with `{ok:false,error}` for most failures, so check `ok`. */
async function slackCall<T = any>(ctx: Ctx, method: string, req: { json?: unknown; form?: Record<string, string | undefined> } = {}): Promise<T> {
  let r: any;
  try {
    r = await api<any>(ctx.fetch, `${ctx.endpoints.slackApi}/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.credentials.accessToken}` },
      ...(req.json !== undefined ? { json: req.json } : { form: req.form ?? {} }),
    });
  } catch (e) {
    throw friendlyHttp(e);
  }
  if (!r || typeof r !== 'object' || r.ok !== true) throw slackError(String(r?.error ?? 'unknown_error'), r);
  return r as T;
}

const tsToIso = (ts: unknown) => {
  const n = Number(ts) * 1000;
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : undefined;
};

export const slack: ConnectorDef = {
  key: 'slack',
  name: 'Slack',
  category: 'Productivity',
  description: 'Post messages to your Slack channels, read recent channel history and look up teammates.',
  color: '#4A154B',
  icon: 'Hash',

  oauth: {
    family: 'slack',
    platformKeys: { id: 'slack.client_id', secret: 'slack.client_secret' },
    scopes: SCOPES,
    buildAuthUrl: ({ env, clientId, redirectUri, state, scopes }) => {
      const u = new URL(env.endpoints.slackAuth);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('scope', scopes.join(','));
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code }) => {
      let r: any;
      try {
        r = await api<any>(env.fetch, `${env.endpoints.slackApi}/oauth.v2.access`, {
          method: 'POST',
          form: { client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri },
        });
      } catch (e) {
        throw friendlyHttp(e);
      }
      if (!r?.ok) throw new AppError(400, 'bad_request', `Slack did not accept the authorization: ${String(r?.error ?? 'unknown error').replace(/_/g, ' ')}.`);
      const accessToken: string | undefined = r.access_token;
      if (!accessToken || !r.team?.id) throw new AppError(502, 'slack_error', 'Slack did not return a bot token for this workspace.');
      const extra: Record<string, string> = {};
      if (r.bot_user_id) extra.botUserId = String(r.bot_user_id);
      return {
        // Slack bot tokens do not expire (token rotation is off by default), so there is no refresh flow.
        credentials: { accessToken, extra },
        account: { id: String(r.team.id), name: String(r.team.name || r.team.id), meta: { botUserId: r.bot_user_id, appId: r.app_id, scope: r.scope } },
      };
    },
  },

  token: {
    helpUrl: 'https://api.slack.com/authentication/token-types#bot',
    instructions: [
      'Go to api.slack.com/apps and create (or open) a Slack app for your workspace.',
      'Under OAuth & Permissions add the bot scopes chat:write, chat:write.public, channels:read, channels:history, groups:read, users:read and users:read.email, then Install to Workspace.',
      'Copy the “Bot User OAuth Token” (starts with xoxb-) and paste it here.',
    ],
    fields: [{ key: 'botToken', label: 'Bot User OAuth Token', secret: true, placeholder: 'xoxb-…' }],
    verify: async (env, input) => {
      const token = (input.botToken || '').trim();
      if (!/^xox[bp]-\S+$/.test(token)) throw new AppError(400, 'bad_request', 'That does not look like a Slack token (a bot token starts with xoxb-).');
      let t: any;
      try {
        t = await slackCall(
          { fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken: token } },
          'auth.test',
        );
      } catch (e) {
        if (e instanceof AppError && e.code === 'slack_token_invalid') throw new AppError(400, 'bad_request', 'Slack rejected that token. Check that you copied the full xoxb- token and that the app is installed.');
        throw e;
      }
      const extra: Record<string, string> = {};
      if (t.user_id) extra.botUserId = String(t.user_id);
      return {
        credentials: { accessToken: token, extra },
        account: { id: String(t.team_id), name: String(t.team || t.team_id), meta: { url: t.url, botUser: t.user, botUserId: t.user_id } },
      };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'post_message',
      title: 'Post a message',
      description:
        'Post a message to a Slack channel as the AgentHive bot. channel can be a channel id (C0123…) or a public channel name like #general. Set thread_ts to reply inside an existing thread instead of starting a new message. Private channels need the app to be invited first.',
      risk: 'external',
      params: S.object(
        {
          channel: S.string('Channel id (e.g. C0123ABCD) or public channel name (e.g. #general)'),
          text: S.string('Message text. Slack mrkdwn is supported (*bold*, _italic_, <https://example.com|link>, <@U123> mentions).'),
          thread_ts: S.string('Optional: ts of the parent message to reply in its thread'),
        },
        ['channel', 'text'],
      ),
      summarize: (p) => `Slack message to ${p.channel}${p.thread_ts ? ' (in thread)' : ''}: “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const channel = String(p.channel ?? '').trim();
        const text = String(p.text ?? '');
        if (!channel) throw new AppError(400, 'bad_request', 'channel is required (a channel id or a name like #general).');
        if (!text.trim()) throw new AppError(400, 'bad_request', 'text is required.');
        if (text.length > 40000) throw new AppError(400, 'bad_request', 'Slack messages can be at most 40,000 characters.');
        const r = await slackCall<any>(ctx, 'chat.postMessage', {
          json: { channel, text, ...(p.thread_ts ? { thread_ts: String(p.thread_ts) } : {}) },
        });
        return { posted: true, channel: r.channel, ts: r.ts, thread_ts: r.message?.thread_ts ?? (p.thread_ts ? String(p.thread_ts) : undefined) };
      },
    },
    {
      key: 'list_channels',
      title: 'List channels',
      description:
        'List the public and private Slack channels the app can see (id, name, is_private, num_members, excluding archived ones). Use this to find the id of a channel before reading its history. If next_cursor is returned, pass it as cursor to get more.',
      risk: 'read',
      params: S.object({
        limit: S.integer('How many channels to return (1-200, default 100)'),
        cursor: S.string('Pagination cursor from a previous call'),
      }),
      run: async (ctx, p) => {
        const r = await slackCall<any>(ctx, 'conversations.list', {
          form: {
            types: 'public_channel,private_channel',
            exclude_archived: 'true',
            limit: String(clamp(p.limit, 100, 200)),
            cursor: p.cursor ? String(p.cursor) : undefined,
          },
        });
        const channels = (Array.isArray(r.channels) ? r.channels : []).map((c: any) => ({
          id: c.id,
          name: c.name,
          is_private: Boolean(c.is_private),
          num_members: c.num_members ?? null,
        }));
        const next = r.response_metadata?.next_cursor;
        return { channels, ...(next ? { next_cursor: next } : {}) };
      },
    },
    {
      key: 'read_channel_history',
      title: 'Read channel history',
      description:
        'Read the most recent messages of a Slack channel (newest first) to see what the team has been discussing. Needs a channel id (get it from list_channels) and the app must be a member of the channel. Messages show the author as a Slack user id.',
      risk: 'read',
      params: S.object(
        {
          channel: S.string('Channel id, e.g. C0123ABCD (use list_channels to find it)'),
          limit: S.integer('How many messages (1-50, default 20)'),
        },
        ['channel'],
      ),
      run: async (ctx, p) => {
        const channel = String(p.channel ?? '').trim();
        if (!/^[CGD][A-Z0-9]{2,}$/.test(channel)) {
          throw new AppError(400, 'bad_request', 'channel must be a Slack channel id like C0123ABCD. Use list_channels to find it.');
        }
        const r = await slackCall<any>(ctx, 'conversations.history', { form: { channel, limit: String(clamp(p.limit, 20, 50)) } });
        const messages = (Array.isArray(r.messages) ? r.messages : []).map((m: any) => ({
          ts: m.ts,
          time: tsToIso(m.ts),
          user: m.user ?? (m.bot_id ? `bot:${m.bot_id}` : undefined),
          text: clip(m.text ?? '', 1500),
          ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
          ...(m.reply_count ? { reply_count: m.reply_count } : {}),
          ...(m.subtype ? { subtype: m.subtype } : {}),
        }));
        return { channel, messages, has_more: Boolean(r.has_more) };
      },
    },
    {
      key: 'find_user',
      title: 'Find a user by email',
      description: 'Look up a Slack workspace member by their exact email address. Returns their Slack user id, name and title, or found:false if nobody matches. Use the id to mention them as <@USERID> in a message.',
      risk: 'read',
      params: S.object({ email: S.string('Exact email address of the teammate') }, ['email']),
      run: async (ctx, p) => {
        const email = String(p.email ?? '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError(400, 'bad_request', 'Provide a valid email address.');
        try {
          const r = await slackCall<any>(ctx, 'users.lookupByEmail', { form: { email } });
          const u = r.user ?? {};
          return {
            found: true,
            user: {
              id: u.id,
              name: u.name,
              real_name: u.real_name ?? u.profile?.real_name,
              display_name: u.profile?.display_name || undefined,
              title: u.profile?.title || undefined,
              email: u.profile?.email ?? email,
              is_bot: Boolean(u.is_bot),
              deleted: Boolean(u.deleted),
              tz: u.tz,
            },
          };
        } catch (e) {
          if (e instanceof AppError && (e.details as any)?.error === 'users_not_found') return { found: false, email };
          throw e;
        }
      },
    },
  ],
};
