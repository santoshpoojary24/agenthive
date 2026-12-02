import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Endpoints } from '../../server/config.ts';

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: any;
  /** Size of the request body in bytes (a video is not valid text, so `body` alone cannot tell). */
  bytes: number;
  service: string;
}

interface Out {
  json: (status: number, body: unknown, headers?: Record<string, string>) => void;
  /** A file download, e.g. a video. */
  raw: (status: number, data: Buffer, contentType: string) => void;
}
type Handler = (req: Recorded, res: Out) => boolean | void;

export const IG_ACCOUNT_ID = '17841400000000001';
export const IG_TOKEN = 'IGAA_valid_token_for_tests';
export const IG_FB_USER_TOKEN = 'EAAQ_fb_user_test_token';
export const IG_FB_PAGE_TOKEN = 'EAAQ_fb_page_test_token';
export const IG_FB_PAGE_ID = '123456789012345';
export const IG_FB_ACCOUNT_ID = '17841400000000002';
export const IG_FB_OTHER_PAGE_ID = '123456789012346';
export const IG_UNIFIED_TOKEN = 'EAAQ_unified_bisu_test_token';
export const IG_UNIFIED_ACCOUNT_ID = '17841400000000004';
export const WA_PHONE_ID = '109283746500001';
export const WA_WABA_ID = '208374650000002';
export const WA_TOKEN = 'EAAG_whatsapp_token_for_tests';
export const TW_SID = 'AC0123456789abcdef0123456789abcdef';
export const TW_TOKEN = 'twilio_auth_token_for_tests';
export const TW_NUMBER = '+14155550123';
export const TW_NUMBER_SID = 'PN0123456789abcdef0123456789abcdef';
export const TG_TOKEN = '123456789:AAHtestTelegramTokenForTests_abcdefghij';

