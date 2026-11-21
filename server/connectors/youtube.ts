import { AppError } from '../lib/errors.ts';
import { safeFetch } from '../lib/ssrf.ts';
import { gapi, googleOAuth } from './google.ts';
import { clip, S, type ActionContext, type ConnectorDef } from './types.ts';

const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

const base = (ctx: Pick<ActionContext, 'endpoints'>) => `${ctx.endpoints.youtubeApi.replace(/\/$/, '')}/youtube/v3`;
const uploadBase = (ctx: Pick<ActionContext, 'endpoints'>) => `${ctx.endpoints.youtubeApi.replace(/\/$/, '')}/upload/youtube/v3`;

/** Get the video's bytes from a web address or from a file made inside AgentHive (`media:<id>`). */
async function loadVideo(ctx: ActionContext, ref: string): Promise<{ bytes: Buffer; mime: string }> {
  const r = ref.trim();
  if (/^media:/i.test(r)) {
    const f = await ctx.media?.read(r.replace(/^media:/i, ''));
    if (!f) throw new AppError(404, 'bad_request', 'That video file is not in this workspace any more. Generated videos are kept for 7 days. Make it again.');
    return f;
  }
  if (!/^https?:\/\//i.test(r)) throw new AppError(400, 'bad_request', 'video must be a web address (https://…) or a video made earlier in this automation.');
  const res = await safeFetch(r, { allowPrivate: ctx.config.allowPrivateNetwork, allowHttp: ctx.config.allowPrivateNetwork, maxBytes: MAX_VIDEO_BYTES, timeoutMs: 120_000 });
  if (res.status < 200 || res.status >= 300) throw new AppError(502, 'youtube_error', `Could not download the video (the address answered ${res.status}).`);
  const mime = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (mime && !/^(video\/|application\/octet-stream|binary\/octet-stream)/.test(mime)) throw new AppError(400, 'bad_request', `That address is not a video file (it is ${mime}). Use a direct link to an .mp4 file.`);
  if (!res.bytes.length) throw new AppError(400, 'bad_request', 'The video file is empty.');
  return { bytes: res.bytes, mime: mime && mime.startsWith('video/') ? mime : 'video/mp4' };
}

const cleanText = (s: unknown, max: number) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, max);

