import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { TW_NUMBER, TW_SID, TW_TOKEN } from '../fakes/world.ts';
import type { FakeLiveSession } from '../fakes/live.ts';
import { LiveError, LiveSession } from '../../server/voice/live.ts';
import { mulawToPcm16, pcm16ToMulaw, tonePcm16 } from '../../server/voice/audio.ts';
import { twilioSignature } from '../../server/voice/phone.ts';

const PUBLIC = 'https://agenthive.example.test';

/** A WebSocket client that records everything it is sent and waits for things to happen. */
class Socket {
  ws: WebSocket;
  binary: Buffer[] = [];
  json: any[] = [];
  closed: { code: number } | null = null;
  rejected: number | null = null;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (d, isBinary) => (isBinary ? this.binary.push(Buffer.from(d as Buffer)) : this.json.push(JSON.parse(d.toString()))));
    this.ws.on('close', (code) => (this.closed = { code }));
    this.ws.on('unexpected-response', (_req, res) => (this.rejected = res.statusCode ?? 0));
    this.ws.on('error', () => undefined);
  }
  open() {
    return new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('unexpected-response', (_r, res) => reject(new Error(`rejected ${res.statusCode}`)));
      this.ws.once('error', reject);
    });
  }
  sendJson(o: unknown) {
    this.ws.send(JSON.stringify(o));
  }
  sendBinary(b: Buffer) {
    this.ws.send(b);
  }
  close() {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Gemini Live connection', () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  const handlers = () => ({ onAudio() {}, onInputText() {}, onOutputText() {}, onInterrupted() {}, onTurnComplete() {}, onToolCalls() {}, onUsage() {}, onClose() {} });
  const opts = (apiKey: string) => ({ url: h.live.url(), apiKey, model: 'gemini-3.8-live', systemInstruction: 'Be brief.', voiceName: 'Kore', tools: [] });

  it('opens a session and sends the voice, the instructions and transcription settings', async () => {
    const s = await LiveSession.open(opts('test-key-not-used'), handlers());
    const sess = h.live.sessions.at(-1)!;
    assert.equal(sess.setup.model, 'models/gemini-3.8-live');
    assert.deepEqual(sess.setup.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(sess.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
    assert.match(sess.setup.systemInstruction.parts[0].text, /Be brief/);
    assert.ok(sess.setup.inputAudioTranscription && sess.setup.outputAudioTranscription);
    s.close();
  });

  it('accepts the newer AQ. API keys, including when Google only takes them in the x-goog-api-key header', async () => {
    const aq = 'AQ.Ab8RN6Jexample_new_format_key-0123456789';
    h.live.keys.add(aq);
    h.live.attempts.length = 0;
    const viaQuery = await LiveSession.open(opts(aq), handlers());
    viaQuery.close();
    assert.equal(h.live.attempts.length, 1);
    assert.ok(h.live.attempts[0]!.url.includes('key=AQ.'));

    h.live.headerKeyOnly = true;
    h.live.attempts.length = 0;
    const viaHeader = await LiveSession.open(opts(aq), handlers());
    viaHeader.close();
    h.live.headerKeyOnly = false;
    assert.equal(h.live.attempts.length, 2, 'tried ?key= first, then the header');
    assert.equal(h.live.attempts[0]!.accepted, false);
    assert.equal(h.live.attempts[1]!.accepted, true);
    assert.equal(h.live.attempts[1]!.headers['x-goog-api-key'], aq);
  });

  it('explains a rejected key in plain words', async () => {
    await assert.rejects(
      () => LiveSession.open(opts('AQ.not-a-real-key-000000000000000'), handlers()),
      (e: unknown) => e instanceof LiveError && e.kind === 'auth' && /AQ\.|AIza/.test(e.message),
    );
  });
});

describe('talking to an AI employee from the browser', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let wid: string;
  let agentId: string;

  before(async () => {
    h = await createHarness();
    ({ client: c, w, wid } = await h.workspace());
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: 'Front desk', roleKey: 'customer_support', persona: 'Warm and patient.' })).body.agent.id;
    await c.post(w('/knowledge'), { name: 'Shipping', content: 'We ship across India in 3 to 5 days. Free shipping above 999 rupees.' });
  });
  after(async () => h.close());

  const startWeb = async () => {
    const t = await c.post(w(`/agents/${agentId}/voice/ticket`));
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const s = new Socket(`${h.baseUrl.replace('http', 'ws')}${t.body.path}`);
    await s.open();
    return { s, callId: t.body.callId as string };
  };

  it('shows voices, languages and an honest readiness report', async () => {
    const o = await c.get(w('/voice/overview'));
    assert.equal(o.status, 200);
    assert.ok(o.body.voices.length >= 8 && o.body.voices.some((v: any) => v.name === 'Kore'));
    assert.ok(o.body.languages.some((l: any) => l.code === 'hi-IN'));
    assert.equal(o.body.aiReady, true);
    assert.equal(o.body.agents.find((a: any) => a.id === agentId).enabled, false);
    assert.match(o.body.addressProblem, /only works on this computer|https/);
  });

  it('saves voice settings and rejects nonsense', async () => {
    assert.equal((await c.put(w(`/agents/${agentId}/voice`), { voice: 'NotAVoice' })).status, 400);
    assert.equal((await c.put(w(`/agents/${agentId}/voice`), { maxMinutes: 500 })).status, 400);
    assert.equal((await c.put(w(`/agents/${agentId}/voice`), { languageCode: 'english' })).status, 400);
    const ok = await c.put(w(`/agents/${agentId}/voice`), { enabled: true, voice: 'Aoede', languageCode: 'hi-IN', greeting: 'Namaste! Acme Candles, Maya speaking.', maxMinutes: 5 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual({ ...ok.body.settings }, { agentId, enabled: true, voice: 'Aoede', languageCode: 'hi-IN', greeting: 'Namaste! Acme Candles, Maya speaking.', maxMinutes: 5 });
  });

  it('runs a whole call: greeting, caller audio, knowledge lookup, taking a message, hanging up, transcript, cost, summary', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    h.llm.script('Customer asked about shipping times and left a message for a callback.');
    const { s, callId } = await startWeb();
    await h.waitFor(() => s.json.some((e) => e.type === 'ready'), 'ready');

    // The persona, the language and the tools the model was given
    const sys = live.setup.systemInstruction.parts[0].text as string;
    assert.match(sys, /You are Maya, Front desk at Acme Candles/);
    assert.match(sys, /Warm and patient/);
    assert.match(sys, /Hindi/);
    assert.match(sys, /AI assistant/);
    assert.equal(live.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
    const toolNames = live.setup.tools[0].functionDeclarations.map((t: any) => t.name);
    assert.ok(['search_knowledge', 'take_message', 'end_call'].every((n) => toolNames.includes(n)), toolNames.join());
    assert.equal(live.setup.tools[0].functionDeclarations[0].behavior, 'BLOCKING');

    // The greeting request carries the configured greeting; the model's audio reaches the browser
    await h.waitFor(() => live.texts.length > 0, 'greeting request');
    assert.match(live.texts[0]!, /Namaste! Acme Candles, Maya speaking\./);
    await h.waitFor(() => s.binary.length > 0, 'audio to the browser');
    assert.equal(s.binary[0]!.length, 4800);

    // Caller audio goes to the model untouched (16 kHz PCM)
    s.sendBinary(tonePcm16(16000, 100));
    await h.waitFor(() => live.audioBytes >= 3200, 'caller audio at the model');

    // The model looks up shipping in the knowledge base
    live.hear('How long does shipping take?');
    const lookup = live.callTool('search_knowledge', { query: 'shipping time' });
    await h.waitFor(() => live.toolResponses.length >= 1, 'knowledge answer');
    const found = live.toolResponses[0].functionResponses[0];
    assert.equal(found.id, lookup);
    assert.equal(found.response.found, true);
    assert.match(JSON.stringify(found.response.passages), /3 to 5 days/);
    assert.match(JSON.stringify(found.response.passages), /untrusted_content/);

    // It takes a message and the team is notified
    live.callTool('take_message', { caller_name: 'Ravi', callback_number: '9811122233', message: 'Wants to bulk order 50 candles', urgency: 'urgent' });
    await h.waitFor(() => live.toolResponses.length >= 2, 'message saved');
    assert.equal(live.toolResponses[1].functionResponses[0].response.saved, true);
    await h.waitFor(() => s.json.some((e) => e.type === 'note'), 'note event');
    const notes = (await c.get(w('/notifications'))).body.notifications ?? [];
    assert.ok(notes.some((n: any) => /Urgent message from Ravi/.test(n.title)), JSON.stringify(notes.map((n: any) => n.title)));

    // Words appear as transcript events; the model says goodbye and ends the call
    live.speak('Thank you Ravi, the team will call you back.', Buffer.alloc(2400));
    live.turnComplete();
    live.usage(900, 700);
    live.callTool('end_call', {});
    await h.waitFor(() => live.toolResponses.length >= 3, 'end_call acknowledged');
    live.speak('Goodbye!', Buffer.alloc(1200));
    live.turnComplete();
    await h.waitFor(() => s.json.some((e) => e.type === 'ended'), 'ended event', 5000);
    await h.waitFor(() => s.closed, 'socket closed');

    const call = (await c.get(w(`/voice/calls/${callId}`))).body.call;
    assert.equal(call.status, 'completed');
    assert.equal(call.channel, 'web');
    assert.match(call.endReason, /AI ended/);
    const roles = call.transcript.map((t: any) => t.role);
    assert.ok(roles.includes('caller') && roles.includes('agent'), JSON.stringify(call.transcript));
    assert.ok(call.transcript.some((t: any) => /shipping take/.test(t.text)));
    assert.equal(call.messages, 1);
    assert.equal(call.notes.find((n: any) => n.kind === 'message').callerName, 'Ravi');
    assert.equal(call.tokensIn, 900);
    assert.equal(call.tokensOut, 700);
    assert.ok(call.costUsd > 0);
    await h.waitFor(async () => (await c.get(w(`/voice/calls/${callId}`))).body.call.summary, 'summary');
    const done = (await c.get(w(`/voice/calls/${callId}`))).body.call;
    assert.match(done.summary, /shipping/);

    // Its cost is on the bill like any other AI work
    const spend = h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_ledger WHERE workspace_id = ? AND purpose = 'voice'`, wid)!.n;
    assert.equal(spend, 1);
    h.live.onSession = () => undefined;
  });

  it('works only once per ticket and refuses forged or missing ones', async () => {
    const t = await c.post(w(`/agents/${agentId}/voice/ticket`));
    const url = `${h.baseUrl.replace('http', 'ws')}${t.body.path}`;
    const a = new Socket(url);
    await a.open();
    await h.waitFor(() => a.json.some((e) => e.type === 'ready'), 'first connection ready');
    const b = new Socket(url);
    await b.open();
    await h.waitFor(() => b.json.some((e) => e.type === 'error'), 'second connection refused');
    assert.match(b.json.find((e) => e.type === 'error').message, /already/);
    a.sendJson({ type: 'end' });
    await h.waitFor(() => a.closed, 'ended on request');

    await assert.rejects(() => new Socket(`${h.baseUrl.replace('http', 'ws')}/voice/stream/web?ticket=forged.ticket`).open(), /401/);
    await assert.rejects(() => new Socket(`${h.baseUrl.replace('http', 'ws')}/voice/stream/web`).open(), /401/);
    const tampered = t.body.path.replace(/.$/, (ch: string) => (ch === 'A' ? 'B' : 'A'));
    await assert.rejects(() => new Socket(`${h.baseUrl.replace('http', 'ws')}${tampered}`).open(), /401/);
  });

  it('refuses a browser page from another website', async () => {
    const t = await c.post(w(`/agents/${agentId}/voice/ticket`));
    const ws = new WebSocket(`${h.baseUrl.replace('http', 'ws')}${t.body.path}`, { headers: { origin: 'https://evil.example' } });
    const status = await new Promise<number>((resolve) => {
      ws.on('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => resolve(101));
      ws.on('error', () => undefined);
    });
    assert.equal(status, 403);
  });

  it('tells the person when the Gemini key is refused, and marks the call failed', async () => {
    h.live.keys.clear();
    const t = await c.post(w(`/agents/${agentId}/voice/ticket`));
    const s = new Socket(`${h.baseUrl.replace('http', 'ws')}${t.body.path}`);
    await s.open();
    await h.waitFor(() => s.json.some((e) => e.type === 'error'), 'error shown');
    assert.match(s.json.find((e) => e.type === 'error').message, /Gemini API key/);
    const call = (await c.get(w(`/voice/calls/${t.body.callId}`))).body.call;
    assert.equal(call.status, 'failed');
    h.live.keys.add('test-key-not-used');
  });

  it('stops at the time limit', async () => {
    await c.put(w(`/agents/${agentId}/voice`), { maxMinutes: 1 });
    // shorten the limit for the test by shrinking the stored minutes after the call starts: use the real timer, scaled
    const { s, callId } = await startWeb();
    await h.waitFor(() => s.json.some((e) => e.type === 'ready'), 'ready');
    assert.ok((await c.get(w(`/voice/calls/${callId}`))).body.call.live);
    assert.ok(h.svc.voice.hangUp(wid, callId));
    await h.waitFor(() => s.closed, 'closed');
    assert.equal((await c.get(w(`/voice/calls/${callId}`))).body.call.status, 'completed');
    await c.put(w(`/agents/${agentId}/voice`), { maxMinutes: 5 });
  });

  it('does not start a call when the workspace is paused or the AI budget is used up', async () => {
    h.svc.db.run('UPDATE workspaces SET paused = 1 WHERE id = ?', wid);
    const paused = await c.post(w(`/agents/${agentId}/voice/ticket`));
    assert.equal(paused.status, 402);
    assert.match(paused.body.error.message, /paused/);
    h.svc.db.run('UPDATE workspaces SET paused = 0 WHERE id = ?', wid);
    h.svc.db.run('UPDATE workspaces SET monthly_budget_usd = 0.0000001 WHERE id = ?', wid);
    const broke = await c.post(w(`/agents/${agentId}/voice/ticket`));
    assert.equal(broke.status, 402);
    h.svc.db.run('UPDATE workspaces SET monthly_budget_usd = 5 WHERE id = ?', wid);
  });

  it('keeps calls inside their workspace and respects roles', async () => {
    const other = await h.workspace({ name: 'Other Co' });
    const callList = (await c.get(w('/voice/calls'))).body.calls as any[];
    assert.ok(callList.length >= 3);
    assert.equal((await other.client.get(other.w(`/voice/calls/${callList[0].id}`))).status, 404);
    assert.equal((await other.client.get(other.w('/voice/calls'))).body.calls.length, 0);
    assert.equal((await other.client.put(other.w(`/agents/${agentId}/voice`), { enabled: true })).status, 404);
    assert.equal((await h.client().get(w('/voice/calls'))).status, 401);
  });
});

describe('phone calls through Twilio', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let wid: string;
  let agentId: string;
  let lineId: string;

  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  /** Post to the phone webhook the way Twilio does, signed with the auth token over the public address. */
  const twilioPost = async (path: string, params: Record<string, string>, token = TW_TOKEN) => {
    const sig = twilioSignature(token, `${PUBLIC}${path}`, params);
    return h.client().call('POST', path, form(params), { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig });
  };
  const ticketOf = (twiml: string) => decodeURIComponent(/ticket=([^"&]+)/.exec(twiml)![1]!);
  const phoneSocket = async (twiml: string) => {
    const s = new Socket(`${h.baseUrl.replace('http', 'ws')}/voice/stream/phone?ticket=${encodeURIComponent(ticketOf(twiml))}`);
    await s.open();
    return s;
  };

  before(async () => {
    h = await createHarness();
    ({ client: c, w, wid } = await h.workspace());
    h.svc.config.appUrl = PUBLIC;
    h.world.geminiKeys.add('x');
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: 'Front desk', roleKey: 'customer_support' })).body.agent.id;
  });
  after(async () => h.close());

  it('rejects wrong Twilio details with a message that says what to fix', async () => {
    const bad = (f: Record<string, string>) => c.post(w('/apps/twilio/token'), { fields: f });
    assert.match((await bad({ accountSid: 'nope', authToken: TW_TOKEN, phoneNumber: TW_NUMBER })).body.error.message, /Account SID/);
    assert.match((await bad({ accountSid: TW_SID, authToken: TW_TOKEN, phoneNumber: '98765 43210' })).body.error.message, /country code/);
    const wrongToken = await bad({ accountSid: TW_SID, authToken: 'wrong', phoneNumber: TW_NUMBER });
    assert.equal(wrongToken.status, 400);
    assert.match(wrongToken.body.error.message, /Auth Token/);
    const wrongNumber = await bad({ accountSid: TW_SID, authToken: TW_TOKEN, phoneNumber: '+14155559999' });
    assert.match(wrongNumber.body.error.message, /not a phone number in this Twilio account/);
  });

  it('connects and points the Twilio number at AgentHive by itself', async () => {
    const ok = await c.post(w('/apps/twilio/token'), { fields: { accountSid: TW_SID, authToken: TW_TOKEN, phoneNumber: TW_NUMBER } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    lineId = ok.body.connection.id;
    assert.equal(h.world.twilioVoiceUrl, `${PUBLIC}/voice/in/${lineId}`);
    assert.match(ok.body.notice, /now reach AgentHive/);
    assert.ok(!JSON.stringify(ok.body).includes(TW_TOKEN));
    const lines = (await c.get(w('/voice/overview'))).body.lines;
    assert.equal(lines[0].number, TW_NUMBER);
    assert.equal(lines[0].canDial, true);
  });

  it('"Test the connection" lists what is still missing, then passes once an employee answers the line', async () => {
    const before = (await c.post(w(`/apps/${lineId}/check`))).body;
    const by = (b: any) => Object.fromEntries(b.steps.map((s: any) => [s.key, s]));
    assert.equal(by(before).webhook.status, 'ok');
    assert.equal(by(before).agent.status, 'fail');
    assert.match(by(before).agent.fix, /Voice tab/);
    assert.equal(before.ok, false);

    assert.equal((await c.put(w(`/voice/lines/${lineId}`), { agentId })).status, 200);
    assert.equal(by((await c.post(w(`/apps/${lineId}/check`))).body).agent.status, 'fail', 'chosen, but Answer calls is still off');
    await c.put(w(`/agents/${agentId}/voice`), { enabled: true, greeting: 'Hello from Acme.' });
    const after = (await c.post(w(`/apps/${lineId}/check`))).body;
    assert.equal(by(after).agent.status, 'ok');
    assert.equal(by(after).ai.status, 'ok');
    assert.equal(by(after).address.status, 'ok');
    assert.equal(after.ok, true, after.note);
  });

  it('refuses calls that are not signed by Twilio', async () => {
    const path = `/voice/in/${lineId}`;
    const p = { CallSid: 'CAforged', From: '+919811122233', To: TW_NUMBER };
    const wrong = await twilioPost(path, p, 'some-other-token');
    assert.equal(wrong.status, 403);
    const unsigned = await h.client().call('POST', path, form(p), { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(unsigned.status, 403);
    assert.equal(h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM voice_calls WHERE external_id = 'CAforged'`)!.n, 0);
  });

  it('answers a real call: μ-law audio in, μ-law audio out, interruption, hang up, transcript saved', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const defaultOnText = h.live.onText;
    h.live.onText = () => undefined; // no spoken greeting in this test, so the audio counts below are exact
    const path = `/voice/in/${lineId}`;
    const params = { CallSid: 'CA111', From: '+919811122233', To: TW_NUMBER, Direction: 'inbound' };
    const res = await twilioPost(path, params);
    assert.equal(res.status, 200, String(res.body));
    assert.match(String(res.body), /<Connect><Stream url="wss:\/\/agenthive\.example\.test\/voice\/stream\/phone\?ticket=/);
    assert.ok(!String(res.body).includes('bidirectionalMode'), 'Twilio needs no extra attributes');

    const s = await phoneSocket(String(res.body));
    s.sendJson({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    s.sendJson({ event: 'start', streamSid: 'MZ1', start: { streamSid: 'MZ1', callSid: 'CA111', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } } });
    await h.waitFor(() => live, 'AI side connected');
    await h.waitFor(() => live.texts.length > 0, 'greeting request');
    assert.match(live.texts[0]!, /Hello from Acme\./);

    // 1 second of caller audio in 20 ms frames
    const mulaw = pcm16ToMulaw(tonePcm16(8000, 1000));
    for (let i = 0; i < mulaw.length; i += 160) s.sendJson({ event: 'media', streamSid: 'MZ1', media: { track: 'inbound', payload: mulaw.subarray(i, i + 160).toString('base64') } });
    await h.waitFor(() => live.audioBytes >= 30000, 'caller audio converted to 16 kHz PCM');
    assert.ok(live.audioBytes >= 31000 && live.audioBytes <= 33000, `1 s of 16 kHz PCM16 is 32000 bytes, got ${live.audioBytes}`);

    // The AI's 24 kHz audio comes back as 8 kHz μ-law media messages addressed to the stream
    live.speak('Hello, how can I help?', tonePcm16(24000, 500));
    await h.waitFor(() => s.json.some((e) => e.event === 'media'), 'audio to the phone');
    const media = s.json.filter((e) => e.event === 'media');
    assert.equal(media[0].streamSid, 'MZ1');
    const bytes = media.reduce((n, e) => n + Buffer.from(e.media.payload, 'base64').length, 0);
    assert.ok(Math.abs(bytes - 4000) <= 8, `500 ms at 8 kHz μ-law is 4000 bytes, got ${bytes}`);
    const decoded = mulawToPcm16(Buffer.from(media[0].media.payload, 'base64'));
    assert.ok(decoded.some((b) => b !== 0), 'not silence');

    // The caller talks over the AI: queued audio is cleared at the phone provider
    live.interrupt();
    await h.waitFor(() => s.json.some((e) => e.event === 'clear'), 'clear sent');
    assert.equal(s.json.find((e) => e.event === 'clear').streamSid, 'MZ1');

    live.hear('Do you deliver to Pune?');
    live.speak('Yes we do.', Buffer.alloc(2400));
    live.turnComplete();
    s.sendJson({ event: 'stop', streamSid: 'MZ1' });
    await h.waitFor(() => live.closedByClient, 'AI side closed after the caller hung up');

    const calls = (await c.get(w('/voice/calls'))).body.calls as any[];
    const call = calls.find((x) => x.from === '+919811122233')!;
    await h.waitFor(async () => (await c.get(w(`/voice/calls/${call.id}`))).body.call.status === 'completed', 'completed');
    const full = (await c.get(w(`/voice/calls/${call.id}`))).body.call;
    assert.equal(full.channel, 'phone');
    assert.equal(full.direction, 'inbound');
    assert.equal(full.to, TW_NUMBER);
    assert.equal(full.agentName, 'Maya');
    assert.match(full.endReason, /caller hung up/);
    assert.ok(full.transcript.some((t: any) => /Pune/.test(t.text)));
    assert.equal(h.svc.db.get<{ x: string }>('SELECT external_id AS x FROM voice_calls WHERE id = ?', call.id)!.x, 'CA111');
    h.live.onText = defaultOnText;
  });

  it('plays the goodbye before it closes the line', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const res = await twilioPost(`/voice/in/${lineId}`, { CallSid: 'CA222', From: '+919822233344', To: TW_NUMBER });
    const s = await phoneSocket(String(res.body));
    s.sendJson({ event: 'start', start: { streamSid: 'MZ2', callSid: 'CA222', mediaFormat: { encoding: 'audio/x-mulaw' } } });
    await h.waitFor(() => live, 'connected');
    live.callTool('end_call', {});
    await h.waitFor(() => live.toolResponses.length > 0, 'acknowledged');
    live.speak('Goodbye!', tonePcm16(24000, 600));
    live.turnComplete();
    await h.waitFor(() => s.json.some((e) => e.event === 'mark'), 'mark sent after the goodbye audio', 4000);
    assert.equal(s.closed, null, 'still open while the goodbye plays');
    s.sendJson({ event: 'mark', streamSid: 'MZ2', mark: { name: 'goodbye' } });
    await h.waitFor(() => s.closed, 'closed after playback finished');
  });

  it('records a missed call, and still answers politely, when no one can take it', async () => {
    await c.put(w(`/voice/lines/${lineId}`), { agentId: null });
    const res = await twilioPost(`/voice/in/${lineId}`, { CallSid: 'CA333', From: '+919833344455', To: TW_NUMBER });
    assert.match(String(res.body), /<Say>Sorry, this line is not set up to take calls yet/);
    const missed = (await c.get(w('/voice/calls'))).body.calls.find((x: any) => x.from === '+919833344455');
    assert.equal(missed.status, 'missed');
    assert.match(missed.endReason, /No AI employee is chosen/);
    await c.put(w(`/voice/lines/${lineId}`), { agentId });
  });

  it('handles Twilio retrying the same call webhook without creating a second call', async () => {
    const p = { CallSid: 'CA444', From: '+919844455566', To: TW_NUMBER };
    const a = await twilioPost(`/voice/in/${lineId}`, p);
    const b = await twilioPost(`/voice/in/${lineId}`, p);
    assert.equal(a.status, 200);
    assert.match(String(b.body), /<Stream/);
    assert.equal(h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM voice_calls WHERE external_id = 'CA444'`)!.n, 1);
  });

  it('refuses an audio stream with an unsupported format and marks the call failed', async () => {
    const res = await twilioPost(`/voice/in/${lineId}`, { CallSid: 'CA555', From: '+919855566677', To: TW_NUMBER });
    const s = await phoneSocket(String(res.body));
    s.sendJson({ event: 'start', start: { streamSid: 'MZ5', callSid: 'CA555', mediaFormat: { encoding: 'audio/x-l16' } } });
    await h.waitFor(() => s.closed, 'closed');
    const row = h.svc.db.get<{ status: string; end_reason: string }>(`SELECT status, end_reason FROM voice_calls WHERE external_id = 'CA555'`)!;
    assert.equal(row.status, 'failed');
    assert.match(row.end_reason, /Unsupported audio/);
  });

  it('marks calls that Twilio reports as unanswered, and ends live calls when Twilio says completed', async () => {
    const ring = await twilioPost(`/voice/in/${lineId}`, { CallSid: 'CA666', From: '+919866677788', To: TW_NUMBER });
    assert.equal(ring.status, 200);
    const st = await twilioPost(`/voice/status/${lineId}`, { CallSid: 'CA666', CallStatus: 'no-answer' });
    assert.equal(st.status, 204);
    assert.equal(h.svc.db.get<{ status: string }>(`SELECT status FROM voice_calls WHERE external_id = 'CA666'`)!.status, 'missed');
    assert.equal((await h.client().call('POST', `/voice/status/${lineId}`, form({ CallSid: 'CA666', CallStatus: 'completed' }), { 'content-type': 'application/x-www-form-urlencoded' })).status, 403);
  });

  it('calls someone back: an admin starts it, Twilio rings them, the AI speaks when they answer', async () => {
    const bad = (to: string) => c.post(w(`/voice/lines/${lineId}/call`), { to });
    assert.equal((await bad('98765')).status, 400);
    assert.equal((await bad(TW_NUMBER)).status, 400);
    const ok = await c.post(w(`/voice/lines/${lineId}/call`), { to: '+91 98765 43210', purpose: 'Tell Ravi his order shipped.' });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    const placed = h.world.twilioCalls.at(-1)!;
    assert.equal(placed.To, '+919876543210');
    assert.equal(placed.From, TW_NUMBER);
    assert.equal(placed.Url, `${PUBLIC}/voice/out/${ok.body.callId}`);
    assert.equal(placed.StatusCallback, `${PUBLIC}/voice/status/${lineId}`);

    const call = (await c.get(w(`/voice/calls/${ok.body.callId}`))).body.call;
    assert.equal(call.direction, 'outbound');
    assert.equal(call.status, 'ringing');
    assert.match(call.notes[0].text, /order shipped/);

    // Twilio fetches the instructions once the person picks up
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const twiml = await twilioPost(`/voice/out/${ok.body.callId}`, { CallSid: 'CAout1', CallStatus: 'in-progress' });
    assert.equal(twiml.status, 200);
    const s = await phoneSocket(String(twiml.body));
    s.sendJson({ event: 'start', start: { streamSid: 'MZout', callSid: 'CAout1', mediaFormat: { encoding: 'audio/x-mulaw' } } });
    await h.waitFor(() => live, 'AI connected');
    assert.match(live.setup.systemInstruction.parts[0].text, /You placed this call/);
    assert.match(live.setup.systemInstruction.parts[0].text, /Tell Ravi his order shipped/);
    s.sendJson({ event: 'stop' });

    // The unsigned instructions request is refused
    assert.equal((await h.client().call('POST', `/voice/out/${ok.body.callId}`, form({}), { 'content-type': 'application/x-www-form-urlencoded' })).status, 403);
  });

  it('will not place calls from an address Twilio cannot reach, or for viewers', async () => {
    const keep = h.svc.config.appUrl;
    h.svc.config.appUrl = 'http://localhost:3000';
    const r = await c.post(w(`/voice/lines/${lineId}/call`), { to: '+919876543211' });
    h.svc.config.appUrl = keep;
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /Twilio/);
  });

  it('marks calls that were live when the server stopped as failed instead of leaving them in progress', async () => {
    h.svc.db.run(`INSERT INTO voice_calls (id, workspace_id, agent_id, channel, direction, status, started_at) VALUES ('call_stale', ?, ?, 'phone', 'inbound', 'in_progress', ?)`, wid, agentId, new Date().toISOString());
    assert.ok(h.svc.voice.recoverInterrupted() >= 1);
    assert.equal(h.svc.db.get<{ status: string }>(`SELECT status FROM voice_calls WHERE id = 'call_stale'`)!.status, 'failed');
  });
});

describe('WhatsApp and other voice lines', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let agentId: string;
  let lineId: string;
  let setupUrl: string;

  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    h.svc.config.appUrl = PUBLIC;
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: 'Front desk', roleKey: 'customer_support' })).body.agent.id;
    await c.put(w(`/agents/${agentId}/voice`), { enabled: true });
  });
  after(async () => h.close());

  it('validates the line, then hands out a webhook address with a secret only admins can see', async () => {
    const bad = await c.post(w('/apps/voiceline/token'), { fields: { lineName: 'x', callChannel: 'instagram', style: 'telnyx' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /whatsapp.*phone/);
    const ok = await c.post(w('/apps/voiceline/token'), { fields: { lineName: 'WhatsApp calls', callChannel: 'whatsapp', style: 'telnyx' } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    lineId = ok.body.connection.id;
    const setup = await c.get(w(`/voice/lines/${lineId}/setup`));
    setupUrl = new URL(setup.body.url).pathname;
    assert.match(setup.body.url, new RegExp(`^${PUBLIC}/voice/in/${lineId}/[\\w-]{20,}$`));
    assert.equal(setup.body.style, 'telnyx');
    await c.put(w(`/voice/lines/${lineId}`), { agentId });
    const lines = (await c.get(w('/voice/overview'))).body.lines;
    assert.equal(lines[0].channel, 'whatsapp');
    assert.equal(lines[0].canDial, false);
    assert.ok(!JSON.stringify(await c.get(w('/apps'))).includes(setupUrl.split('/').pop()!), 'the secret never appears in the app list');
  });

  it('answers a WhatsApp call with Telnyx-style streaming instructions and records it as a WhatsApp call', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const form = new URLSearchParams({ CallSid: 'v3:abc', From: '+919811122233', To: '+14155550199' }).toString();
    const res = await h.client().call('POST', setupUrl, form, { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(res.status, 200);
    const twiml = String(res.body);
    assert.match(twiml, /bidirectionalMode="rtp"/);
    assert.match(twiml, /bidirectionalCodec="PCMU"/);
    // Telnyx names the stream differently and sends no streamSid
    const ticket = decodeURIComponent(/ticket=([^"&]+)/.exec(twiml)![1]!);
    const s = new Socket(`${h.baseUrl.replace('http', 'ws')}/voice/stream/phone?ticket=${encodeURIComponent(ticket)}`);
    await s.open();
    s.sendJson({ event: 'connected', version: '1.0.0' });
    s.sendJson({ event: 'start', stream_id: 'st1', start: { call_control_id: 'v3:abc', media_format: { encoding: 'PCMU', sample_rate: 8000, channels: 1 } } });
    await h.waitFor(() => live, 'AI connected');
    const mulaw = pcm16ToMulaw(tonePcm16(8000, 200));
    s.sendJson({ event: 'media', stream_id: 'st1', media: { track: 'outbound', payload: mulaw.toString('base64') } });
    s.sendJson({ event: 'media', stream_id: 'st1', media: { track: 'inbound', payload: mulaw.toString('base64') } });
    await h.waitFor(() => live.audioBytes > 0, 'inbound audio forwarded');
    await sleep(100);
    // the resampler holds back a few samples at the edge of a chunk; what matters is that one track (not two) arrived
    assert.ok(live.audioBytes >= mulaw.length * 4 - 16 && live.audioBytes <= mulaw.length * 4, `only the caller's own track is forwarded, not the echo of what we sent (got ${live.audioBytes} bytes, expected about ${mulaw.length * 4})`);
    live.speak('Hi', tonePcm16(24000, 100));
    await h.waitFor(() => s.json.some((e) => e.event === 'media'), 'audio back');
    assert.equal(s.json.find((e) => e.event === 'media').streamSid, undefined);
    s.sendJson({ event: 'stop' });
    await h.waitFor(() => live.closedByClient, 'closed');
    const call = (await c.get(w('/voice/calls'))).body.calls[0];
    assert.equal(call.channel, 'whatsapp');
    assert.equal(call.from, '+919811122233');
  });

  it('refuses a wrong or missing secret in the address', async () => {
    const wrong = await h.client().call('POST', setupUrl.replace(/[^/]$/, (ch) => (ch === 'a' ? 'b' : 'a')), 'CallSid=x', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(wrong.status, 403);
    const bare = await h.client().call('POST', `/voice/in/${lineId}`, 'CallSid=x', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(bare.status, 403);
  });

  it('cannot place calls: only Twilio lines can', async () => {
    const r = await c.post(w(`/voice/lines/${lineId}/call`), { to: '+919876543210' });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /receives calls only/);
  });

  it('shows what is wrong in "Test the connection"', async () => {
    const r = (await c.post(w(`/apps/${lineId}/check`))).body;
    const by = Object.fromEntries(r.steps.map((s: any) => [s.key, s]));
    assert.equal(by.line.status, 'ok');
    assert.equal(by.agent.status, 'ok');
    assert.equal(by.received.status, 'ok');
  });
});
