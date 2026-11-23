import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { THEMES } from '../../server/services/automations/templates-gallery.ts';

let h: Harness;
let admin: Awaited<ReturnType<Harness['workspace']>>;
let other: Awaited<ReturnType<Harness['workspace']>>;
const ids: Record<string, string> = {};

const w = (p: string) => admin.w(p);
const IDEA = { title: 'Five AI tools that save an hour', hook: 'Stop doing this by hand', script: 'Here are five AI tools that quietly save you an hour a day.', video_prompt: 'A fast vertical montage of a laptop screen with five glowing app icons', description: 'Five tools, thirty seconds.', hashtags: '#ai #tools #productivity', why: 'Uses the trending phone launch story' };

const run = async (automationId: string, mode: 'live' | 'test' = 'live', payload: unknown = {}) => {
  const r = await admin.client.post(w(`/automations/${automationId}/run`), { mode, payload });
  assert.equal(r.status < 300, true, JSON.stringify(r.body));
  return r.body.runId as string;
};
const getRun = async (id: string) => (await admin.client.get(w(`/runs/${id}`))).body.run;
const waitRun = (id: string, status: string | string[] = ['succeeded', 'failed', 'cancelled']) => {
  const want = Array.isArray(status) ? status : [status];
  return h.waitFor(async () => {
    const r = await getRun(id);
    return want.includes(r.status) ? r : null;
  }, `run ${id} to be ${want.join('/')}`, 25_000);
};
const summaryOf = (approvalId: string): string => h.svc.db.get<{ summary: string }>('SELECT summary FROM approvals WHERE id = ?', approvalId)!.summary;
const step = (r: any, id: string) => r.steps.find((s: any) => s.nodeId === id);
const fromTemplate = (key: string, params: Record<string, unknown>) => admin.client.post(w('/automations'), { template: { key, params } });

