import { randomToken } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef, type InboundEvent } from './types.ts';

function url(ctx: Pick<ActionContext, 'endpoints' | 'credentials'>, method: string) {
  return `${ctx.endpoints.telegramApi}/bot${ctx.credentials.accessToken}/${method}`;
}

async function call<T = any>(ctx: Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>, method: string, json?: unknown): Promise<T> {
  try {
    const r = await api<any>(ctx.fetch, url(ctx, method), { method: 'POST', json: json ?? {} });
    if (!r?.ok) throw new AppError(502, 'telegram_error', `Telegram error: ${r?.description || 'unknown'}`);
    return r.result as T;
  } catch (e) {
    if (e instanceof UpstreamError) {
      if (e.status === 401) throw new AppError(401, 'telegram_token_invalid', 'Telegram rejected the bot token. Reconnect Telegram in Apps.');
      if (e.status === 403) throw new AppError(403, 'telegram_blocked', 'The customer has blocked the bot or has not started the chat.');
      throw new AppError(502, 'telegram_error', `Telegram error: ${e.message}`);
    }
    throw e;
  }
}

export function splitForTelegram(text: string, max = 4000): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const idx = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
    const at = idx > max * 0.4 ? idx + 1 : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function parseTelegramUpdate(update: any): InboundEvent | null {
  const m = update?.message;
  if (!m || m.chat?.type !== 'private' || !m.from || m.from.is_bot) return null;
  const text: string = m.text ?? m.caption ?? (m.photo ? '[Customer sent a photo]' : m.voice ? '[Customer sent a voice message]' : m.document ? '[Customer sent a file]' : '');
  if (!text) return null;
  const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ');
  return {
    kind: 'message',
    externalId: `${m.chat.id}:${m.message_id}`,
    threadId: String(m.chat.id),
    sender: { id: String(m.chat.id), handle: m.from.username ? `@${m.from.username}` : undefined, name: name || m.from.username },
    text,
    receivedAt: new Date((Number(m.date) || Date.now() / 1000) * 1000).toISOString(),
    payload: { updateId: update.update_id, messageId: m.message_id },
  };
}