/** One HTTP server pretending to be Instagram, Telegram, Google, Slack and friends. Records every call. */
export class FakeWorld {
  private server!: http.Server;
  port = 0;
  calls: Recorded[] = [];
  private overrides: { match: (r: Recorded) => boolean; handler: Handler }[] = [];
  telegramUpdates: any[] = [];
  igFailSend: { code: number; message: string } | null = null;
  /** Instagram's Conversations API: what the account's inbox looks like. */
  igConversations: { id: string; messages: { id: string; created_time: string; from: { id: string; username?: string }; message?: string }[] }[] = [];
  /** When true, a conversation answers with message ids only (some accounts do), forcing per-message lookups. */
  igIdsOnly = false;
  igFailConversations: { code: number; message: string; status?: number } | null = null;
  /** Gemini API keys this fake accepts (both the old AIza… and the new AQ.… formats exist). */
  geminiKeys = new Set<string>();
  /** Pretend a model has no quota / is used up / is too busy / does not exist for this key. */
  geminiModelLimits = new Map<string, 'zero' | 'day' | 'minute' | 'overloaded' | 'missing' | 'denied'>();
  /** The models Google lists at GET /v1beta/models, served six to a page. Null: the fake has no such list (the request is not answered). */
  geminiModelNames: string[] | null = null;
  geminiModelListRequests = 0;
  /** Gemini Omni video: what was asked for, and how the fake should answer. */
  videoRequests: any[] = [];
  videoMode: 'ok' | 'quota' | 'denied' | 'novideo' | 'uri' = 'ok';
  /** WhatsApp Cloud API: whether our app is subscribed to the business account. */
  waSubscribed = false;
  waSubscribedApps: { id: string; name: string }[] = [];
  igFacebookLoginSubscribed = false;
  igFacebookMultiplePages = false;
  gmailMessages: any[] = [];
  /** YouTube: what was uploaded, and what the fake channel looks like. */
  youtubeUploads: { meta: any; bytes: number; contentType: string }[] = [];
  youtubeFail: { status: number; reason: string; message: string } | null = null;
  /** Bluesky and Discord: what was posted. */
  bskyPosts: any[] = [];
  bskyAccessTokenLife: 'fresh' | 'expired-once' = 'fresh';
  discordPosts: any[] = [];
  /** Twilio: the voice webhook currently set on the number, and the calls we asked it to place. */
  twilioVoiceUrl: string | null = null;
  twilioCalls: Record<string, string>[] = [];
  /** Instructions sent to calls that are already live (a call being moved to a person). */
  twilioCallUpdates: { sid: string; body: Record<string, string> }[] = [];
  private mid = 0;
  tokenRefreshes = 0;
  googleAccessToken = 'ya29.valid';
  /** What Google's userinfo says about the person signing in. */
  googleIdentity: Record<string, unknown> = { sub: 'google-sub-1', email: 'boss@acme.test', name: 'Boss Person', picture: 'https://example.com/p.png', email_verified: true };

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }
  async stop() {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
  base(service: string) {
    return `http://127.0.0.1:${this.port}/${service}`;
  }
  endpoints(): Endpoints {
    const b = (s: string) => this.base(s);
    return {
      gemini: b('gemini'),
      instagramGraph: b('ig'),
      instagramApi: b('igapi'),
      instagramAuth: `${b('igauth')}/authorize`,
      facebookGraph: b('fb'),
      facebookAuth: `${b('fbauth')}/dialog/oauth`,
      googleAuth: `${b('gauth')}/auth`,
      googleToken: `${b('google')}/token`,
      googleUserinfo: `${b('google')}/userinfo`,
      gmail: b('gmail'),
      googleSheets: b('sheets'),
      googleDrive: b('drive'),
      googleCalendar: b('calendar'),
      slackAuth: `${b('slackauth')}/authorize`,
      slackApi: b('slack'),
      githubAuth: `${b('ghauth')}/authorize`,
      githubToken: `${b('ghauth')}/token`,
      githubApi: b('github'),
      notionAuth: `${b('notionauth')}/authorize`,
      notionApi: b('notion'),
      telegramApi: b('tg'),
      razorpayApi: b('razorpay'),
      twilioApi: b('twilio'),
      youtubeApi: b('youtube'),
      blueskyApi: b('bsky'),
      discordApi: b('discord'),
      resendApi: b('resend'),
      brevoApi: `${b('brevo')}/v3`,
      brevoMcp: `${b('brevo')}/mcp`,
      googleRevoke: `${b('google')}/revoke`,
    };
  }

  reset() {
    this.calls = [];
    this.overrides = [];
    this.telegramUpdates = [];
    this.igFailSend = null;
    this.igConversations = [];
    this.igIdsOnly = false;
    this.igFailConversations = null;
    this.waSubscribed = false;
    this.waSubscribedApps = [];
    this.igFacebookLoginSubscribed = false;
    this.igFacebookMultiplePages = false;
    this.gmailMessages = [];
    this.googleIdentity = { sub: 'google-sub-1', email: 'boss@acme.test', name: 'Boss Person', picture: 'https://example.com/p.png', email_verified: true };
    this.videoRequests = [];
    this.videoMode = 'ok';
    this.youtubeUploads = [];
    this.youtubeFail = null;
    this.bskyPosts = [];
    this.discordPosts = [];
  }
  /** A customer writes (or the account answers) in an Instagram conversation. Returns the message id. */
  igMessage(convId: string, from: { id: string; username?: string }, text: string | undefined, at: Date = new Date()): string {
    let conv = this.igConversations.find((c) => c.id === convId);
    if (!conv) this.igConversations.push((conv = { id: convId, messages: [] }));
    const id = `m_${convId}_${conv.messages.length + 1}`;
    conv.messages.unshift({ id, created_time: at.toISOString(), from, message: text }); // newest first, like Instagram
    return id;
  }
  on(match: (r: Recorded) => boolean, handler: Handler) {
    this.overrides.unshift({ match, handler });
  }
  to(service: string, pathPart?: string | RegExp): Recorded[] {
    return this.calls.filter((c) => c.service === service && (pathPart === undefined || (typeof pathPart === 'string' ? c.path.includes(pathPart) : pathPart.test(c.path))));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://x');
    const [, service = '', ...rest] = url.pathname.split('/');
    const ct = String(req.headers['content-type'] ?? '');
    let body: any = raw;
    if (ct.includes('json')) {
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        body = raw;
      }
    } else if (ct.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
    const rec: Recorded = { method: req.method ?? 'GET', path: '/' + rest.join('/'), query: Object.fromEntries(url.searchParams), headers: req.headers, body, bytes: Buffer.concat(chunks).length, service };
    this.calls.push(rec);
    let done = false;
    const out: Out = {
      json: (status, b, headers = {}) => {
        done = true;
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(b));
      },
      raw: (status, data, contentType) => {
        done = true;
        res.writeHead(status, { 'content-type': contentType, 'content-length': String(data.length) });
        res.end(data);
      },
    };
    for (const o of this.overrides) {
      if (o.match(rec)) {
        o.handler(rec, out);
        if (done) return;
      }
    }
    this.defaults(rec, out);
    if (!done) out.json(404, { error: { message: `fake world: no handler for ${rec.method} /${service}${rec.path}`, code: 404 } });
  }

  /** A pretend Bluesky session whose access token is a JWT that expires in an hour. */
  private bskySession(handle: string) {
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    return { accessJwt: `fakejwt.${part({ exp })}.sig${this.tokenRefreshes}`, refreshJwt: `fakerefresh.${part({ exp: exp + 86400 })}.sig`, handle, did: 'did:plc:acmefake123' };
  }

  private bearer(r: Recorded) {
    return String(r.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  }

  private defaults(r: Recorded, out: Out) {
    const p = r.path.replace(/^\/v\d+\.\d+/, '');
    switch (r.service) {
      case 'ig': {
        if (p === '/refresh_access_token') {
          this.tokenRefreshes++;
          return out.json(200, { access_token: `${IG_TOKEN}_refreshed${this.tokenRefreshes}`, expires_in: 5184000 });
        }
        if (p === '/access_token') return out.json(200, { access_token: IG_TOKEN, expires_in: 5184000 });
        if (![IG_TOKEN].includes(this.bearer(r)) && !this.bearer(r).startsWith(IG_TOKEN)) return out.json(401, { error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } });
        if (p === '/me' && r.method === 'GET') return out.json(200, { user_id: IG_ACCOUNT_ID, username: 'acme_candles', name: 'Acme Candles', account_type: 'BUSINESS' });
        if (p === '/me/conversations' && r.method === 'GET') {
          if (this.igFailConversations) return out.json(this.igFailConversations.status ?? 400, { error: { message: this.igFailConversations.message, code: this.igFailConversations.code, type: 'OAuthException' } });
          const sorted = [...this.igConversations].map((c) => ({ id: c.id, updated_time: c.messages[0]?.created_time ?? new Date(0).toISOString() }));
          return out.json(200, { data: sorted.sort((a, b) => b.updated_time.localeCompare(a.updated_time)) });
        }
        const convMatch = /^\/(conv_[\w-]+)$/.exec(p);
        if (convMatch && r.method === 'GET') {
          const conv = this.igConversations.find((c) => c.id === convMatch[1]);
          if (!conv) return out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
          const limit = Number(/messages\.limit\((\d+)\)/.exec(r.query.fields ?? '')?.[1] ?? 25);
          const data = conv.messages.slice(0, limit).map((m) => (this.igIdsOnly ? { id: m.id, created_time: m.created_time } : m));
          return out.json(200, { id: conv.id, messages: { data } });
        }
        const msgMatch = /^\/(m_[\w.-]+)$/.exec(p);
        if (msgMatch && r.method === 'GET') {
          const m = this.igConversations.flatMap((c) => c.messages).find((x) => x.id === msgMatch[1]);
          return m ? out.json(200, m) : out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
        }
        if (p.endsWith('/subscribed_apps') && r.method === 'GET') return out.json(200, { data: [{ id: 'app1', subscribed_fields: ['messages'] }] });
        if (p.endsWith('/subscribed_apps')) return out.json(200, { success: true });
        if (p.endsWith('/messages') && r.method === 'POST') {
          if (this.igFailSend) return out.json(400, { error: { message: this.igFailSend.message, code: this.igFailSend.code, type: 'OAuthException' } });
          return out.json(200, { recipient_id: r.body?.recipient?.id, message_id: `mid.fake${++this.mid}` });
        }
        if (p.endsWith('/replies') && r.method === 'POST') return out.json(200, { id: `reply_${++this.mid}` });
        if (p === '/me/media') return out.json(200, { data: [{ id: 'm1', caption: 'New soy candle', permalink: 'https://instagram.com/p/x' }] });
        if (/^\/(?!me$)[\w-]+$/.test(p) && r.method === 'GET') return out.json(200, { name: 'Asha Rao', username: 'asha_rao' });
        return;
      }
      case 'gemini': {
        // Google's native endpoint takes the key in x-goog-api-key. A key sent as an OAuth bearer token is refused.
        if (r.headers.authorization) return out.json(401, { error: { code: 401, message: 'API keys are not supported by this API. Expected OAuth2 access token.', status: 'UNAUTHENTICATED', details: [{ reason: 'ACCESS_TOKEN_TYPE_UNSUPPORTED' }] } });
        const key = String(r.headers['x-goog-api-key'] ?? r.query.key ?? '');
        if (!this.geminiKeys.has(key)) return out.json(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } });
        if (r.path === '/v1beta/interactions' && r.method === 'POST') {
          this.videoRequests.push(r.body);
          if (this.videoMode === 'quota') return out.json(429, { error: { code: 429, message: 'You exceeded your current quota for video generation.', status: 'RESOURCE_EXHAUSTED' } });
          if (this.videoMode === 'denied') return out.json(403, { error: { code: 403, message: 'This model is not available on the free tier.', status: 'PERMISSION_DENIED' } });
          if (this.videoMode === 'novideo') return out.json(200, { steps: [{ type: 'model_output', content: [{ type: 'text', text: 'I cannot do that.' }] }] });
          const content = this.videoMode === 'uri' ? [{ type: 'video', mime_type: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc' }] : [{ type: 'video', mime_type: 'video/mp4', data: Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, ...new Array(3000).fill(9)]).toString('base64') }];
          return out.json(200, { id: 'int_1', steps: [{ type: 'user_input', content: [{ type: 'text', text: String(r.body?.input) }] }, { type: 'model_output', content }] });
        }
        if (r.path === '/v1beta/models' && r.method === 'GET' && this.geminiModelNames) {
          this.geminiModelListRequests++;
          const size = 6;
          const from = Number(/^page-(\d+)$/.exec(String(r.query.pageToken ?? ''))?.[1] ?? 0) * size;
          const names = this.geminiModelNames.slice(from, from + size);
          const more = from + size < this.geminiModelNames.length;
          return out.json(200, { models: names.map((n) => ({ name: `models/${n}`, displayName: n, supportedGenerationMethods: n.includes('embedding') ? ['embedContent'] : ['generateContent'] })), ...(more ? { nextPageToken: `page-${from / size + 1}` } : {}) });
        }
        const modelName = /\/models\/([^/:]+):generateContent$/.exec(r.path)?.[1];
        const limit = modelName ? this.geminiModelLimits.get(modelName) : undefined;
        if (limit === 'overloaded') return out.json(503, { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } });
        if (limit === 'denied') return out.json(403, { error: { code: 403, message: `Your key does not have access to ${modelName}. This model requires a paid plan.`, status: 'PERMISSION_DENIED' } });
        if (limit === 'missing') return out.json(404, { error: { code: 404, message: `models/${modelName} is not found for API version v1beta`, status: 'NOT_FOUND' } });
        if (limit) {
          const quotaId = limit === 'day' ? 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' : 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier';
          const message = `You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: ${limit === 'zero' ? 0 : 15}, model: ${modelName}\nPlease retry in 34.2s.`;
          return out.json(429, { error: { code: 429, message, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' }] } });
        }
        if (/:generateContent$/.test(r.path)) return out.json(200, { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 }, modelVersion: modelName ?? 'fake' });
        return;
      }
      case 'fb': {
        if (p === '/oauth/access_token' && r.method === 'GET' && r.query.code === 'unified_good') {
          return out.json(200, { access_token: IG_UNIFIED_TOKEN });
        }
        if (this.bearer(r) === IG_UNIFIED_TOKEN) {
          if (p === '/me/accounts' && r.method === 'GET') {
            return out.json(200, { data: [] });
          }
          if (p === '/me/assigned_instagram_accounts' && r.method === 'GET') {
            return out.json(200, {
              data: [{ id: IG_UNIFIED_ACCOUNT_ID, username: 'acme_unified_ig', name: 'Acme Unified', profile_picture_url: 'https://example.com/unified.jpg' }],
            });
          }
          if (p === `/${IG_UNIFIED_ACCOUNT_ID}/conversations` && r.method === 'GET') {
            const sorted = [...this.igConversations].map((c) => ({ id: c.id, updated_time: c.messages[0]?.created_time ?? new Date(0).toISOString() }));
            return out.json(200, { data: sorted.sort((a, b) => b.updated_time.localeCompare(a.updated_time)) });
          }
          if (p === `/${IG_UNIFIED_ACCOUNT_ID}/subscribed_apps` && r.method === 'GET') {
            return out.json(200, { data: this.igFacebookLoginSubscribed ? [{ id: 'app1', subscribed_fields: ['messages'] }] : [] });
          }
          if (p === `/${IG_UNIFIED_ACCOUNT_ID}/subscribed_apps` && r.method === 'POST') {
            this.igFacebookLoginSubscribed = true;
            return out.json(200, { success: true });
          }
          const convMatch = /^\/(conv_[\w-]+)$/.exec(p);
          if (convMatch && r.method === 'GET') {
            const conv = this.igConversations.find((c) => c.id === convMatch[1]);
            if (!conv) return out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
            const limit = Number(/messages\.limit\((\d+)\)/.exec(r.query.fields ?? '')?.[1] ?? 25);
            return out.json(200, { id: conv.id, messages: { data: conv.messages.slice(0, limit) } });
          }
          const msgMatch = /^\/(m_[\w.-]+)$/.exec(p);
          if (msgMatch && r.method === 'GET') {
            const message = this.igConversations.flatMap((c) => c.messages).find((m) => m.id === msgMatch[1]);
            return message ? out.json(200, message) : out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
          }
          if (p.endsWith('/messages') && r.method === 'POST') {
            if (this.igFailSend) return out.json(400, { error: { message: this.igFailSend.message, code: this.igFailSend.code, type: 'OAuthException' } });
            return out.json(200, { recipient_id: r.body?.recipient?.id, message_id: `mid.fake${++this.mid}` });
          }
          return;
        }
        if (this.bearer(r) === IG_FB_USER_TOKEN) {
          if (p === '/me/accounts' && r.method === 'GET') {
            const data = [{
              id: IG_FB_PAGE_ID,
              name: 'Acme Instagram Page',
            }];
            if (this.igFacebookMultiplePages) data.push({
              id: IG_FB_OTHER_PAGE_ID,
              name: 'Another Instagram Page',
            });
            return out.json(200, { data });
          }
          if (p === `/${IG_FB_PAGE_ID}` && r.method === 'GET') {
            return out.json(200, {
              id: IG_FB_PAGE_ID,
              name: 'Acme Instagram Page',
              access_token: IG_FB_PAGE_TOKEN,
              instagram_business_account: { id: IG_FB_ACCOUNT_ID, username: 'acme_facebook_candles' },
            });
          }
          if (p === `/${IG_FB_OTHER_PAGE_ID}` && r.method === 'GET') {
            return out.json(200, {
              id: IG_FB_OTHER_PAGE_ID,
              name: 'Another Instagram Page',
              access_token: 'EAAQ_other_page_token',
              instagram_business_account: { id: '17841400000000003', username: 'another_instagram' },
            });
          }
          return out.json(401, { error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } });
        }
        if (this.bearer(r) === IG_FB_PAGE_TOKEN) {
          if (p === `/${IG_FB_ACCOUNT_ID}` && r.method === 'GET') {
            return out.json(200, { id: IG_FB_ACCOUNT_ID, username: 'acme_facebook_candles', name: 'Acme Facebook Candles', account_type: 'BUSINESS' });
          }
          if (p === `/${IG_FB_PAGE_ID}/conversations` && r.method === 'GET') {
            const sorted = [...this.igConversations].map((c) => ({ id: c.id, updated_time: c.messages[0]?.created_time ?? new Date(0).toISOString() }));
            return out.json(200, { data: sorted.sort((a, b) => b.updated_time.localeCompare(a.updated_time)) });
          }
          if (p === `/${IG_FB_ACCOUNT_ID}/subscribed_apps` && r.method === 'GET') {
            return out.json(200, { data: this.igFacebookLoginSubscribed ? [{ id: 'app1', subscribed_fields: ['messages'] }] : [] });
          }
          if (p === `/${IG_FB_ACCOUNT_ID}/subscribed_apps` && r.method === 'POST') {
            this.igFacebookLoginSubscribed = true;
            return out.json(200, { success: true });
          }
          const convMatch = /^\/(conv_[\w-]+)$/.exec(p);
          if (convMatch && r.method === 'GET') {
            const conv = this.igConversations.find((c) => c.id === convMatch[1]);
            if (!conv) return out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
            const limit = Number(/messages\.limit\((\d+)\)/.exec(r.query.fields ?? '')?.[1] ?? 25);
            return out.json(200, { id: conv.id, messages: { data: conv.messages.slice(0, limit) } });
          }
          const msgMatch = /^\/(m_[\w.-]+)$/.exec(p);
          if (msgMatch && r.method === 'GET') {
            const message = this.igConversations.flatMap((c) => c.messages).find((m) => m.id === msgMatch[1]);
            return message ? out.json(200, message) : out.json(400, { error: { message: 'Unsupported get request.', code: 100 } });
          }
          if (p.endsWith('/messages') && r.method === 'POST') {
            if (this.igFailSend) return out.json(400, { error: { message: this.igFailSend.message, code: this.igFailSend.code, type: 'OAuthException' } });
            return out.json(200, { recipient_id: r.body?.recipient?.id, message_id: `mid.fake${++this.mid}` });
          }
          if (p.endsWith('/subscribed_apps')) return out.json(200, { success: true });
          return;
        }
        if (this.bearer(r) !== WA_TOKEN) return out.json(401, { error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } });
        if (p === `/${WA_PHONE_ID}` && r.method === 'GET') return out.json(200, { display_phone_number: '+91 98765 43210', verified_name: 'Acme Candles', quality_rating: 'GREEN', id: WA_PHONE_ID });
        if (p === `/${WA_WABA_ID}/subscribed_apps` && r.method === 'GET') {
          const apps = this.waSubscribedApps.length ? this.waSubscribedApps : this.waSubscribed ? [{ id: 'app1', name: 'AgentHive test' }] : [];
          return out.json(200, { data: apps.map((a) => ({ whatsapp_business_api_data: a })) });
        }
        if (p === `/${WA_WABA_ID}/subscribed_apps` && r.method === 'POST') {
          this.waSubscribed = true;
          if (this.waSubscribedApps.length && !this.waSubscribedApps.some((a) => a.id === '1150725930657514')) {
            this.waSubscribedApps.push({ id: '1150725930657514', name: 'AgentHive' });
          }
          return out.json(200, { success: true });
        }
        if (p === `/${WA_PHONE_ID}/messages` && r.method === 'POST') return out.json(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.out${++this.mid}` }] });
        return;
      }
      case 'twilio': {
        const auth = Buffer.from(String(r.headers.authorization ?? '').replace(/^Basic\s+/i, ''), 'base64').toString();
        if (auth !== `${TW_SID}:${TW_TOKEN}`) return out.json(401, { code: 20003, message: 'Authenticate', status: 401 });
        const base = `/2010-04-01/Accounts/${TW_SID}`;
        if (r.path === `${base}.json`) return out.json(200, { sid: TW_SID, friendly_name: 'Acme Candles', status: 'active' });
        if (r.path === `${base}/IncomingPhoneNumbers.json`) {
          const n = r.query.PhoneNumber;
          return out.json(200, { incoming_phone_numbers: !n || n === TW_NUMBER ? [{ sid: TW_NUMBER_SID, phone_number: TW_NUMBER, voice_url: this.twilioVoiceUrl }] : [] });
        }
        if (r.path === `${base}/IncomingPhoneNumbers/${TW_NUMBER_SID}.json` && r.method === 'POST') {
          this.twilioVoiceUrl = r.body?.VoiceUrl ?? null;
          return out.json(200, { sid: TW_NUMBER_SID, phone_number: TW_NUMBER, voice_url: this.twilioVoiceUrl });
        }
        const live = new RegExp(`^${base}/Calls/(CA[A-Za-z0-9]+)\\.json$`).exec(r.path);
        if (live && r.method === 'POST') {
          this.twilioCallUpdates.push({ sid: live[1]!, body: r.body });
          return out.json(200, { sid: live[1], status: 'in-progress' });
        }
        if (r.path === `${base}/Calls.json` && r.method === 'POST') {
          this.twilioCalls.push(r.body);
          return out.json(201, { sid: `CA${String(++this.mid).padStart(32, '0')}`, status: 'queued' });
        }
        return;
      }
      case 'tg': {
        const m = /^\/bot([^/]+)\/(\w+)$/.exec(r.path);
        if (!m) return;
        if (m[1] !== TG_TOKEN) return out.json(401, { ok: false, description: 'Unauthorized' });
        switch (m[2]) {
          case 'getMe':
            return out.json(200, { ok: true, result: { id: 777000111, username: 'acme_support_bot', first_name: 'Acme Support' } });
          case 'sendMessage':
            return out.json(200, { ok: true, result: { message_id: ++this.mid } });
          case 'setWebhook':
          case 'deleteWebhook':
            return out.json(200, { ok: true, result: true });
          case 'getUpdates': {
            const offset = Number(r.body?.offset ?? 0);
            const list = this.telegramUpdates.filter((u) => u.update_id >= offset);
            return out.json(200, { ok: true, result: list });
          }
        }
        return;
      }
      case 'google': {
        if (r.path === '/token') {
          if (r.body?.grant_type === 'refresh_token') {
            this.tokenRefreshes++;
            this.googleAccessToken = `ya29.refreshed${this.tokenRefreshes}`;
            return out.json(200, { access_token: this.googleAccessToken, expires_in: 3600 });
          }
          if (r.body?.code === 'bad-code') return out.json(400, { error: 'invalid_grant', error_description: 'Bad code' });
          return out.json(200, { access_token: this.googleAccessToken, refresh_token: 'refresh-1', expires_in: 3600, scope: 'openid email' });
        }
        if (r.path === '/userinfo') return out.json(200, this.googleIdentity);
        return;
      }
      case 'gmail': {
        if (!this.bearer(r).startsWith('ya29.')) return out.json(401, { error: { code: 401, message: 'Invalid Credentials' } });
        if (r.path === '/gmail/v1/users/me/messages' && r.method === 'GET') return out.json(200, { messages: this.gmailMessages.map((m) => ({ id: m.id, threadId: m.threadId })) });
        const mm = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(r.path);
        if (mm && r.method === 'GET') {
          const m = this.gmailMessages.find((x) => x.id === mm[1]);
          return m ? out.json(200, m) : out.json(404, { error: { code: 404, message: 'Not found' } });
        }
        if (r.path === '/gmail/v1/users/me/messages/send') return out.json(200, { id: `sent_${++this.mid}`, threadId: 't1' });
        return;
      }
      case 'github': {
        if (!/^Bearer ghp_/.test(String(r.headers.authorization ?? ''))) return out.json(401, { message: 'Bad credentials' });
        if (r.path === '/user') return out.json(200, { login: 'octocat', id: 583231, name: 'The Octocat' });
        if (r.path === '/repos/acme/web/pulls') {
          if (r.query.state === 'closed') return out.json(200, [{ number: 41, title: 'Add dark mode', state: 'closed', user: { login: 'dev1' }, head: { ref: 'dark' }, base: { ref: 'main' }, labels: [], created_at: '2026-11-10T00:00:00Z', updated_at: '2026-11-16T00:00:00Z', merged_at: '2026-11-16T00:00:00Z', html_url: 'https://github.com/acme/web/pull/41' }]);
          return out.json(200, [{ number: 42, title: 'Fix checkout bug', state: 'open', draft: false, user: { login: 'dev2' }, head: { ref: 'fix' }, base: { ref: 'main' }, labels: [], created_at: '2026-11-12T00:00:00Z', updated_at: '2026-11-12T00:00:00Z', html_url: 'https://github.com/acme/web/pull/42' }]);
        }
        if (r.path === '/repos/acme/web/issues') return out.json(200, [{ number: 7, title: 'Login fails on Safari', state: 'open', user: { login: 'cust' }, labels: [{ name: 'bug' }], body: 'It crashes', created_at: '2026-11-11T00:00:00Z', updated_at: '2026-11-11T00:00:00Z', html_url: 'https://github.com/acme/web/issues/7' }]);
        return;
      }
      case 'media': {
        // a pretend video file somebody hosts
        if (r.path === '/clip.mp4') return out.raw(200, Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, ...new Array(2000).fill(7)]), 'video/mp4');
        if (r.path === '/page.html') return out.raw(200, Buffer.from('<html></html>'), 'text/html');
        return;
      }
      case 'youtube': {
        if (!this.bearer(r).startsWith('ya29.')) return out.json(401, { error: { code: 401, message: 'Invalid Credentials' } });
        if (r.path === '/youtube/v3/channels') {
          if (r.query.part === 'contentDetails') return out.json(200, { items: [{ id: 'UC1', contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] });
          return out.json(200, { items: [{ id: 'UC1', snippet: { title: 'Acme Tech' }, statistics: { subscriberCount: '1200', viewCount: '98000', videoCount: '41' } }] });
        }
        if (r.path === '/youtube/v3/videos' && r.query.chart === 'mostPopular') {
          return out.json(200, { items: [{ id: 'v1', snippet: { title: 'New phone launch', channelTitle: 'Tech Daily', publishedAt: '2026-11-17T10:00:00Z' }, statistics: { viewCount: '1500000', likeCount: '90000' } }, { id: 'v2', snippet: { title: 'Cricket highlights', channelTitle: 'Sports Hub', publishedAt: '2026-11-17T08:00:00Z' }, statistics: { viewCount: '900000', likeCount: '40000' } }], _region: r.query.regionCode });
        }
        if (r.path === '/youtube/v3/playlistItems') return out.json(200, { items: [{ snippet: { title: 'Last week’s video', publishedAt: '2026-11-10T10:00:00Z', resourceId: { videoId: 'old1' } } }] });
        if (r.path === '/upload/youtube/v3/videos' && r.method === 'POST') {
          if (this.youtubeFail) return out.json(this.youtubeFail.status, { error: { code: this.youtubeFail.status, message: this.youtubeFail.message, errors: [{ reason: this.youtubeFail.reason }] } });
          this.youtubeUploads.push({ meta: r.body, bytes: 0, contentType: String(r.headers['x-upload-content-type'] ?? '') });
          return out.json(200, {}, { location: `${this.base('youtube')}/upload/session/${this.youtubeUploads.length}` });
        }
        const sess = /^\/upload\/session\/(\d+)$/.exec(r.path);
        if (sess && r.method === 'PUT') {
          const u = this.youtubeUploads[Number(sess[1]) - 1];
          if (u) u.bytes = r.bytes;
          return out.json(200, { id: `yt_video_${sess[1]}`, kind: 'youtube#video', snippet: u?.meta?.snippet });
        }
        return;
      }
      case 'bsky': {
        if (r.path === '/xrpc/com.atproto.server.createSession') {
          if (r.body?.password !== 'abcd-efgh-ijkl-mnop') return out.json(401, { error: 'AuthenticationRequired', message: 'Invalid identifier or password' });
          return out.json(200, this.bskySession(r.body?.identifier));
        }
        if (r.path === '/xrpc/com.atproto.server.refreshSession') {
          this.tokenRefreshes++;
          return out.json(200, this.bskySession('acme.bsky.social'));
        }
        if (r.path === '/xrpc/com.atproto.repo.createRecord' && r.method === 'POST') {
          if (this.bskyAccessTokenLife === 'expired-once') {
            this.bskyAccessTokenLife = 'fresh';
            return out.json(400, { error: 'ExpiredToken', message: 'Token has expired' });
          }
          if (!/^Bearer fakejwt\./.test(String(r.headers.authorization ?? ''))) return out.json(400, { error: 'ExpiredToken', message: 'Token has expired' });
          this.bskyPosts.push(r.body);
          return out.json(200, { uri: `at://${r.body?.repo}/app.bsky.feed.post/3kabc${this.bskyPosts.length}`, cid: 'bafyfake' });
        }
        return;
      }
      case 'discord': {
        const m = /^\/api\/webhooks\/(\d+)\/([\w-]+)$/.exec(r.path);
        if (!m) return;
        if (m[2] !== 'tokenAAAAAAAAAAAAAAAAAAAAAA') return out.json(404, { message: 'Unknown Webhook', code: 10015 });
        if (r.method === 'GET') return out.json(200, { id: m[1], name: 'Announcements', channel_id: '99887766554433221', guild_id: '11223344556677889' });
        if (r.method === 'POST') {
          this.discordPosts.push({ ...r.body, wait: r.query.wait });
          return out.json(200, { id: `msg_${this.discordPosts.length}`, channel_id: '99887766554433221' });
        }
        return;
      }
      case 'slack': {
        if (r.path === '/auth.test') return out.json(200, { ok: true, team: 'Acme', team_id: 'T1', user_id: 'U1', user: 'bot' });
        if (r.path === '/chat.postMessage') return out.json(200, { ok: true, channel: r.body?.channel, ts: '1700000000.0001' });
        return;
      }
      case 'brevo': {
        if (r.path === '/v3/senders' && r.method === 'GET') {
          return out.json(200, { senders: [{ id: 1, name: 'AgentHive Test', email: 'noreply@example.com', active: true }] });
        }
        if (r.path === '/v3/smtp/email' && r.method === 'POST') return out.json(201, { messageId: `mail_${this.calls.length}` });
        if (r.path === '/v3/transactionalSMS/send' && r.method === 'POST') return out.json(201, { messageId: this.calls.length });
        if (r.path === '/mcp' && r.method === 'POST') return out.json(200, { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'brevo-fake' } } });
        return;
      }
    }
  }
}

export function gmailMessage(id: string, opts: { from: string; subject: string; snippet: string; internalDate: number }) {
  return {
    id,
    threadId: `th_${id}`,
    snippet: opts.snippet,
    internalDate: String(opts.internalDate),
    labelIds: ['INBOX', 'UNREAD'],
    payload: { headers: [{ name: 'From', value: opts.from }, { name: 'To', value: 'boss@acme.test' }, { name: 'Subject', value: opts.subject }, { name: 'Date', value: new Date(opts.internalDate).toUTCString() }] },
  };
}