/** YouTube accepts at most 500 characters of tags in total. */
function cleanTags(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((t) => String(t).replace(/[<>#]/g, '').trim()).filter(Boolean);
  const out: string[] = [];
  let used = 0;
  for (const t of list) {
    if (used + t.length + 1 > 480) break;
    out.push(t);
    used += t.length + 1;
  }
  return out;
}

export const youtube: ConnectorDef = {
  key: 'youtube',
  name: 'YouTube',
  category: 'Social & video',
  description: 'Upload videos and Shorts to your channel, look at what is trending, and read your channel stats.',
  color: '#FF0000',
  icon: 'Youtube',

  oauth: (() => {
    const g = googleOAuth(SCOPES);
    return {
      ...g,
      // Show the channel name instead of the Google email.
      exchange: async (args) => {
        const r = await g.exchange(args);
        try {
          const c = await gapi<any>({ fetch: args.env.fetch, credentials: r.credentials }, `${base({ endpoints: args.env.endpoints })}/channels`, { query: { part: 'snippet', mine: 'true' } });
          const ch = c?.items?.[0];
          if (ch) return { ...r, account: { ...r.account, id: `${r.account.id}`, name: String(ch.snippet?.title ?? r.account.name), meta: { ...r.account.meta, channelId: ch.id, channelTitle: ch.snippet?.title } } };
        } catch {
          /* the Google account may have no channel yet; the email is still a fine name */
        }
        return r;
      },
    };
  })(),

  triggers: [],

  actions: [
    {
      key: 'upload_video',
      title: 'Upload a video or Short',
      description:
        'Upload a video file to the connected YouTube channel. video is a direct https link to an .mp4 file, or a video made earlier in the automation. A vertical video up to 3 minutes is shown as a Short; set short to true to add #Shorts. Videos are PRIVATE unless privacy is set to public, so nothing goes live by accident. YouTube allows a limited number of uploads per day.',
      risk: 'external',
      params: S.object(
        {
          video: S.string('Direct https link to the video file (.mp4), or a video made earlier in this automation'),
          title: S.string('Video title (up to 100 characters)'),
          description: S.string('Description (up to 5000 characters). Add hashtags here.'),
          tags: S.array({ type: 'string' }, 'Optional keywords'),
          privacy: S.enum(['private', 'unlisted', 'public'], 'Who can watch it. Default private.'),
          short: S.boolean('Add #Shorts so YouTube treats it as a Short'),
          made_for_kids: S.boolean('Is this video made for children? Default false.'),
        },
        ['video', 'title'],
      ),
      summarize: (p) => `Upload to YouTube (${p.privacy ?? 'private'}): “${clip(p.title, 120)}”`,
      run: async (ctx, p) => {
        const title = cleanText(p.title, 100);
        if (!title) throw new AppError(400, 'bad_request', 'The video needs a title.');
        let description = cleanText(p.description, 5000);
        if (p.short && !/#shorts\b/i.test(`${title} ${description}`)) description = `${description}${description ? '\n\n' : ''}#Shorts`.slice(0, 5000);
        const privacy = ['private', 'unlisted', 'public'].includes(String(p.privacy)) ? String(p.privacy) : 'private';
        const file = await loadVideo(ctx, String(p.video ?? ''));
        const auth = { authorization: `Bearer ${ctx.credentials.accessToken}` };

        // Step 1: tell YouTube about the video and get a one-off upload address.
        const start = await ctx.fetch(`${uploadBase(ctx)}/videos?uploadType=resumable&part=snippet,status`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(file.bytes.length), 'x-upload-content-type': file.mime },
          body: JSON.stringify({ snippet: { title, description, tags: cleanTags(p.tags), categoryId: '22' }, status: { privacyStatus: privacy, selfDeclaredMadeForKids: p.made_for_kids === true } }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!start.ok) throw await uploadError(start);
        const where = start.headers.get('location');
        // The address must stay on YouTube's servers: the sign-in token goes with it.
        if (!where || new URL(where).origin !== new URL(ctx.endpoints.youtubeApi).origin) throw new AppError(502, 'youtube_error', 'YouTube did not give a valid upload address.');

        // Step 2: send the file.
        const put = await ctx.fetch(where, { method: 'PUT', headers: { ...auth, 'content-type': file.mime, 'content-length': String(file.bytes.length) }, body: file.bytes as unknown as BodyInit, signal: AbortSignal.timeout(300_000) });
        if (!put.ok) throw await uploadError(put);
        const v: any = await put.json().catch(() => ({}));
        if (!v?.id) throw new AppError(502, 'youtube_error', 'YouTube accepted the file but did not return a video id.');
        return {
          uploaded: true,
          video_id: v.id,
          url: `https://www.youtube.com/watch?v=${v.id}`,
          shorts_url: `https://www.youtube.com/shorts/${v.id}`,
          privacy,
          note: privacy === 'private' ? 'The video is private. Open YouTube Studio to make it public, or run this step with privacy set to public.' : undefined,
        };
      },
    },
    {
      key: 'trending_videos',
      title: 'See what is trending',
      description: 'The most popular videos on YouTube right now in a country (title, channel, views, id). Useful for finding topic ideas. region is a two-letter country code such as IN or US.',
      risk: 'read',
      params: S.object({ region: S.string('Two-letter country code, e.g. IN, US, GB (default IN)'), limit: S.integer('How many videos (1-25, default 10)'), category_id: S.string('Optional YouTube category id, e.g. 28 = Science & Technology, 24 = Entertainment') }),
      run: async (ctx, p) => {
        const region = /^[A-Za-z]{2}$/.test(String(p.region ?? '')) ? String(p.region).toUpperCase() : 'IN';
        const r = await gapi<any>(ctx, `${base(ctx)}/videos`, {
          query: { part: 'snippet,statistics', chart: 'mostPopular', regionCode: region, maxResults: clamp(p.limit, 10, 25), ...(p.category_id && /^\d{1,3}$/.test(String(p.category_id)) ? { videoCategoryId: String(p.category_id) } : {}) },
        });
        const videos = (Array.isArray(r?.items) ? r.items : []).map((i: any) => ({ id: i.id, title: i.snippet?.title, channel: i.snippet?.channelTitle, published: i.snippet?.publishedAt, views: Number(i.statistics?.viewCount ?? 0), likes: Number(i.statistics?.likeCount ?? 0), url: `https://www.youtube.com/watch?v=${i.id}` }));
        return { region, videos };
      },
    },
    {
      key: 'channel_stats',
      title: 'Channel numbers',
      description: 'Subscribers, total views and number of videos for the connected channel.',
      risk: 'read',
      params: S.object({}),
      run: async (ctx) => {
        const r = await gapi<any>(ctx, `${base(ctx)}/channels`, { query: { part: 'snippet,statistics', mine: 'true' } });
        const c = r?.items?.[0];
        if (!c) throw new AppError(404, 'youtube_error', 'This Google account has no YouTube channel yet. Create one on youtube.com first.');
        return { channel: c.snippet?.title, subscribers: c.statistics?.hiddenSubscriberCount ? null : Number(c.statistics?.subscriberCount ?? 0), views: Number(c.statistics?.viewCount ?? 0), videos: Number(c.statistics?.videoCount ?? 0) };
      },
    },
    {
      key: 'list_my_videos',
      title: 'My latest uploads',
      description: 'The newest videos on the connected channel (title, id, date), to avoid repeating a topic.',
      risk: 'read',
      params: S.object({ limit: S.integer('How many (1-25, default 10)') }),
      run: async (ctx, p) => {
        const ch = await gapi<any>(ctx, `${base(ctx)}/channels`, { query: { part: 'contentDetails', mine: 'true' } });
        const uploads = ch?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
        if (!uploads) return { videos: [] };
        const r = await gapi<any>(ctx, `${base(ctx)}/playlistItems`, { query: { part: 'snippet', playlistId: uploads, maxResults: clamp(p.limit, 10, 25) } });
        return { videos: (Array.isArray(r?.items) ? r.items : []).map((i: any) => ({ id: i.snippet?.resourceId?.videoId, title: i.snippet?.title, published: i.snippet?.publishedAt })) };
      },
    },
  ],
};

async function uploadError(res: Response): Promise<AppError> {
  const raw = await res.text().catch(() => '');
  let msg = raw.slice(0, 300);
  let reason = '';
  try {
    const j = JSON.parse(raw);
    msg = j?.error?.message ?? msg;
    reason = j?.error?.errors?.[0]?.reason ?? '';
  } catch {
    /* keep the raw text */
  }
  if (res.status === 401) return new AppError(401, 'google_token_invalid', 'YouTube rejected the saved sign-in. Connect YouTube again.');
  if (/quotaExceeded|uploadLimitExceeded|dailyLimitExceeded/i.test(reason)) return new AppError(429, 'youtube_quota', 'YouTube’s upload limit for today has been reached. Try again tomorrow (the limit resets at midnight Pacific time).');
  if (/forbidden|insufficientPermissions/i.test(reason) || res.status === 403) return new AppError(403, 'youtube_forbidden', `YouTube did not allow the upload: ${msg}. Check that the YouTube Data API is enabled in your Google Cloud project and that you approved the upload permission when connecting.`);
  return new AppError(502, 'youtube_error', `YouTube error: ${msg || res.status}`);
}