export const telegram: ConnectorDef = {
  key: 'telegram',
  name: 'Telegram',
  category: 'Messaging',
  description: 'Let your AI team chat with customers on Telegram through your own bot.',
  color: '#229ED9',
  icon: 'Send',
  channel: true,

  token: {
    helpUrl: 'https://core.telegram.org/bots#how-do-i-create-a-bot',
    notes: [
      {
        tone: 'ok',
        title: 'The quickest way to try an AI employee',
        body: 'Telegram needs no business account, no app review and no public web address. It is a good first app to connect: you can chat with your bot from your own phone and watch the AI answer, then add Instagram later.',
      },
    ],
    instructions: [
      'Open Telegram and search for **@BotFather** (the one with the blue tick). Press Start.',
      'Send **/newbot**. Choose a name for the bot, then a username that ends in **bot** (for example *mybakery_bot*).',
      'BotFather replies with a token that looks like **123456789:AAH…**. Copy it and paste it below.',
      'Open your new bot in Telegram, press Start and send it a message. It appears in the Inbox within seconds.',
    ],
    troubleshooting: [
      { problem: 'I lost the token', fix: 'Message @BotFather, send /mybots, choose your bot, then API Token. “Revoke current token” creates a new one (connect again afterwards).' },
      { problem: 'The bot does not answer', fix: 'Press Test the connection on the app, make sure the Telegram auto-reply automation is on, and that an AI employee has access to Telegram. Without a public https address AgentHive fetches messages every few seconds instead of using a webhook, so allow a few seconds.' },
    ],
    fields: [{ key: 'accessToken', label: 'Bot token', secret: true, placeholder: '123456789:AA…' }],
    verify: async (env, input) => {
      const token = (input.accessToken || '').trim();
      if (!/^\d{5,}:[\w-]{20,}$/.test(token)) throw new AppError(400, 'bad_request', 'That does not look like a Telegram bot token (it looks like 123456789:AAH…).');
      const me = await call<any>({ fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken: token } }, 'getMe');
      return { credentials: { accessToken: token }, account: { id: String(me.id), name: `@${me.username}`, meta: { username: me.username, botName: me.first_name } } };
    },
  },

  triggers: [
    {
      key: 'message',
      title: 'New message',
      description: 'Runs when a customer messages your bot.',
      fields: [
        { name: 'text', description: 'Message text' },
        { name: 'sender.id', description: 'Chat id' },
        { name: 'sender.name', description: 'Customer name' },
        { name: 'conversationId', description: 'Inbox conversation id' },
      ],
    },
  ],

  actions: [
    {
      key: 'send_message',
      title: 'Send a message',
      description: 'Send a text message to a Telegram chat (recipient_id is the chat id of a customer who messaged the bot).',
      risk: 'external',
      params: S.object({ recipient_id: S.string('Telegram chat id'), text: S.string('Message text'), no_preview: S.boolean('Do not show a preview of links in the message') }, ['recipient_id', 'text']),
      summarize: (p) => `Telegram message to ${p.recipient_id}: “${clip(p.text, 160)}”`,
      run: async (ctx, p) => {
        const ids: number[] = [];
        for (const part of splitForTelegram(String(p.text))) {
          const r = await call<any>(ctx, 'sendMessage', { chat_id: String(p.recipient_id), text: part, ...(p.no_preview ? { link_preview_options: { is_disabled: true } } : {}) });
          ids.push(r.message_id);
        }
        return { sent: true, messageIds: ids };
      },
    },
    {
      key: 'send_photo',
      title: 'Send a photo',
      description: 'Send a photo (public image URL) with an optional caption to a Telegram chat.',
      risk: 'external',
      params: S.object({ recipient_id: S.string('Telegram chat id'), photo_url: S.string('Public image URL'), caption: S.string('Caption') }, ['recipient_id', 'photo_url']),
      summarize: (p) => `Telegram photo to ${p.recipient_id}: ${clip(p.photo_url, 80)}`,
      run: async (ctx, p) => {
        const r = await call<any>(ctx, 'sendPhoto', { chat_id: String(p.recipient_id), photo: p.photo_url, caption: p.caption ?? undefined });
        return { sent: true, messageId: r.message_id };
      },
    },
  ],

  onConnect: async (ctx) => {
    const base = ctx.publicUrl;
    if (base?.startsWith('https://')) {
      const secret = randomToken(24);
      await call(ctx, 'setWebhook', {
        url: `${base}/webhooks/telegram/${ctx.connection.id}`,
        secret_token: secret,
        allowed_updates: ['message'],
        drop_pending_updates: false,
      });
      return { meta: { mode: 'webhook', webhookSecret: secret } };
    }
    // No public HTTPS address (e.g. running on a laptop): fall back to polling so replies still work.
    await call(ctx, 'deleteWebhook', { drop_pending_updates: false });
    return { meta: { mode: 'polling' }, notice: 'No public HTTPS address is configured, so Telegram messages are fetched by polling every few seconds.' };
  },

  onDisconnect: async (ctx) => {
    await call(ctx, 'deleteWebhook', {}).catch(() => undefined);
  },

  poll: {
    intervalSec: 3,
    when: (ctx) => ctx.connection.meta.mode === 'polling',
    run: async (ctx, cursor) => {
      const updates = await call<any[]>(ctx, 'getUpdates', { offset: cursor ? Number(cursor) : undefined, timeout: 0, limit: 50, allowed_updates: ['message'] });
      const events: InboundEvent[] = [];
      let next = cursor;
      for (const u of updates) {
        next = String(Number(u.update_id) + 1);
        const e = parseTelegramUpdate(u);
        if (e) events.push(e);
      }
      return { events, cursor: next };
    },
  },
};
