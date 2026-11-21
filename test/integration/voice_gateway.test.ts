import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import { after, afterEach, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import type { FakeLiveSession } from '../fakes/live.ts';
import { pcm16ToMulaw, tonePcm16 } from '../../server/voice/audio.ts';
import { WebSocket, WebSocketServer } from 'ws';
import { Bridge } from '../../voice-gateway/src/bridge.ts';
import { Gateway, type GatewayOptions } from '../../voice-gateway/src/gateway.ts';
import { buildRtp, parseRtp, SILENCE, type RtpPacket } from '../../voice-gateway/src/rtp.ts';
import { cseqOf, header, paramOf, parseSip, type SipMessage } from '../../voice-gateway/src/sip.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = () => Math.random().toString(16).slice(2, 10);

/**
 * A pretend phone. It writes SIP the way a softphone or a PBX does (the messages below are typed out by hand, not built with the
 * gateway's own code), keeps an RTP port for audio, and records everything it receives.
 */
class Phone {
  sip = dgram.createSocket('udp4');
  rtp = dgram.createSocket('udp4');
  sipPort = 0;
  rtpPort = 0;
  messages: SipMessage[] = [];
  media: { at: number; pkt: RtpPacket }[] = [];
  callId = `${hex()}@phone.test`;
  tag = hex();
  private seq = 1000;
  private ts = 5000;

  async open() {
    await Promise.all([
      new Promise<void>((r) => this.sip.bind(0, '127.0.0.1', r)),
      new Promise<void>((r) => this.rtp.bind(0, '127.0.0.1', r)),
    ]);
    this.sipPort = this.sip.address().port;
    this.rtpPort = this.rtp.address().port;
    this.sip.on('message', (b) => {
      const m = parseSip(b);
      if (m) this.messages.push(m);
    });
    this.rtp.on('message', (b) => {
      const p = parseRtp(b);
      if (p) this.media.push({ at: performance.now(), pkt: p });
    });
    return this;
  }
  close() {
    this.sip.close();
    this.rtp.close();
  }

  sdp(o: { port?: number; formats?: string; proto?: string } = {}) {
    return ['v=0', 'o=phone 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', `m=audio ${o.port ?? this.rtpPort} ${o.proto ?? 'RTP/AVP'} ${o.formats ?? '0 101'}`, 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', 'a=sendrecv', ''].join('\r\n');
  }

  raw(gwPort: number, text: string) {
    this.sip.send(Buffer.from(text), gwPort, '127.0.0.1');
  }

  inviteText(gwPort: number, o: { from?: string; to?: string; body?: string; cseq?: number } = {}) {
    const body = o.body ?? this.sdp();
    return [
      `INVITE sip:${o.to ?? '+14155550199'}@127.0.0.1:${gwPort} SIP/2.0`,
      `Via: SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK${hex()};rport`,
      'Max-Forwards: 70',
      `From: "Asha" <sip:${o.from ?? '+919811122233'}@127.0.0.1>;tag=${this.tag}`,
      `To: <sip:${o.to ?? '+14155550199'}@127.0.0.1>`,
      `Call-ID: ${this.callId}`,
      `CSeq: ${o.cseq ?? 1} INVITE`,
      `Contact: <sip:asha@127.0.0.1:${this.sipPort}>`,
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n');
  }
  invite(gwPort: number, o: Parameters<Phone['inviteText']>[1] = {}) {
    this.raw(gwPort, this.inviteText(gwPort, o));
  }

  /** In-dialog request or ACK, with the To tag the gateway chose. */
  inDialog(gwPort: number, method: string, toTag: string, o: { cseq: number; body?: string; branch?: string }) {
    const body = o.body ?? '';
    this.raw(
      gwPort,
      [
        `${method} sip:agenthive@127.0.0.1:${gwPort} SIP/2.0`,
        `Via: SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK${o.branch ?? hex()};rport`,
        'Max-Forwards: 70',
        `From: "Asha" <sip:+919811122233@127.0.0.1>;tag=${this.tag}`,
        `To: <sip:+14155550199@127.0.0.1>;tag=${toTag}`,
        `Call-ID: ${this.callId}`,
        `CSeq: ${o.cseq} ${method}`,
        `Contact: <sip:asha@127.0.0.1:${this.sipPort}>`,
        ...(body ? ['Content-Type: application/sdp'] : []),
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        body,
      ].join('\r\n'),
    );
  }

  /** What the gateway sent us for a given request method (by CSeq), with the status. */
  responses(method: string) {
    return this.messages.filter((m) => !m.isRequest && cseqOf(m).method === method);
  }
  final(method: string) {
    return this.responses(method).find((m) => m.status >= 200);
  }
  requests(method: string) {
    return this.messages.filter((m) => m.isRequest && m.method === method);
  }

  /** Sends `ms` of audio as RTP, one 20 ms packet every 20 ms, to the port the gateway named in its answer. */
  async talk(gwRtpPort: number, mulaw: Buffer) {
    for (let i = 0; i + 160 <= mulaw.length; i += 160) {
      this.rtp.send(buildRtp({ seq: this.seq++, ts: (this.ts += 160), ssrc: 0xabc, payload: mulaw.subarray(i, i + 160) }), gwRtpPort, '127.0.0.1');
      await sleep(20);
    }
  }
  /** A packet the gateway must ignore. */
  sendKeypress(gwRtpPort: number) {
    this.rtp.send(buildRtp({ seq: this.seq++, ts: this.ts, ssrc: 0xabc, payload: Buffer.from([5, 0, 0, 160]), pt: 101 }), gwRtpPort, '127.0.0.1');
  }
}

const rtpPortOf = (answer: SipMessage) => Number(/m=audio (\d+)/.exec(answer.body)![1]);
const speechFrames = (p: Phone, since = 0) => p.media.filter((x) => x.at >= since && x.pkt.payload.some((b) => b !== SILENCE));

describe('free voice: the SIP gateway answers calls with an AI employee', () => {
  let h: Harness;
  let c: Client;
  let w: (p: string) => string;
  let agentId: string;
  let lineId: string;
  let lineUrl: string;
  let wrongUrl: string;
  const logs: { level: string; msg: string }[] = [];
  const gateways: Gateway[] = [];
  const phones: Phone[] = [];

  const startGateway = async (o: Partial<GatewayOptions> = {}) => {
    const gw = new Gateway({ lineUrl, sipHost: '127.0.0.1', sipPort: 0, allow: ['127.0.0.1'], rtpPorts: [0, 0], maxCalls: 3, log: (level, msg) => logs.push({ level, msg }), ...o });
    await gw.start();
    gateways.push(gw);
    return gw;
  };
  const newPhone = async () => {
    const p = await new Phone().open();
    phones.push(p);
    return p;
  };
  const callsRows = () => h.svc.db.all<{ id: string; status: string; external_id: string | null; end_reason: string | null }>('SELECT id, status, external_id, end_reason FROM voice_calls ORDER BY started_at');

  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    agentId = (await c.post(w('/agents'), { name: 'Maya', title: 'Front desk', roleKey: 'customer_support' })).body.agent.id;
    await c.put(w(`/agents/${agentId}/voice`), { enabled: true });
    const made = await c.post(w('/apps/voiceline/token'), { fields: { lineName: 'Free SIP line', callChannel: 'phone', style: 'sip' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    lineId = made.body.connection.id;
    await c.put(w(`/voice/lines/${lineId}`), { agentId });
    const setup = await c.get(w(`/voice/lines/${lineId}/setup`));
    assert.equal(setup.body.style, 'sip');
    const path = new URL(setup.body.url).pathname;
    lineUrl = `${h.baseUrl}${path}`;
    wrongUrl = `${h.baseUrl}${path.replace(/.$/, (ch) => (ch === 'a' ? 'b' : 'a'))}`;
  });
  after(async () => {
    for (const p of phones) p.close();
    for (const g of gateways) await g.stop();
    await h.close();
  });

  it('accepts the “sip” format for a voice line and refuses unknown ones', async () => {
    const bad = await c.post(w('/apps/voiceline/token'), { fields: { lineName: 'x', callChannel: 'phone', style: 'ftp' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /telnyx.*twilio.*sip/);
  });

  it('answers the line’s webhook in JSON for the gateway, with a one-use audio address and no phone-company XML', async () => {
    const res = await h.client().call('POST', new URL(lineUrl).pathname, JSON.stringify({ from: '+911234567890', to: '+14155550100', callId: 'direct-1' }), { 'content-type': 'application/json' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.action, 'stream');
    assert.match(res.body.url, /^ws:\/\/127\.0\.0\.1:\d+\/voice\/stream\/phone\?ticket=/);
    assert.match(res.body.callId, /^call_/);
    const row = h.svc.db.get<{ from_number: string; to_number: string; external_id: string; channel: string }>('SELECT from_number, to_number, external_id, channel FROM voice_calls WHERE id = ?', res.body.callId)!;
    assert.deepEqual({ ...row }, { from_number: '+911234567890', to_number: '+14155550100', external_id: 'direct-1', channel: 'phone' });
    const wrong = await h.client().call('POST', new URL(wrongUrl).pathname, '{}', { 'content-type': 'application/json' });
    assert.equal(wrong.status, 403);
    h.svc.voice.markFailed(res.body.callId, 'test cleanup');
  });

  it('runs a whole call: ring, answer, caller audio to the AI, AI audio back at 20 ms a packet, interruption, caller hangs up, transcript saved', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const defaultOnText = h.live.onText;
    h.live.onText = () => undefined; // no spoken greeting: the audio counts below stay exact
    const gw = await startGateway();
    const phone = await newPhone();

    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'the gateway answered');
    assert.equal(phone.responses('INVITE')[0]!.status, 100, 'Trying comes first');
    const ok = phone.final('INVITE')!;
    assert.equal(ok.status, 200);
    const toTag = paramOf(header(ok, 'to'), 'tag')!;
    assert.ok(toTag, 'the answer carries the gateway’s tag');
    assert.match(String(header(ok, 'content-type')), /application\/sdp/);
    assert.match(ok.body, /m=audio \d+ RTP\/AVP 0\r\n/);
    assert.match(ok.body, /a=rtpmap:0 PCMU\/8000/);
    assert.match(String(header(ok, 'contact')), /^<sip:agenthive@127\.0\.0\.1:\d+>$/);
    phone.inDialog(gw.sipPort, 'ACK', toTag, { cseq: 1 });
    const gwRtp = rtpPortOf(ok);

    await h.waitFor(() => live, 'AI side connected');
    // the gateway sends a steady stream of silence while nobody speaks, so the line and any NAT mapping stay open
    await h.waitFor(() => phone.media.length >= 5, 'silence frames');
    assert.ok(phone.media.every((m) => m.pkt.pt === 0 && m.pkt.payload.length === 160));
    assert.ok(phone.media.every((m) => m.pkt.payload.every((b) => b === SILENCE)));

    // 1 s of caller audio, plus a key press that must be ignored
    phone.sendKeypress(gwRtp);
    await phone.talk(gwRtp, pcm16ToMulaw(tonePcm16(8000, 1000)));
    await h.waitFor(() => live.audioBytes >= 30000, 'caller audio reached the AI as 16 kHz PCM');
    assert.ok(live.audioBytes >= 31000 && live.audioBytes <= 33000, `1 s of 16 kHz PCM16 is 32000 bytes, got ${live.audioBytes}`);

    // The AI speaks 500 ms. It arrives as 25 packets, 20 ms apart, with a marker on the first.
    const before = performance.now();
    live.speak('Hello, how can I help?', tonePcm16(24000, 500));
    await h.waitFor(() => speechFrames(phone, before).length >= 24, 'speech reached the phone', 3000);
    await sleep(120);
    const speech = speechFrames(phone, before);
    assert.ok(speech.length >= 24 && speech.length <= 27, `500 ms is 25 frames, got ${speech.length}`);
    const all = phone.media.map((m) => m.pkt);
    assert.ok(all.every((p, i) => i === 0 || p.seq === ((all[i - 1]!.seq + 1) & 0xffff)), 'sequence numbers count up by one');
    assert.ok(all.every((p, i) => i === 0 || p.ts === ((all[i - 1]!.ts + 160) >>> 0)), 'timestamps advance 160 per packet');
    assert.equal(new Set(all.map((p) => p.ssrc)).size, 1);
    const marked = all.filter((p) => p.marker);
    assert.ok(marked.length >= 1 && marked[marked.length - 1]!.payload.some((b) => b !== SILENCE), 'the marker sits on the first frame of speech');
    const times = phone.media.map((m) => m.at);
    const span = (times[times.length - 1]! - times[0]!) / (times.length - 1);
    assert.ok(span > 15 && span < 26, `packets are about 20 ms apart (${span.toFixed(1)} ms)`);

    // The caller talks over a long answer: what has not played yet is thrown away
    const t2 = performance.now();
    live.speak('A very long answer.', tonePcm16(24000, 3000));
    await h.waitFor(() => speechFrames(phone, t2).length >= 3, 'long answer started');
    live.interrupt();
    await sleep(1000);
    const played = speechFrames(phone, t2).length;
    assert.ok(played < 15, `3 s would be 150 frames and a second without the interruption would add 50; only ${played} were played`);

    live.hear('Do you deliver to Pune?');
    live.speak('Yes we do.', Buffer.alloc(2400));
    live.turnComplete();

    // the caller hangs up
    phone.inDialog(gw.sipPort, 'BYE', toTag, { cseq: 2 });
    await h.waitFor(() => phone.final('BYE'), 'BYE answered');
    assert.equal(phone.final('BYE')!.status, 200);
    await h.waitFor(() => live.closedByClient, 'AI side closed after the caller hung up');
    const row = callsRows().find((r) => r.external_id === phone.callId)!;
    await h.waitFor(() => h.svc.db.get<{ status: string }>('SELECT status FROM voice_calls WHERE id = ?', row.id)!.status === 'completed', 'completed');
    const full = (await c.get(w(`/voice/calls/${row.id}`))).body.call;
    assert.equal(full.channel, 'phone');
    assert.equal(full.direction, 'inbound');
    assert.equal(full.from, '+919811122233');
    assert.equal(full.to, '+14155550199');
    assert.equal(full.agentName, 'Maya');
    assert.match(full.endReason, /caller hung up/);
    assert.ok(full.transcript.some((t: any) => /Pune/.test(t.text)));
    assert.equal(gw.activeCalls, 0);
    // audio stops after the call: nothing more arrives
    const n = phone.media.length;
    await sleep(120);
    assert.equal(phone.media.length, n);
    h.live.onText = defaultOnText;
  });

  it('plays the goodbye to the end before it sends BYE, and the caller’s 200 OK finishes the call', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    const toTag = paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!;
    phone.inDialog(gw.sipPort, 'ACK', toTag, { cseq: 1 });
    await h.waitFor(() => live, 'AI connected');
    live.callTool('end_call', {});
    await h.waitFor(() => live.toolResponses.length > 0, 'acknowledged');
    const t0 = performance.now();
    live.speak('Goodbye!', tonePcm16(24000, 600));
    live.turnComplete();
    await h.waitFor(() => phone.requests('BYE').length > 0, 'the gateway hung up', 6000);
    const waited = performance.now() - t0;
    assert.ok(waited >= 500, `it waited for the goodbye to finish (${waited.toFixed(0)} ms)`);
    assert.ok(speechFrames(phone, t0).length >= 28, 'the whole goodbye was played first');
    const bye = phone.requests('BYE')[0]!;
    assert.equal(bye.uri, `sip:asha@127.0.0.1:${phone.sipPort}`, 'BYE goes to the caller’s contact address');
    assert.equal(paramOf(header(bye, 'from'), 'tag'), toTag, 'from our tag');
    assert.equal(paramOf(header(bye, 'to'), 'tag'), phone.tag, 'to their tag');
    assert.equal(header(bye, 'call-id'), phone.callId);
    // the caller answers 200 OK to the BYE
    phone.raw(
      gw.sipPort,
      ['SIP/2.0 200 OK', `Via: ${header(bye, 'via')}`, `From: ${header(bye, 'from')}`, `To: ${header(bye, 'to')}`, `Call-ID: ${phone.callId}`, `CSeq: ${header(bye, 'cseq')}`, 'Content-Length: 0', '', ''].join('\r\n'),
    );
    await h.waitFor(() => gw.activeCalls === 0, 'call forgotten');
    await h.waitFor(() => h.svc.db.get<{ status: string }>('SELECT status FROM voice_calls WHERE external_id = ?', phone.callId)!.status === 'completed', 'completed');
    // BYE is not repeated once it was answered
    const count = phone.requests('BYE').length;
    await sleep(700);
    assert.equal(phone.requests('BYE').length, count);
  });

  it('repeats BYE when the caller does not answer, then gives up', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    phone.inDialog(gw.sipPort, 'ACK', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 1 });
    await h.waitFor(() => live, 'AI connected');
    live.close();
    await h.waitFor(() => phone.requests('BYE').length >= 2, 'BYE repeated', 4000);
    assert.equal(new Set(phone.requests('BYE').map((m) => header(m, 'cseq'))).size, 1, 'a repeat is the same request');
  });

  it('repeats its answer until the caller confirms it, and hangs up on a caller that never does', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.responses('INVITE').filter((m) => m.status === 200).length >= 2, 'the 200 OK was repeated', 3000);
    phone.inDialog(gw.sipPort, 'ACK', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 1 });
    const n = phone.responses('INVITE').filter((m) => m.status === 200).length;
    await sleep(1500);
    assert.equal(phone.responses('INVITE').filter((m) => m.status === 200).length, n, 'no more repeats after ACK');
    await h.waitFor(() => live, 'connected');
    phone.inDialog(gw.sipPort, 'BYE', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 2 });
    await h.waitFor(() => live.closedByClient, 'closed');
  });

  it('does not create a second call when the caller repeats its INVITE', async () => {
    const gw = await startGateway();
    const phone = await newPhone();
    const text = phone.inviteText(gw.sipPort);
    const before = callsRows().length;
    phone.raw(gw.sipPort, text);
    phone.raw(gw.sipPort, text);
    phone.raw(gw.sipPort, text);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    await sleep(200);
    assert.equal(callsRows().length - before, 1);
    assert.equal(gw.activeCalls, 1);
    phone.inDialog(gw.sipPort, 'BYE', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 2 });
    await h.waitFor(() => phone.final('BYE'), 'BYE answered');
  });

  it('follows the caller when its audio moves (re-INVITE), and answers a repeated re-INVITE the same way', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const defaultOnText = h.live.onText;
    h.live.onText = () => undefined;
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    const toTag = paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!;
    phone.inDialog(gw.sipPort, 'ACK', toTag, { cseq: 1 });
    await h.waitFor(() => live, 'connected');
    const moved = await newPhone(); // a second RTP port on the same machine
    const body = phone.sdp({ port: moved.rtpPort });
    phone.inDialog(gw.sipPort, 'INVITE', toTag, { cseq: 2, body });
    phone.inDialog(gw.sipPort, 'INVITE', toTag, { cseq: 2, body });
    await h.waitFor(() => phone.responses('INVITE').filter((m) => m.status === 200 && cseqOf(m).n === 2).length >= 2, 're-INVITE answered twice');
    const again = phone.responses('INVITE').filter((m) => cseqOf(m).n === 2);
    assert.equal(again[0]!.body, again[1]!.body);
    assert.equal(rtpPortOf(again[0]!), rtpPortOf(phone.final('INVITE')!), 'the gateway keeps its own audio port');
    const t0 = performance.now();
    live.speak('Can you hear me?', tonePcm16(24000, 300));
    await h.waitFor(() => speechFrames(moved, t0).length >= 10, 'speech arrived at the new port');
    assert.equal(speechFrames(phone, t0).length, 0, 'and none at the old one');
    phone.inDialog(gw.sipPort, 'BYE', toTag, { cseq: 3 });
    await h.waitFor(() => live.closedByClient, 'closed');
    h.live.onText = defaultOnText;
  });

  it('refuses politely when no AI employee answers the line, and records a missed call', async () => {
    await c.put(w(`/voice/lines/${lineId}`), { agentId: null });
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    assert.equal(phone.final('INVITE')!.status, 480);
    phone.inDialog(gw.sipPort, 'ACK', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 1 });
    const row = callsRows().find((r) => r.external_id === phone.callId)!;
    assert.equal(row.status, 'missed');
    assert.match(String(row.end_reason), /No AI employee is chosen/);
    // a refusal is repeated until the caller acknowledges it, then it stops
    const n = phone.responses('INVITE').length;
    await sleep(1200);
    assert.equal(phone.responses('INVITE').length, n);
    await c.put(w(`/voice/lines/${lineId}`), { agentId });
  });

  it('says it is busy when too many calls are live, and keeps the live call working', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway({ maxCalls: 1 });
    const first = await newPhone();
    const second = await newPhone();
    first.invite(gw.sipPort);
    await h.waitFor(() => first.final('INVITE'), 'first answered');
    first.inDialog(gw.sipPort, 'ACK', paramOf(header(first.final('INVITE')!, 'to'), 'tag')!, { cseq: 1 });
    second.invite(gw.sipPort);
    await h.waitFor(() => second.final('INVITE'), 'second answered');
    assert.equal(second.final('INVITE')!.status, 486);
    await h.waitFor(() => live, 'connected');
    assert.equal(gw.activeCalls, 1);
    first.inDialog(gw.sipPort, 'BYE', paramOf(header(first.final('INVITE')!, 'to'), 'tag')!, { cseq: 2 });
    await h.waitFor(() => live.closedByClient, 'closed');
  });

  it('refuses offers it cannot carry, with the reason', async () => {
    const gw = await startGateway();
    for (const [body, why] of [
      [new Phone().sdp({ formats: '8 18' }), /μ-law/],
      [new Phone().sdp({ proto: 'RTP/SAVP' }), /SRTP/],
      ['', /no audio offer/],
    ] as const) {
      const phone = await newPhone();
      phone.invite(gw.sipPort, { body });
      await h.waitFor(() => phone.final('INVITE'), 'answered');
      const res = phone.final('INVITE')!;
      assert.equal(res.status, 488);
      assert.match(String(header(res, 'warning')), why);
    }
    assert.equal(gw.activeCalls, 0);
  });

  it('answers OPTIONS pings, and tells a caller it does not know a call or a method', async () => {
    const gw = await startGateway();
    const phone = await newPhone();
    const req = (method: string, extra = '') => `${method} sip:agenthive@127.0.0.1:${gw.sipPort} SIP/2.0\r\nVia: SIP/2.0/UDP 127.0.0.1:${phone.sipPort};branch=z9hG4bK${hex()};rport\r\nFrom: <sip:p@127.0.0.1>;tag=${phone.tag}\r\nTo: <sip:agenthive@127.0.0.1>${extra}\r\nCall-ID: ${hex()}\r\nCSeq: 1 ${method}\r\nContent-Length: 0\r\n\r\n`;
    phone.raw(gw.sipPort, req('OPTIONS'));
    phone.raw(gw.sipPort, req('BYE', ';tag=nope'));
    phone.raw(gw.sipPort, req('REGISTER'));
    phone.raw(gw.sipPort, req('CANCEL'));
    await h.waitFor(() => phone.messages.length >= 4, 'four replies');
    const by = Object.fromEntries(phone.messages.map((m) => [cseqOf(m).method, m]));
    assert.equal(by.OPTIONS!.status, 200);
    assert.match(String(header(by.OPTIONS!, 'allow')), /INVITE/);
    assert.equal(by.BYE!.status, 481);
    assert.equal(by.REGISTER!.status, 405);
    assert.equal(by.CANCEL!.status, 481);
  });

  it('ignores addresses that are not allowed: no answer, no call, nothing to scan', async () => {
    const gw = await startGateway({ allow: ['10.9.9.9'] });
    const phone = await newPhone();
    const before = callsRows().length;
    phone.invite(gw.sipPort);
    await sleep(500);
    assert.equal(phone.messages.length, 0);
    assert.equal(callsRows().length, before);
    assert.ok(logs.some((l) => /not allowed/.test(l.msg)));
  });

  it('limits how many calls one address can start in a minute', async () => {
    const gw = await startGateway({ invitesPerMinute: 2 });
    const phone = await newPhone();
    const caller = async () => {
      const p = await newPhone();
      p.invite(gw.sipPort);
      await h.waitFor(() => p.final('INVITE'), 'answered');
      return p.final('INVITE')!.status;
    };
    void phone;
    const statuses = [await caller(), await caller(), await caller()];
    assert.deepEqual(statuses.slice(0, 2).every((s) => s === 200 || s === 486 || s === 480), true);
    assert.equal(statuses[2], 503);
  });

  it('a caller who hangs up before the call is answered stops everything cleanly (CANCEL)', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const stalling: typeof fetch = async (input, init) => {
      await Promise.race([held, new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))]);
      return fetch(input, init);
    };
    const sessionsBefore = h.live.sessions.length;
    const gw = await startGateway({ fetchImpl: stalling });
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.responses('INVITE').some((m) => m.status === 100), 'trying');
    phone.raw(
      gw.sipPort,
      [`CANCEL sip:+14155550199@127.0.0.1:${gw.sipPort} SIP/2.0`, `Via: SIP/2.0/UDP 127.0.0.1:${phone.sipPort};branch=z9hG4bK${hex()};rport`, `From: "Asha" <sip:+919811122233@127.0.0.1>;tag=${phone.tag}`, 'To: <sip:+14155550199@127.0.0.1>', `Call-ID: ${phone.callId}`, 'CSeq: 1 CANCEL', 'Content-Length: 0', '', ''].join('\r\n'),
    );
    await h.waitFor(() => phone.final('CANCEL') && phone.final('INVITE'), 'both answered');
    assert.equal(phone.final('CANCEL')!.status, 200);
    assert.equal(phone.final('INVITE')!.status, 487);
    release();
    await sleep(300);
    assert.equal(h.live.sessions.length, sessionsBefore, 'the AI was never connected');
    assert.equal(gw.activeCalls, 0);
  });

  it('answers 503 and keeps running when AgentHive refuses the line address', async () => {
    const gw = await startGateway({ lineUrl: wrongUrl });
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    assert.equal(phone.final('INVITE')!.status, 503);
    assert.ok(logs.some((l) => l.level === 'warn' && /could not be answered/.test(l.msg)));
    assert.ok(!logs.some((l) => /sEcReT|ticket=/.test(l.msg)), 'no secrets in the log');
  });

  it('answers 503 when AgentHive cannot be reached at all', async () => {
    const gw = await startGateway({ lineUrl: 'http://127.0.0.1:9/voice/in/x/y' });
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    assert.equal(phone.final('INVITE')!.status, 503);
    assert.ok(header(phone.final('INVITE')!, 'retry-after'));
  });

  it('can reach the app by another address (WS_BASE), and refuses a stream address that is not a websocket', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway({ wsBase: `ws://127.0.0.1:${new URL(h.baseUrl).port}/` });
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    assert.equal(phone.final('INVITE')!.status, 200);
    await h.waitFor(() => live, 'connected');
    phone.inDialog(gw.sipPort, 'BYE', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 2 });
    await h.waitFor(() => live.closedByClient, 'closed');

    const bad = await startGateway({ fetchImpl: async () => new Response(JSON.stringify({ action: 'stream', url: 'http://example.test/x' }), { headers: { 'content-type': 'application/json' } }) });
    const p2 = await newPhone();
    p2.invite(bad.sipPort);
    await h.waitFor(() => p2.final('INVITE'), 'answered');
    assert.equal(p2.final('INVITE')!.status, 503);
  });

  it('hangs up live calls when the gateway stops', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const gw = await startGateway();
    const phone = await newPhone();
    phone.invite(gw.sipPort);
    await h.waitFor(() => phone.final('INVITE'), 'answered');
    phone.inDialog(gw.sipPort, 'ACK', paramOf(header(phone.final('INVITE')!, 'to'), 'tag')!, { cseq: 1 });
    await h.waitFor(() => live, 'connected');
    await gw.stop();
    assert.equal(phone.requests('BYE').length >= 1, true);
    await h.waitFor(() => live.closedByClient, 'AI side closed');
  });

  it('“Test the connection” works for a SIP line', async () => {
    const r = (await c.post(w(`/apps/${lineId}/check`))).body;
    const by = Object.fromEntries(r.steps.map((s: any) => [s.key, s]));
    assert.equal(by.agent.status, 'ok');
    assert.equal(by.received.status, 'ok');
  });
});

