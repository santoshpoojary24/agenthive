import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ConnectorDef, type ConnectorEnv } from './types.ts';

/**
 * Discord: a channel webhook. The person pastes the webhook address from Channel settings → Integrations → Webhooks.
 * We only ever call the configured Discord address, so a pasted address cannot point this server at anything else.
 */
const WEBHOOK_HOSTS = /^(?:(?:canary|ptb)\.)?(?:discord|discordapp)\.com$/i;

/** Returns the "id/token" part of a webhook address, or throws a plain-words error. */
export function webhookPath(env: Pick<ConnectorEnv, 'endpoints'>, input: string): string {
  let u: URL;
  try {
    u = new URL(String(input ?? '').trim());
  } catch {
    throw new AppError(400, 'bad_request', 'That is not a web address. Copy the whole webhook URL from Discord (it starts with https://discord.com/api/webhooks/).');
  }
  const configured = new URL(env.endpoints.discordApi);
  const basePath = configured.pathname.replace(/\/$/, '');
  let path: string;
  if (u.origin === configured.origin) path = u.pathname.startsWith(`${basePath}/`) ? u.pathname.slice(basePath.length) : '';
  else if (WEBHOOK_HOSTS.test(u.hostname) && u.protocol === 'https:') path = u.pathname;
  else path = '';
  const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d{15,25})\/([A-Za-z0-9._-]{20,})\/?$/.exec(path);
  if (!m) throw new AppError(400, 'bad_request', 'That does not look like a Discord webhook address. In Discord: channel settings → Integrations → Webhooks → New webhook → Copy Webhook URL.');
  return `${m[1]}/${m[2]}`;
}

const hook = (env: Pick<ConnectorEnv, 'endpoints'>, path: string) => `${env.endpoints.discordApi.replace(/\/$/, '')}/api/webhooks/${path}`;

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  if (e.status === 401 || e.status === 404) return new AppError(401, 'discord_token_invalid', 'Discord says this webhook no longer exists (it was deleted). Create a new webhook in the channel and connect Discord again.');
  if (e.status === 429) return new AppError(429, 'discord_rate_limited', `Discord asked us to slow down${e.retryAfterSec ? ` (try again in ${e.retryAfterSec}s)` : ''}.`);
  if (e.status === 400) return new AppError(400, 'discord_error', `Discord did not accept that message: ${e.message}`);
  return new AppError(502, 'discord_error', `Discord error: ${e.message}`);
}

export const discord: ConnectorDef = {
  key: 'discord',
  name: 'Discord',
  category: 'Social & video',
  description: 'Post messages and announcements to a Discord channel, such as your community or a private team channel.',
  color: '#5865F2',
  icon: 'MessagesSquare',

  token: {
    helpUrl: 'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks',
    notes: [{ tone: 'info', title: 'No developer account needed', body: 'A Discord webhook is a private address that lets this app post into one channel. Anyone who has the address can post there, so keep it secret.' }],
    instructions: [
      'In Discord open the channel you want to post to and choose **Edit Channel** (the gear).',
      'Go to **Integrations → Webhooks → New Webhook**, give it a name, then press **Copy Webhook URL**.',
      'Paste the address here. You need the **Manage Webhooks** permission on that channel.',
    ],
    fields: [{ key: 'webhookUrl', label: 'Webhook URL', secret: true, placeholder: 'https://discord.com/api/webhooks/…' }],
    troubleshooting: [
      { problem: 'It says the address does not look right', fix: 'Copy it with the Copy Webhook URL button instead of from the address bar. It must contain /api/webhooks/ followed by two long codes.' },
      { problem: 'Posts stopped working later', fix: 'Someone deleted the webhook in Discord. Create a new one and connect Discord again.' },
    ],
    verify: async (env, input) => {
      const path = webhookPath(env, input.webhookUrl ?? '');
      let info: any;
      try {
        info = await api<any>(env.fetch, hook(env, path));
      } catch (e) {
        if (e instanceof UpstreamError && (e.status === 401 || e.status === 404)) throw new AppError(400, 'bad_request', 'Discord says that webhook does not exist. Check that you copied the whole address and that the webhook was not deleted.');
        throw friendly(e);
      }
      const id = String(info?.id ?? path.split('/')[0]);
      return {
        credentials: { accessToken: path },
        account: { id, name: String(info?.name ? `${info.name} (Discord)` : 'Discord channel'), meta: { channelId: info?.channel_id, guildId: info?.guild_id, webhookName: info?.name } },
      };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'post_message',
      title: 'Post a message',
      description: 'Post a message to the Discord channel this webhook belongs to. Plain text with Discord markdown (**bold**, links). Up to 2000 characters. Mentions of @everyone, @here or roles are switched off, so the message cannot ping people.',
      risk: 'external',
      params: S.object(
        {
          content: S.string('The message text (up to 2000 characters)'),
          username: S.string('Optional: the name to show as the sender instead of the webhook name'),
        },
        ['content'],
      ),
      summarize: (p) => `Discord post: “${clip(p.content, 160)}”`,
      run: async (ctx, p) => {
        const content = String(p.content ?? '').trim();
        if (!content) throw new AppError(400, 'bad_request', 'The message is empty.');
        if (content.length > 2000) throw new AppError(400, 'bad_request', `Discord messages can be at most 2000 characters (this one is ${content.length}). Shorten it.`);
        try {
          const r = await api<any>(ctx.fetch, hook(ctx, ctx.credentials.accessToken), {
            method: 'POST',
            query: { wait: 'true' },
            json: { content, ...(p.username ? { username: clip(String(p.username), 80) } : {}), allowed_mentions: { parse: [] } },
          });
          return { posted: true, message_id: r?.id, channel_id: r?.channel_id };
        } catch (e) {
          throw friendly(e);
        }
      },
    },
  ],
};
