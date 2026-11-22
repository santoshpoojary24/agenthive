import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';

let h: Harness;
let admin: Awaited<ReturnType<Harness['workspace']>>;

const HOOK_TOKEN = 'tokenAAAAAAAAAAAAAAAAAAAAAA';
const hookUrl = () => `${h.world.base('discord')}/api/webhooks/1122334455667788990/${HOOK_TOKEN}`;

before(async () => {
  h = await createHarness();
  admin = await h.workspace({ name: 'Social Co', email: 'social-admin@example.com' });
});
after(async () => h.close());

const run = (connId: string, action: string, params: Record<string, unknown>) => h.svc.connections.runAction(connId, action, params);
const connectOAuth = async (provider: string, family: string) => {
  const start = await admin.client.post(admin.w(`/apps/${provider}/oauth`), { returnTo: `/w/${admin.wid}/apps` });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const url = new URL(start.body.url);
  const cb = await admin.client.raw('GET', `/api/oauth/callback/${family}?code=good&state=${url.searchParams.get('state')}`);
  assert.match(cb.headers.get('location')!, new RegExp(`connected=${provider}`), cb.headers.get('location')!);
  return { url, id: h.svc.connections.list(admin.wid).find((c) => c.provider === provider)!.id };
};

describe('the new apps are listed', () => {
  it('YouTube, X, Discord and Bluesky show up under “Social & video”, with honest connect options', async () => {
    const catalog = (await admin.client.get(admin.w('/apps'))).body.catalog as any[];
    for (const key of ['youtube', 'x', 'discord', 'bluesky']) {
      const c = catalog.find((a) => a.key === key);
      assert.ok(c, `${key} is in the catalog`);
      assert.equal(c.category, 'Social & video');
    }
    assert.equal(catalog.find((a) => a.key === 'discord').connect.token.fields.length, 1);
    assert.equal(catalog.find((a) => a.key === 'bluesky').connect.token.fields.length, 2);
    assert.equal(catalog.find((a) => a.key === 'x').connect.oauth.ready, false, 'X one-click needs the platform keys first');
    assert.equal((await admin.client.post(admin.w('/apps/x/oauth'), {})).status, 409);
  });
});