/**
 * The audio bridge on its own, against a pretend AgentHive (a plain WebSocket server) and a pretend phone (a UDP socket), so
 * that every message in both directions is checked without anything else in the way.
 */
describe('the audio bridge', () => {
  let wss: WebSocketServer;
  let app!: WebSocket; // the app's end of the audio socket
  let appMessages: any[] = [];
  let bridge!: Bridge;
  let rtp!: dgram.Socket;
  let phone!: Phone;
  let closedWhy: string | null = null;
  const echoes: { at: number; name: string }[] = [];

  const setup = async (trusted = ['127.0.0.1']) => {
    tornDown = false;
    appMessages = [];
    closedWhy = null;
    echoes.length = 0;
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const accepted = new Promise<WebSocket>((r) => wss.once('connection', r));
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as any).port}`);
    await new Promise<void>((r) => ws.once('open', () => r()));
    app = await accepted;
    app.on('message', (d) => {
      const m = JSON.parse(d.toString());
      appMessages.push(m);
      if (m.event === 'mark') echoes.push({ at: performance.now(), name: m.mark.name });
    });
    phone = await newPhone();
    rtp = dgram.createSocket('udp4');
    await new Promise<void>((r) => rtp.bind(0, '127.0.0.1', r));
    bridge = new Bridge({ rtp, remote: { address: '127.0.0.1', port: phone.rtpPort }, trusted, ws, streamSid: 'MZtest', callSid: 'call-1', log: () => undefined, onAppClosed: (why) => (closedWhy = why) });
    bridge.start();
  };
  let tornDown = true;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    bridge.stop();
    app.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  };
  afterEach(teardown); // also when a check fails, so nothing is left running
  const appSends = (o: unknown) => app.send(JSON.stringify(o));
  const mediaMsg = (bytes: Buffer) => ({ event: 'media', media: { payload: bytes.toString('base64') } });

  const phones: Phone[] = [];
  const newPhone = async () => {
    const p = await new Phone().open();
    phones.push(p);
    return p;
  };
  after(() => phones.forEach((p) => p.close()));

  it('starts the stream the way Twilio does: connected, then start with the format', async () => {
    await setup();
    await h2waitFor(() => appMessages.some((m) => m.event === 'start'));
    assert.equal(appMessages[0].event, 'connected');
    const start = appMessages.find((m) => m.event === 'start');
    assert.deepEqual(start.start.mediaFormat, { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 });
    assert.equal(start.start.streamSid, 'MZtest');
    assert.equal(start.start.callSid, 'call-1');
    await teardown();
  });

  it('sends the caller’s audio to the app unchanged, one message per packet, and ignores packets it should not use', async () => {
    await setup();
    const payload = (n: number) => Buffer.alloc(160, n);
    const send = (seq: number, n: number, pt = 0, from: dgram.Socket = phone.rtp) => from.send(buildRtp({ seq, ts: seq * 160, ssrc: 1, payload: payload(n), pt }), (rtp.address() as any).port, '127.0.0.1');
    send(10, 1);
    send(11, 2);
    send(11, 9); // a repeat
    send(9, 8); // late
    send(12, 3, 101); // a key press
    send(13, 4);
    await h2waitFor(() => appMessages.filter((m) => m.event === 'media').length >= 3);
    await sleep(100);
    const got = appMessages.filter((m) => m.event === 'media');
    assert.deepEqual(got.map((m) => Buffer.from(m.media.payload, 'base64')[0]), [1, 2, 4]);
    assert.ok(got.every((m) => m.media.track === 'inbound' && m.streamSid === 'MZtest'));
    assert.equal(bridge.stats.droppedIn, 3);
    await teardown();
  });

  it('follows a caller behind NAT only when the address is one it trusts', async () => {
    await setup(['127.0.0.1']);
    const stranger = dgram.createSocket('udp4');
    await new Promise<void>((r) => stranger.bind(0, '127.0.0.2', r));
    stranger.send(buildRtp({ seq: 1, ts: 0, ssrc: 2, payload: Buffer.alloc(160, 7) }), (rtp.address() as any).port, '127.0.0.1');
    await sleep(100);
    assert.equal(appMessages.filter((m) => m.event === 'media').length, 0, 'an address nobody vouched for is ignored');
    const other = dgram.createSocket('udp4'); // same machine, other port: a NAT rewriting the port
    const got: Buffer[] = [];
    other.on('message', (b) => got.push(b));
    await new Promise<void>((r) => other.bind(0, '127.0.0.1', r));
    other.send(buildRtp({ seq: 1, ts: 0, ssrc: 3, payload: Buffer.alloc(160, 5) }), (rtp.address() as any).port, '127.0.0.1');
    await h2waitFor(() => appMessages.some((m) => m.event === 'media'));
    appSends(mediaMsg(Buffer.alloc(160, 0x33)));
    await h2waitFor(() => got.some((b) => parseRtp(b)!.payload[0] === 0x33));
    assert.equal(phone.media.some((m) => m.pkt.payload[0] === 0x33), false, 'audio now goes to where the packets came from');
    stranger.close();
    other.close();
    await teardown();
  });

  it('plays what the app sends at real-time speed, and echoes a mark only after the audio before it was played', async () => {
    await setup();
    const t0 = performance.now();
    appSends(mediaMsg(Buffer.alloc(3200, 0x11))); // 400 ms in one burst
    appSends({ event: 'mark', mark: { name: 'goodbye' } });
    await h2waitFor(() => echoes.length > 0, 3000);
    const took = echoes[0]!.at - t0;
    assert.equal(echoes[0]!.name, 'goodbye');
    assert.ok(took >= 360 && took < 700, `400 ms of audio is played in about 400 ms, so the mark comes back then (${took.toFixed(0)} ms)`);
    assert.equal(appMessages.find((m) => m.event === 'mark').streamSid, 'MZtest');
    const frames = speechFrames(phone, t0);
    assert.ok(frames.length >= 19 && frames.length <= 21, `400 ms is 20 frames, got ${frames.length}`);
    await teardown();
  });

  it('throws away what has not played when the app says clear, and answers the marks that were waiting', async () => {
    await setup();
    const t0 = performance.now();
    appSends(mediaMsg(Buffer.alloc(24000, 0x22))); // 3 s
    appSends({ event: 'mark', mark: { name: 'm' } });
    await sleep(100);
    appSends({ event: 'clear' });
    await h2waitFor(() => echoes.length > 0, 1000);
    assert.ok(echoes[0]!.at - t0 < 400, 'the mark is answered at once, not after 3 s');
    await sleep(700);
    const frames = speechFrames(phone, t0).length;
    assert.ok(frames < 12, `only what had already been played is heard (${frames} frames of 150)`);
    await teardown();
  });

  it('tells the app when the call is over, and tells the gateway when the app hangs up', async () => {
    await setup();
    const stopped = new Promise<any>((r) => app.on('message', (d) => JSON.parse(d.toString()).event === 'stop' && r(true)));
    const closed = new Promise<number>((r) => app.on('close', (code) => r(code)));
    bridge.stop();
    assert.equal(await stopped, true);
    assert.equal(await closed, 1000);
    await new Promise<void>((r) => wss.close(() => r()));
    tornDown = true;

    await setup();
    app.close(1000, 'ended');
    await h2waitFor(() => closedWhy !== null);
    assert.match(String(closedWhy), /closed the audio connection/);
    await teardown();
  });

  it('ignores binary and malformed messages from the app', async () => {
    await setup();
    app.send(Buffer.from([1, 2, 3]));
    app.send('not json');
    appSends({ event: 'media', media: { payload: 42 } });
    appSends({ event: 'unknown' });
    await sleep(100);
    appSends(mediaMsg(Buffer.alloc(160, 0x44)));
    await h2waitFor(() => speechFrames(phone).length > 0);
    await teardown();
  });
});

const h2waitFor = async (fn: () => unknown, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
};

/** The program people actually run: the single file built by `npm run gateway`, started as its own process. */
describe('the gateway program', () => {
  let h: Harness;
  let lineUrl: string;
  const bundle = new URL('../../voice-gateway/dist/agenthive-gateway.mjs', import.meta.url).pathname;
  const root = new URL('../..', import.meta.url).pathname;
  const children: ChildProcess[] = [];

  const freeUdpPort = async () => {
    const s = dgram.createSocket('udp4');
    await new Promise<void>((r) => s.bind(0, '127.0.0.1', r));
    const port = s.address().port;
    await new Promise<void>((r) => s.close(() => r()));
    return port;
  };
  const run = (env: Record<string, string>) => {
    const child = spawn(process.execPath, [bundle], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    return { child, exited, out: () => out, err: () => err };
  };

  before(async () => {
    execFileSync('npm', ['run', 'gateway', '--silent'], { cwd: root, stdio: 'pipe' });
    h = await createHarness();
    const { client: c, w } = await h.workspace();
    const agentId = (await c.post(w('/agents'), { name: 'Maya', title: 'Front desk', roleKey: 'customer_support' })).body.agent.id;
    await c.put(w(`/agents/${agentId}/voice`), { enabled: true });
    const line = (await c.post(w('/apps/voiceline/token'), { fields: { lineName: 'Program test', callChannel: 'phone', style: 'sip' } })).body.connection.id;
    await c.put(w(`/voice/lines/${line}`), { agentId });
    lineUrl = `${h.baseUrl}${new URL((await c.get(w(`/voice/lines/${line}/setup`))).body.url).pathname}`;
  });
  after(async () => {
    for (const c of children) c.kill('SIGKILL');
    await h.close();
  });

  it('starts, answers a call end to end, keeps the secret out of its log, and stops cleanly on SIGTERM', async () => {
    let live!: FakeLiveSession;
    h.live.onSession = (s) => (live = s);
    const port = await freeUdpPort();
    const g = run({ LINE_URL: lineUrl, SIP_HOST: '127.0.0.1', SIP_PORT: String(port), SIP_ALLOW: '127.0.0.1', RTP_PORTS: '31000-31100', MAX_CALLS: '2' });
    await h.waitFor(() => g.out().includes('gateway is listening'), 'started', 5000);
    const phone = await new Phone().open();
    phone.invite(port);
    await h.waitFor(() => phone.final('INVITE'), 'answered', 5000);
    const ok = phone.final('INVITE')!;
    assert.equal(ok.status, 200);
    const rtpPort = rtpPortOf(ok);
    assert.ok(rtpPort >= 31000 && rtpPort <= 31100 && rtpPort % 2 === 0, `audio port ${rtpPort} is inside RTP_PORTS and even`);
    const toTag = paramOf(header(ok, 'to'), 'tag')!;
    phone.inDialog(port, 'ACK', toTag, { cseq: 1 });
    await h.waitFor(() => live, 'AI connected');
    const t0 = performance.now();
    live.speak('Hi', tonePcm16(24000, 300));
    await h.waitFor(() => speechFrames(phone, t0).length >= 12, 'speech reached the phone');
    // SIGTERM hangs up the live call politely
    g.child.kill('SIGTERM');
    assert.equal(await g.exited, 0);
    assert.ok(phone.requests('BYE').length >= 1, 'BYE was sent before it exited');
    await h.waitFor(() => live.closedByClient, 'AI side closed');
    const secret = new URL(lineUrl).pathname.split('/').pop()!;
    assert.ok(!g.out().includes(secret) && !g.err().includes(secret), 'the secret never reaches the log');
    assert.ok(!/ticket=/.test(g.out()), 'neither does a ticket');
    assert.match(g.out(), /call answered/);
    phone.close();
  });

  it('says what is wrong with a setting instead of failing later', async () => {
    const bad = async (env: Record<string, string>) => {
      const g = run({ SIP_HOST: '127.0.0.1', ...env });
      return { code: await g.exited, err: g.err() };
    };
    let r = await bad({});
    assert.equal(r.code, 1);
    assert.match(r.err, /LINE_URL is not set/);
    r = await bad({ LINE_URL: 'https://example.test/voice/in/onlyone' });
    assert.match(r.err, /does not look like an AgentHive line address/);
    r = await bad({ LINE_URL: lineUrl, SIP_ALLOW: 'example.com' });
    assert.match(r.err, /SIP_ALLOW: "example\.com"/);
    r = await bad({ LINE_URL: lineUrl, RTP_PORTS: '500-100' });
    assert.match(r.err, /RTP_PORTS/);
    r = await bad({ LINE_URL: lineUrl, MAX_CALLS: '0' });
    assert.match(r.err, /MAX_CALLS must be a whole number from 1 to 200/);
    const taken = dgram.createSocket('udp4');
    await new Promise<void>((res) => taken.bind(0, '127.0.0.1', res));
    r = await bad({ LINE_URL: lineUrl, SIP_PORT: String(taken.address().port) });
    taken.close();
    assert.equal(r.code, 1);
    assert.match(r.err, /another program is using that port/);
  });

  it('prints its settings with --help', () => {
    const out = execFileSync(process.execPath, [bundle, '--help']).toString();
    for (const name of ['LINE_URL', 'SIP_PORT', 'SIP_ALLOW', 'PUBLIC_IP', 'RTP_PORTS', 'MAX_CALLS', 'WS_BASE']) assert.match(out, new RegExp(name));
  });
});