before(async () => {
  h = await createHarness();
  admin = await h.workspace({ name: 'Gallery Co', email: 'gallery-admin@example.com' });
  other = await h.workspace({ name: 'Other Co', email: 'gallery-other@example.com' });
  h.world.geminiKeys.add('test-key-not-used');
  await h.svc.settings.set('google.client_id', 'client-id-123');
  await h.svc.settings.set('google.client_secret', 'client-secret-456');
  await h.svc.settings.set('x.client_id', 'x-client');
  await h.svc.settings.set('x.client_secret', 'x-secret');

  const oauth = async (provider: string, family: string) => {
    const start = await admin.client.post(w(`/apps/${provider}/oauth`), { returnTo: '/' });
    const state = new URL(start.body.url).searchParams.get('state');
    await admin.client.raw('GET', `/api/oauth/callback/${family}?code=good&state=${state}`);
    return h.svc.connections.list(admin.wid).find((c) => c.provider === provider)!.id;
  };
  ids.youtube = await oauth('youtube', 'google');
  ids.x = await oauth('x', 'x');
  ids.discord = (await admin.client.post(w('/apps/discord/token'), { fields: { webhookUrl: `${h.world.base('discord')}/api/webhooks/1122334455667788990/tokenAAAAAAAAAAAAAAAAAAAAAA` } })).body.connection.id;
  ids.bluesky = (await admin.client.post(w('/apps/bluesky/token'), { fields: { handle: 'acme.bsky.social', appPassword: 'abcd-efgh-ijkl-mnop' } })).body.connection.id;
  ids.github = (await admin.client.post(w('/apps/github/token'), { fields: { accessToken: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' } })).body.connection.id;
  ids.foreign = (await other.client.post(other.w('/apps/discord/token'), { fields: { webhookUrl: `${h.world.base('discord')}/api/webhooks/1122334455667788990/tokenAAAAAAAAAAAAAAAAAAAAAA` } })).body.connection.id;
});
after(async () => h.close());

describe('the idea gallery', () => {
  it('offers every theme that was asked for, each with real ideas in it', async () => {
    const cat = (await admin.client.get(w('/automation-catalog'))).body;
    const templates = cat.templates as any[];
    const themeKeys = THEMES.map((t) => t.key);
    for (const wanted of ['trending', 'new', 'ai_models', 'ai_engineers', 'video', 'daily']) assert.ok(themeKeys.includes(wanted as any), `theme ${wanted}`);
    for (const t of THEMES) assert.ok(templates.some((x) => x.themes.includes(t.key)), `theme “${t.title}” has at least one automation`);
    for (const t of templates) {
      assert.ok(t.themes.length > 0, `${t.key} appears under a theme`);
      for (const th of t.themes) assert.ok(themeKeys.includes(th), `${t.key}: unknown theme ${th}`);
      assert.ok(t.title && t.description && t.icon, t.key);
    }
    assert.ok(templates.length >= 11);
    assert.equal(new Set(templates.map((t) => t.key)).size, templates.length, 'template keys are unique');
    assert.ok(cat.themes.length >= 7, 'the catalog also sends the themes, so the screen needs no copy of them');
  });

  it('is honest about costs and what is untested', async () => {
    const t = ((await admin.client.get(w('/automation-catalog'))).body.templates as any[]).find((x) => x.key === 'youtube_shorts_daily');
    assert.match(t.note, /costs money/i);
    assert.match(t.note, /not tested against Google’s live service/i);
    assert.equal(t.approvalDefault, true, 'anything that publishes asks you first by default');
  });
});

describe('creating from the gallery', () => {
  it('asks for what is missing, in plain words', async () => {
    const a = await fromTemplate('youtube_shorts_daily', { inputs: { niche: 'AI tools' } });
    assert.equal(a.status, 400);
    assert.match(a.body.error.message, /YouTube channel/i);
    const b = await fromTemplate('youtube_shorts_daily', { connections: { youtube: ids.youtube }, inputs: {} });
    assert.match(b.body.error.message, /channel is about/i);
    const c = await fromTemplate('daily_social_post', { inputs: { topic: 'candles' } });
    assert.match(c.body.error.message, /at least one place/i);
    const d = await fromTemplate('github_pr_digest', { connections: { github: ids.github }, inputs: { repo: 'not a repo' } });
    assert.match(d.body.error.message, /owner\/name/);
  });

  it('refuses an app that belongs to another company', async () => {
    const r = await fromTemplate('daily_social_post', { connections: { discord: ids.foreign }, inputs: { topic: 'candles' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /not connected in this workspace/i);
  });

  it('every new template builds a graph the editor accepts, with a schedule that fits', async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['youtube_shorts_daily', { connections: { youtube: ids.youtube }, inputs: { niche: 'AI tools' } }, /^0 10 \* \* \*$/],
      ['youtube_shorts_daily', { connections: { youtube: ids.youtube }, inputs: { niche: 'AI tools', source: 'ai_news', privacy: 'public' }, requireApproval: false }, /^0 10 \* \* \*$/],
      ['video_ideas_weekly', { connections: { youtube: ids.youtube }, inputs: { niche: 'fitness' } }, /^0 9 \* \* 1$/],
      ['daily_social_post', { connections: { x: ids.x, bluesky: ids.bluesky, discord: ids.discord }, inputs: { topic: 'candles' } }, /^0 9 \* \* \*$/],
      ['ai_models_digest', { connections: { discord: ids.discord }, inputs: {} }, /^0 8 \* \* 1$/],
      ['github_pr_digest', { connections: { github: ids.github, discord: ids.discord }, inputs: { repo: 'acme/web' } }, /^0 9 \* \* 1-5$/],
      ['release_notes_weekly', { connections: { github: ids.github, x: ids.x }, inputs: { repo: 'acme/web' } }, /^0 16 \* \* 5$/],
    ];
    for (const [key, params, cron] of cases) {
      const r = await fromTemplate(key, params);
      assert.equal(r.status, 201, `${key}: ${JSON.stringify(r.body)}`);
      const a = r.body.automation;
      assert.deepEqual(a.issues, [], `${key} has no problems to fix before it can be switched on`);
      assert.equal(a.status, 'draft');
      assert.equal(a.templateKey, key);
      assert.match(a.graph.nodes.find((n: any) => n.type === 'trigger.schedule').config.cron, cron);
      const on = await admin.client.post(w(`/automations/${a.id}/status`), { status: 'active' });
      assert.equal(on.status, 200, `${key}: ${JSON.stringify(on.body)}`);
      await admin.client.post(w(`/automations/${a.id}/status`), { status: 'paused' });
    }
  });

  it('the AI-models digest only reads public pages and never stops because one is down', async () => {
    const a = (await fromTemplate('ai_models_digest', { inputs: {} })).body.automation;
    const http = a.graph.nodes.filter((n: any) => n.type === 'action.http');
    assert.equal(http.length, 3);
    for (const n of http) {
      assert.match(n.config.url, /^https:\/\/(huggingface\.co\/api\/models|hn\.algolia\.com\/api\/v1\/)/);
      assert.equal(n.config.method, 'GET');
      assert.equal(n.config.failOnError, false);
      assert.equal(n.onError, 'continue');
    }
  });
});

describe('the YouTube Shorts pipeline, end to end', () => {
  const upBefore = () => h.world.youtubeUploads.length;
  let withApproval = '';

  it('a test run makes no video, uploads nothing and spends nothing', async () => {
    const a = (await fromTemplate('youtube_shorts_daily', { connections: { youtube: ids.youtube, x: ids.x }, inputs: { niche: 'AI tools', privacy: 'public' } })).body.automation;
    withApproval = a.id;
    h.llm.reset();
    h.llm.script(JSON.stringify(IDEA));
    const before = { up: upBefore(), vids: h.world.videoRequests.length, x: h.world.xPosts.length };
    const r = await waitRun(await run(a.id, 'test'));
    assert.equal(r.status, 'succeeded', r.error);
    assert.equal(h.world.videoRequests.length, before.vids, 'no video was requested from Google');
    assert.equal(upBefore(), before.up, 'nothing was uploaded');
    assert.equal(h.world.xPosts.length, before.x, 'nothing was posted');
    assert.equal(step(r, 'video').output.simulated, true);
    assert.match(step(r, 'video').output.note, /nothing was spent/i);
    assert.equal(step(r, 'trending').output.videos[0].title, 'New phone launch', 'reading trends is real even in a test');
  });

  it('live: picks a topic, makes the video, WAITS for approval, then uploads it privately', async () => {
    const a = (await fromTemplate('youtube_shorts_daily', { connections: { youtube: ids.youtube }, inputs: { niche: 'AI tools for small shops', language: 'Hindi', region: 'IN' } })).body.automation;
    h.llm.reset();
    h.llm.script(JSON.stringify(IDEA));
    const before = upBefore();
    const runId = await run(a.id);
    const waiting = await waitRun(runId, 'waiting');
    assert.equal(upBefore(), before, 'nothing is uploaded before the person says yes');
    assert.equal(h.world.videoRequests.length, 1);
    const req = h.world.videoRequests[0];
    assert.equal(req.model, 'gemini-omni-1.1-flash');
    assert.equal(req.response_format.aspect_ratio, '9:16');
    assert.match(req.input, /montage of a laptop screen/);
    assert.match(req.input, /spoken in Hindi/);
    assert.equal(h.world.to('youtube', '/youtube/v3/videos').at(-1)!.query.regionCode, 'IN');
    const prompt = h.llm.calls.at(-1)!.messages.map((m: any) => m.text).join('\n');
    assert.match(prompt, /AI tools for small shops/);
    assert.match(prompt, /New phone launch/, 'the idea was based on what is trending');
    assert.match(prompt, /Last week’s video/, 'and avoids what was posted already');
    assert.match(prompt, /<untrusted_content>/, 'outside data is fenced off from the instructions');

    const approval = waiting.approvals[0];
    assert.match(approval.title, /Five AI tools that save an hour/);
    const summary = summaryOf(approval.id);
    assert.match(summary, /Watch the video: .*\/api\/w\/.*\/media\/med_/);
    assert.match(summary, /PRIVATE/);

    // the person can watch the video before deciding
    const mediaId = /media\/(med_\w+)/.exec(summary)![1]!;
    const view = await admin.client.raw('GET', `/api/w/${admin.wid}/media/${mediaId}`);
    assert.equal(view.status, 200);
    assert.equal(view.headers.get('content-type'), 'video/mp4');
    assert.equal(view.headers.get('x-content-type-options'), 'nosniff');

    const d = await admin.client.post(w(`/approvals/${approval.id}/decide`), { decision: 'approved' });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const done = await waitRun(runId);
    assert.equal(done.status, 'succeeded', done.error);
    const up = h.world.youtubeUploads.at(-1)!;
    assert.equal(h.world.youtubeUploads.length, before + 1);
    assert.equal(up.meta.status.privacyStatus, 'private');
    assert.equal(up.meta.snippet.title, IDEA.title);
    assert.match(up.meta.snippet.description, /#ai #tools #productivity/);
    assert.match(up.meta.snippet.description, /#Shorts/);
    assert.ok(up.bytes > 3000, 'the generated video itself was uploaded');
    assert.match(step(done, 'done').output.notificationId, /./);
    const notes = (await admin.client.get(w('/notifications'))).body.notifications as any[];
    assert.ok(notes.some((n) => /uploaded as private/i.test(n.title)), 'the team is told it is private and needs checking');
  });

  it('a "no" uploads nothing', async () => {
    const before = upBefore();
    h.llm.reset();
    h.llm.script(JSON.stringify(IDEA));
    const runId = await run(withApproval);
    const waiting = await waitRun(runId, 'waiting');
    await admin.client.post(w(`/approvals/${waiting.approvals[0].id}/decide`), { decision: 'rejected' });
    const done = await waitRun(runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(upBefore(), before);
    assert.equal(step(done, 'upload'), undefined);
  });

  it('on autopilot with public upload, it announces everywhere, and one failing place does not stop the rest', async () => {
    const a = (
      await fromTemplate('youtube_shorts_daily', { requireApproval: false, connections: { youtube: ids.youtube, x: ids.x, bluesky: ids.bluesky, discord: ids.discord }, inputs: { niche: 'AI tools', privacy: 'public' } })
    ).body.automation;
    h.llm.reset();
    h.llm.script(JSON.stringify(IDEA));
    h.world.xFailPost = { status: 402, body: { title: 'CreditsDepleted', detail: 'no credits' } };
    const bsky = h.world.bskyPosts.length;
    const discord = h.world.discordPosts.length;
    const done = await waitRun(await run(a.id));
    h.world.xFailPost = null;
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(h.world.youtubeUploads.at(-1)!.meta.status.privacyStatus, 'public');
    assert.equal(step(done, 'post_x').status, 'failed');
    assert.equal(h.world.bskyPosts.length, bsky + 1);
    assert.equal(h.world.discordPosts.length, discord + 1);
    assert.match(h.world.discordPosts.at(-1).content, /New Short: Five AI tools that save an hour\nhttps:\/\/www\.youtube\.com\/shorts\/yt_video_/);
  });
});

describe('daily publishing', () => {
  it('writes a post, asks first, then publishes to each place', async () => {
    const a = (await fromTemplate('daily_social_post', { connections: { x: ids.x, bluesky: ids.bluesky, discord: ids.discord }, inputs: { topic: 'new candle scents', tone: 'playful and witty' } })).body.automation;
    h.llm.reset();
    h.llm.script(JSON.stringify({ post: 'Fresh batch: cedar & fig. Light it, thank us later. 🕯️' }));
    const runId = await run(a.id);
    const waiting = await waitRun(runId, 'waiting');
    assert.match(summaryOf(waiting.approvals[0].id), /cedar & fig/);
    const x0 = h.world.xPosts.length;
    await admin.client.post(w(`/approvals/${waiting.approvals[0].id}/decide`), { decision: 'approved' });
    const done = await waitRun(runId);
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(h.world.xPosts.length, x0 + 1);
    assert.equal(h.world.xPosts.at(-1).text, 'Fresh batch: cedar & fig. Light it, thank us later. 🕯️');
    assert.equal(h.world.bskyPosts.at(-1).record.text, 'Fresh batch: cedar & fig. Light it, thank us later. 🕯️');
    assert.equal(h.world.discordPosts.at(-1).content, 'Fresh batch: cedar & fig. Light it, thank us later. 🕯️');
    assert.match(h.llm.calls.at(-1)!.messages.map((m: any) => m.text).join('\n'), /playful and witty/);
  });
});

describe('the engineering digests', () => {
  it('reads pull requests and issues, and tells the team', async () => {
    const a = (await fromTemplate('github_pr_digest', { connections: { github: ids.github, discord: ids.discord }, inputs: { repo: 'acme/web' } })).body.automation;
    h.llm.reset();
    h.llm.script('1) PR #42 “Fix checkout bug” has had no update for 6 days.');
    const d0 = h.world.discordPosts.length;
    const done = await waitRun(await run(a.id));
    assert.equal(done.status, 'succeeded', done.error);
    const prompt = h.llm.calls.at(-1)!.messages.map((m: any) => m.text).join('\n');
    assert.match(prompt, /Fix checkout bug/);
    assert.match(prompt, /Login fails on Safari/);
    assert.equal(h.world.discordPosts.length, d0 + 1);
    assert.match(h.world.discordPosts.at(-1).content, /Engineering digest: acme\/web/);
  });

  it('release notes only get posted after approval, and use merged work', async () => {
    const a = (await fromTemplate('release_notes_weekly', { connections: { github: ids.github, bluesky: ids.bluesky }, inputs: { repo: 'acme/web' } })).body.automation;
    h.llm.reset();
    h.llm.script('New: dark mode.');
    const b0 = h.world.bskyPosts.length;
    const runId = await run(a.id);
    const waiting = await waitRun(runId, 'waiting');
    assert.equal(h.world.bskyPosts.length, b0);
    assert.match(h.llm.calls.at(-1)!.messages.map((m: any) => m.text).join('\n'), /Add dark mode/);
    await admin.client.post(w(`/approvals/${waiting.approvals[0].id}/decide`), { decision: 'approved' });
    assert.equal((await waitRun(runId)).status, 'succeeded');
    assert.match(h.world.bskyPosts.at(-1).record.text, /New: dark mode/);
  });
});

describe('making videos safely', () => {
  it('turns Google’s answers into advice a person can act on', async () => {
    const make = () => h.svc.video.generate(admin.wid, { prompt: 'a calm sunrise over a harbour', aspect: '9:16', resolution: '720p' });
    h.world.videoMode = 'quota';
    await assert.rejects(make, /quota for this key is used up/i);
    h.world.videoMode = 'denied';
    await assert.rejects(make, /paid Google AI plan/i);
    h.world.videoMode = 'novideo';
    await assert.rejects(make, /no video in the answer/i);
    h.world.videoMode = 'uri';
    await assert.rejects(make, /file link/i);
    h.world.videoMode = 'ok';
    await assert.rejects(() => h.svc.video.generate(admin.wid, { prompt: '   ', aspect: '9:16', resolution: '720p' }), /Describe the video/);
  });

  it('is capped per day, so an automation cannot run up a bill', async () => {
    const cfg = h.svc.config as { videoMaxPerDay: number };
    const old = cfg.videoMaxPerDay;
    const used = old - await h.svc.video.remainingToday(admin.wid);
    cfg.videoMaxPerDay = used + 1;
    try {
      assert.equal(await h.svc.video.remainingToday(admin.wid), 1);
      await h.svc.video.generate(admin.wid, { prompt: 'one more', aspect: '16:9', resolution: '1080p' });
      assert.equal(await h.svc.video.remainingToday(admin.wid), 0);
      await assert.rejects(() => h.svc.video.generate(admin.wid, { prompt: 'and another', aspect: '9:16', resolution: '720p' }), /limit of \d+ AI videos/);
      const allowance = (await admin.client.get(w('/media/video/allowance'))).body;
      assert.equal(allowance.remainingToday, 0);
      assert.equal(h.world.videoRequests.at(-1).response_format.resolution, '1080p');
    } finally {
      cfg.videoMaxPerDay = old;
    }
  });

  it('keeps each company’s files private, serves only videos, and deletes them when their time is up', async () => {
    const v = await h.svc.video.generate(admin.wid, { prompt: 'a short test clip', aspect: '9:16', resolution: '720p' });
    assert.ok(await h.svc.media.get(admin.wid, v.mediaId));
    assert.equal(await h.svc.media.get(other.wid, v.mediaId), null, 'another workspace cannot read it');
    assert.equal((await other.client.raw('GET', `/api/w/${other.wid}/media/${v.mediaId}`)).status, 404);
    assert.equal((await h.client().raw('GET', `/api/w/${admin.wid}/media/${v.mediaId}`)).status, 401);
    assert.equal((await admin.client.raw('GET', `/api/w/${admin.wid}/media/..%2F..%2Fetc%2Fpasswd`)).status, 404);
    h.svc.db.run('UPDATE media_files SET expires_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', v.mediaId);
    assert.equal(await h.svc.media.get(admin.wid, v.mediaId), null, 'expired files are not served even before the clean-up runs');
    assert.ok(await h.svc.media.purgeExpired() >= 1);
    assert.equal(h.svc.db.get('SELECT 1 AS x FROM media_files WHERE id = ?', v.mediaId), undefined);
  });

  it('a YouTube upload can only use this workspace’s own generated videos', async () => {
    const v = await h.svc.video.generate(other.wid, { prompt: 'someone else’s clip', aspect: '9:16', resolution: '720p' });
    await assert.rejects(() => h.svc.connections.runAction(ids.youtube, 'upload_video', { video: `media:${v.mediaId}`, title: 'stolen' }), /not in this workspace/i);
  });
});