describe('Discord', () => {
  let id = '';
  it('refuses addresses that are not Discord webhooks, including ones aimed at other servers', async () => {
    for (const bad of ['hello', 'https://example.com/api/webhooks/1122334455667788990/' + HOOK_TOKEN, 'http://169.254.169.254/api/webhooks/1122334455667788990/' + HOOK_TOKEN, 'https://discord.com/channels/1/2']) {
      const r = await admin.client.post(admin.w('/apps/discord/token'), { fields: { webhookUrl: bad } });
      assert.equal(r.status, 400, bad);
      assert.match(r.body.error.message, /web address|Discord webhook/i);
    }
    assert.equal(h.world.to('discord').length, 0, 'nothing was requested from any wrong address');
  });

  it('says plainly when the webhook was deleted', async () => {
    const r = await admin.client.post(admin.w('/apps/discord/token'), { fields: { webhookUrl: `${h.world.base('discord')}/api/webhooks/1122334455667788990/wrongwrongwrongwrongwrong` } });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /does not exist|deleted/i);
  });

  it('connects, names the account after the webhook, and posts without letting anyone be pinged', async () => {
    const r = await admin.client.post(admin.w('/apps/discord/token'), { fields: { webhookUrl: hookUrl() } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    id = r.body.connection.id;
    assert.match(r.body.connection.accountName, /Announcements/);
    const out: any = await run(id, 'post_message', { content: 'Big news @everyone: new video is live!', username: 'AgentHive' });
    assert.equal(out.posted, true);
    const sent = h.world.discordPosts.at(-1);
    assert.equal(sent.content, 'Big news @everyone: new video is live!');
    assert.deepEqual(sent.allowed_mentions, { parse: [] }, 'mentions are switched off');
    assert.equal(sent.username, 'AgentHive');
  });

  it('refuses an empty or over-long message before calling Discord', async () => {
    const before = h.world.to('discord').length;
    await assert.rejects(() => run(id, 'post_message', { content: '   ' }), /empty/i);
    await assert.rejects(() => run(id, 'post_message', { content: 'x'.repeat(2001) }), /2000/);
    assert.equal(h.world.to('discord').length, before);
  });

  it('keeps the webhook secret out of the saved connection details shown to people', async () => {
    const view = JSON.stringify((await admin.client.get(admin.w('/apps'))).body);
    assert.ok(!view.includes(HOOK_TOKEN), 'the secret part of the address is never sent to the browser');
  });
});

describe('Bluesky', () => {
  let id = '';
  it('catches the usual mistakes before contacting Bluesky', async () => {
    const calls = h.world.to('bsky').length;
    const a = await admin.client.post(admin.w('/apps/bluesky/token'), { fields: { handle: 'nodot', appPassword: 'abcd-efgh-ijkl-mnop' } });
    assert.equal(a.status, 400);
    const b = await admin.client.post(admin.w('/apps/bluesky/token'), { fields: { handle: 'acme.bsky.social', appPassword: 'my normal password' } });
    assert.equal(b.status, 400);
    assert.match(b.body.error.message, /app password/i);
    assert.equal(h.world.to('bsky').length, calls);
    const c = await admin.client.post(admin.w('/apps/bluesky/token'), { fields: { handle: 'acme.bsky.social', appPassword: 'zzzz-zzzz-zzzz-zzzz' } });
    assert.equal(c.status, 400);
    assert.match(c.body.error.message, /did not accept/i);
  });

  it('connects and publishes a post with clickable links', async () => {
    const r = await admin.client.post(admin.w('/apps/bluesky/token'), { fields: { handle: '@acme.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    id = r.body.connection.id;
    assert.equal(r.body.connection.accountName, '@acme.bsky.social');
    const out: any = await run(id, 'post', { text: 'New video: https://youtu.be/abc123 — café ☕' });
    assert.equal(out.posted, true);
    assert.match(out.url, /^https:\/\/bsky\.app\/profile\/acme\.bsky\.social\/post\/3kabc/);
    const rec = h.world.bskyPosts.at(-1);
    assert.equal(rec.repo, 'did:plc:acmefake123');
    assert.equal(rec.collection, 'app.bsky.feed.post');
    const facet = rec.record.facets[0];
    assert.equal(facet.features[0].uri, 'https://youtu.be/abc123');
    const bytes = new TextEncoder().encode(rec.record.text);
    assert.equal(new TextDecoder().decode(bytes.slice(facet.index.byteStart, facet.index.byteEnd)), 'https://youtu.be/abc123', 'the link marks exactly the web address');
  });

  it('counts characters the way Bluesky does and refuses a post that is too long', async () => {
    const before = h.world.bskyPosts.length;
    await assert.rejects(() => run(id, 'post', { text: 'a'.repeat(301) }), /300/);
    await run(id, 'post', { text: '😀'.repeat(300) }); // 300 characters, even though each is several bytes
    assert.equal(h.world.bskyPosts.length, before + 1);
  });

  it('signs in again by itself when the session has run out, then carries on', async () => {
    h.world.bskyAccessTokenLife = 'expired-once';
    const refreshes = h.world.tokenRefreshes;
    const out: any = await run(id, 'post', { text: 'Posted after the session expired' });
    assert.equal(out.posted, true);
    assert.equal(h.world.tokenRefreshes, refreshes + 1, 'the session was renewed once');
    assert.equal(h.svc.connections.list(admin.wid).find((c) => c.id === id)!.status, 'connected');
  });
});

describe('X (Twitter)', () => {
  let id = '';
  it('connects with one click once the platform has X keys, using PKCE and asking only to read and write posts', async () => {
    await h.svc.settings.set('x.client_id', 'x-client');
    await h.svc.settings.set('x.client_secret', 'x-secret');
    const { url, id: connId } = await connectOAuth('x', 'x');
    id = connId;
    assert.equal(url.origin + url.pathname, `${h.world.base('xauth')}/authorize`);
    assert.equal(url.searchParams.get('client_id'), 'x-client');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), 'tweet.read tweet.write users.read offline.access');
    assert.equal(h.svc.connections.list(admin.wid).find((c) => c.id === id)!.accountName, '@acme_tech');
    const tokenCall = h.world.to('x', '/2/oauth2/token')[0]!;
    assert.match(String(tokenCall.body.code_verifier), /.{43,}/, 'the PKCE verifier was sent');
  });

  it('publishes a post and a reply, and returns the address of the post', async () => {
    const out: any = await run(id, 'post', { text: 'Hello from AgentHive' });
    assert.equal(out.posted, true);
    assert.equal(out.url, `https://x.com/acme_tech/status/${out.post_id}`);
    assert.deepEqual(h.world.xPosts.at(-1), { text: 'Hello from AgentHive' });
    await run(id, 'post', { text: 'A reply', reply_to_post_id: '1800000000000099' });
    assert.deepEqual(h.world.xPosts.at(-1).reply, { in_reply_to_tweet_id: '1800000000000099' });
    await assert.rejects(() => run(id, 'post', { text: 'x', reply_to_post_id: 'not-a-number' }), /number/i);
  });

  it('renews an expired access token with the refresh token, and saves the new refresh token', async () => {
    h.world.xExpireOnce = true;
    const refreshes = h.world.tokenRefreshes;
    const out: any = await run(id, 'post', { text: 'After renewal' });
    assert.equal(out.posted, true);
    assert.equal(h.world.tokenRefreshes, refreshes + 1);
    const refreshCall = h.world.to('x', '/2/oauth2/token').at(-1)!;
    assert.equal(refreshCall.body.grant_type, 'refresh_token');
    assert.equal(refreshCall.body.refresh_token, 'xrefresh_0');
    h.world.xExpireOnce = true;
    await run(id, 'post', { text: 'Again' });
    assert.equal(h.world.to('x', '/2/oauth2/token').at(-1)!.body.refresh_token, `xrefresh_${refreshes + 1}`, 'the rotated refresh token was kept');
  });

  it('explains the two mistakes people actually hit: no credits and a duplicate post', async () => {
    h.world.xFailPost = { status: 402, body: { title: 'CreditsDepleted', detail: 'Your enrolled account does not have any credits' } };
    await assert.rejects(() => run(id, 'post', { text: 'x' }), /no credits left/i);
    h.world.xFailPost = { status: 403, body: { title: 'Forbidden', detail: 'You are not allowed to create a Tweet with duplicate content.' } };
    await assert.rejects(() => run(id, 'post', { text: 'x' }), /same as a recent one/i);
    h.world.xFailPost = null;
  });
});

describe('YouTube', () => {
  let id = '';
  it('connects with Google, naming the connection after the channel', async () => {
    await h.svc.settings.set('google.client_id', 'client-id-123');
    await h.svc.settings.set('google.client_secret', 'client-secret-456');
    const { url, id: connId } = await connectOAuth('youtube', 'google');
    id = connId;
    const scopes = url.searchParams.get('scope')!.split(' ');
    assert.ok(scopes.includes('https://www.googleapis.com/auth/youtube.upload'));
    assert.ok(scopes.includes('https://www.googleapis.com/auth/youtube.readonly'));
    assert.ok(!scopes.includes('https://www.googleapis.com/auth/drive.file'));
    assert.equal(url.searchParams.get('include_granted_scopes'), 'false');
    assert.equal(h.svc.connections.list(admin.wid).find((c) => c.id === id)!.accountName, 'Acme Tech');
  });

  it('shows what is trending in a country, and the channel’s own numbers', async () => {
    const t: any = await run(id, 'trending_videos', { region: 'in', limit: 5 });
    assert.equal(t.region, 'IN');
    assert.equal(t.videos[0].title, 'New phone launch');
    assert.equal(h.world.to('youtube', '/youtube/v3/videos').at(-1)!.query.regionCode, 'IN');
    const s: any = await run(id, 'channel_stats', {});
    assert.deepEqual({ channel: s.channel, subscribers: s.subscribers, videos: s.videos }, { channel: 'Acme Tech', subscribers: 1200, videos: 41 });
    const l: any = await run(id, 'list_my_videos', {});
    assert.equal(l.videos[0].id, 'old1');
  });

  it('uploads a video from a web address, private by default, and marks Shorts', async () => {
    const out: any = await run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: 'AI news in 30 seconds <b>', description: 'Daily AI update', tags: ['ai', 'news', '#shorts'], short: true });
    assert.equal(out.uploaded, true);
    assert.equal(out.privacy, 'private');
    assert.match(out.url, /watch\?v=yt_video_/);
    const up = h.world.youtubeUploads.at(-1)!;
    assert.equal(up.meta.status.privacyStatus, 'private');
    assert.equal(up.meta.status.selfDeclaredMadeForKids, false);
    assert.equal(up.meta.snippet.title, 'AI news in 30 seconds b', 'angle brackets are removed');
    assert.match(up.meta.snippet.description, /#Shorts$/);
    assert.deepEqual(up.meta.snippet.tags, ['ai', 'news', 'shorts']);
    assert.equal(up.contentType, 'video/mp4');
    assert.ok(up.bytes > 1000, 'the whole file was sent');
    assert.match(out.note, /private/i);
  });

  it('only goes public when asked to', async () => {
    const out: any = await run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: 'Public one', privacy: 'public' });
    assert.equal(out.privacy, 'public');
    assert.equal(h.world.youtubeUploads.at(-1)!.meta.status.privacyStatus, 'public');
    assert.equal(out.note, undefined);
  });

  it('refuses things that are not videos, and a video that is no longer there', async () => {
    const before = h.world.youtubeUploads.length;
    await assert.rejects(() => run(id, 'upload_video', { video: `${h.world.base('media')}/page.html`, title: 'x' }), /not a video/i);
    await assert.rejects(() => run(id, 'upload_video', { video: 'not a link', title: 'x' }), /web address/i);
    await assert.rejects(() => run(id, 'upload_video', { video: 'media:doesnotexist', title: 'x' }), /not in this workspace/i);
    await assert.rejects(() => run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: '   ' }), /title/i);
    assert.equal(h.world.youtubeUploads.length, before);
  });

  it('turns YouTube’s daily-limit and permission errors into advice', async () => {
    h.world.youtubeFail = { status: 403, reason: 'quotaExceeded', message: 'The request cannot be completed because you have exceeded your quota.' };
    await assert.rejects(() => run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: 'x' }), /limit for today/i);
    h.world.youtubeFail = { status: 403, reason: 'forbidden', message: 'Forbidden' };
    await assert.rejects(() => run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: 'x' }), /YouTube Data API is enabled/i);
    h.world.youtubeFail = null;
  });

  it('never follows an upload address that points away from YouTube', async () => {
    h.world.on(
      (r) => r.service === 'youtube' && r.path === '/upload/youtube/v3/videos',
      (_r, res) => res.json(200, {}, { location: 'https://evil.example/steal' }),
    );
    await assert.rejects(() => run(id, 'upload_video', { video: `${h.world.base('media')}/clip.mp4`, title: 'x' }), /valid upload address/i);
    h.world.reset();
  });
});
