import dgram from 'node:dgram';
import { WebSocket } from 'ws';
import { Bridge, type Log } from './bridge.ts';
import { Allow, maskLineUrl, RateWindow } from './net.ts';
import { buildAnswer, cseqOf, header, headerList, newBranch, newTag, paramOf, parseSdp, parseSip, reply, serialize, uriOf, userOf, type ReplyOptions, type Sdp, type SipMessage } from './sip.ts';

export interface GatewayOptions {
  /** The address AgentHive shows in the AI employee's Voice tab for this line. It contains a secret. */
  lineUrl: string;
  sipHost?: string;
  /** 0 picks a free port (used by tests). */
  sipPort: number;
  /** IPv4 addresses and ranges that may call. Everyone else is ignored. */
  allow: string[];
  /** The address callers should send audio to. Needed behind NAT; otherwise worked out from the route to the caller. */
  publicIp?: string;
  rtpPorts: [number, number];
  maxCalls: number;
  /** Replaces the scheme and host of the audio address AgentHive returns (when the gateway reaches the app by another address). */
  wsBase?: string;
  /** Calls accepted from one address per minute. */
  invitesPerMinute?: number;
  log: Log;
  fetchImpl?: typeof fetch;
}

type Decision = { action: 'stream'; url: string; callId?: string } | { action: 'reject'; code: number; reason: string };

interface Dialog {
  key: string;
  callId: string;
  remoteTag: string;
  localTag: string;
  invite: SipMessage;
  src: { address: string; port: number };
  state: 'inviting' | 'answered' | 'confirmed' | 'ending' | 'closed';
  remoteCseq: number;
  localCseq: number;
  remoteTarget: string;
  routeSet: string[];
  offer?: Sdp;
  rtpPort?: number;
  localIp?: string;
  sessionId: string;
  bridge?: Bridge;
  /** What to resend if the caller repeats its request (UDP loses packets). */
  last?: Buffer;
  lastReinvite?: { cseq: number; response: Buffer };
  abort: AbortController;
  cancelled: boolean;
  timers: Set<NodeJS.Timeout>;
  byeSent?: boolean;
}

const T1 = 500;
const LINGER_MS = 32_000;
const ALLOW_METHODS = 'INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE';

/** A SIP endpoint that answers calls with an AI employee. See docs/VOICE_SELF_HOSTED.md. */
export class Gateway {
  private sip?: dgram.Socket;
  private dialogs = new Map<string, Dialog>();
  private readonly allow: Allow;
  private readonly rate: RateWindow;
  private readonly fetchImpl: typeof fetch;
  private ignoredLogged = new Map<string, number>();
  private usedPorts = new Set<number>();
  private stopping = false;
  sipPort = 0;

  constructor(private readonly o: GatewayOptions) {
    this.allow = new Allow(o.allow);
    this.rate = new RateWindow(o.invitesPerMinute ?? 20, 60_000);
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  get activeCalls(): number {
    return [...this.dialogs.values()].filter((d) => d.state === 'answered' || d.state === 'confirmed' || d.state === 'inviting').length;
  }

  async start(): Promise<void> {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    this.sip = sock;
    sock.on('message', (buf, rinfo) => this.onPacket(buf, rinfo));
    sock.on('error', (e) => this.o.log('error', 'sip socket error', { error: e.message }));
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(this.o.sipPort, this.o.sipHost ?? '0.0.0.0', () => {
        sock.off('error', reject);
        resolve();
      });
    });
    this.sipPort = sock.address().port;
    this.o.log('info', 'gateway is listening', { sip: `${this.o.sipHost ?? '0.0.0.0'}:${this.sipPort}`, line: maskLineUrl(this.o.lineUrl), allow: this.o.allow, maxCalls: this.o.maxCalls });
  }

  /** Hangs up every call politely, then closes. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const d of [...this.dialogs.values()]) if (d.state === 'answered' || d.state === 'confirmed') this.hangUp(d, 'the gateway is stopping');
    await new Promise((r) => setTimeout(r, 150));
    for (const d of [...this.dialogs.values()]) this.close(d);
    await new Promise<void>((r) => {
      try {
        if (this.sip) this.sip.close(() => r());
        else r();
      } catch {
        r(); // already closed
      }
    });
  }

  /* ------------------------------- receiving packets ------------------------------- */

  private onPacket(buf: Buffer, rinfo: dgram.RemoteInfo) {
    if (this.stopping) return;
    if (!this.allow.has(rinfo.address)) {
      const t = Date.now();
      if (t - (this.ignoredLogged.get(rinfo.address) ?? 0) > 60_000) {
        this.ignoredLogged.set(rinfo.address, t);
        if (this.ignoredLogged.size > 1000) this.ignoredLogged.clear();
        this.o.log('info', 'ignored a packet from an address that is not allowed', { from: rinfo.address, hint: 'add it to SIP_ALLOW if this is your phone system' });
      }
      return;
    }
    const m = parseSip(buf);
    if (!m) return; // keep-alives and anything that is not SIP
    const src = { address: rinfo.address, port: rinfo.port };
    try {
      if (!m.isRequest) return this.onResponse(m);
      switch (m.method) {
        case 'INVITE':
          return this.onInvite(m, src);
        case 'ACK':
          return this.onAck(m);
        case 'BYE':
          return this.onBye(m, src);
        case 'CANCEL':
          return this.onCancel(m, src);
        case 'OPTIONS':
          return this.send(reply(m, 200, 'OK', { from: src, extra: [['accept', 'application/sdp']] }), src);
        case 'INFO':
        case 'UPDATE':
          return this.onInDialogOk(m, src);
        default:
          return this.send(reply(m, 405, 'Method Not Allowed', { from: src, extra: [['allow', ALLOW_METHODS]] }), src);
      }
    } catch (e) {
      this.o.log('error', 'could not handle a SIP message', { method: m.method, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private send(m: SipMessage | Buffer, to: { address: string; port: number }) {
    const buf = Buffer.isBuffer(m) ? m : serialize(m);
    this.sip?.send(buf, to.port, to.address, () => undefined);
    return buf;
  }

  private keyOf(m: SipMessage): string {
    return `${header(m, 'call-id')}|${paramOf(header(m, 'from'), 'tag') ?? ''}`;
  }

  private contactFor(d: { localIp?: string }) {
    return `sip:agenthive@${d.localIp ?? this.o.publicIp ?? '127.0.0.1'}:${this.sipPort}`;
  }

  /** Replies, remembers the reply for retransmissions, and returns it. */
  private final(d: Dialog, req: SipMessage, status: number, reason: string, extra?: Partial<Omit<ReplyOptions, 'from'>>): Buffer {
    const msg = reply(req, status, reason, { from: d.src, toTag: d.localTag, contact: this.contactFor(d), ...extra });
    const buf = this.send(msg, d.src);
    d.last = buf;
    return buf;
  }

  /* ---------------------------------- new calls ---------------------------------- */

  private onInvite(m: SipMessage, src: { address: string; port: number }) {
    const toTag = paramOf(header(m, 'to'), 'tag');
    if (toTag) return this.onReinvite(m, src, toTag);
    const key = this.keyOf(m);
    const seen = this.dialogs.get(key);
    if (seen) {
      // The caller repeated its INVITE because it did not hear us. Say the same thing again.
      this.send(seen.last ?? reply(m, 100, 'Trying', { from: src }), src);
      return;
    }
    const d: Dialog = {
      key,
      callId: header(m, 'call-id')!,
      remoteTag: paramOf(header(m, 'from'), 'tag') ?? '',
      localTag: newTag(),
      invite: m,
      src,
      state: 'inviting',
      remoteCseq: cseqOf(m).n,
      localCseq: 0,
      remoteTarget: uriOf(header(m, 'contact')) || uriOf(header(m, 'from')),
      routeSet: headerList(m, 'record-route'),
      sessionId: String(Date.now()),
      abort: new AbortController(),
      cancelled: false,
      timers: new Set(),
    };
    this.dialogs.set(key, d);
    if (!this.rate.take(src.address)) {
      this.o.log('warn', 'too many calls from one address', { from: src.address });
      return void this.reject(d, 503, 'Service Unavailable', [['retry-after', '30']]);
    }
    if (this.activeCalls > this.o.maxCalls) return void this.reject(d, 486, 'Busy Here');
    const offer = m.body ? parseSdp(m.body) : 'the call has no audio offer';
    if (typeof offer === 'string') {
      this.o.log('info', 'refused a call it cannot carry', { reason: offer });
      return void this.reject(d, 488, 'Not Acceptable Here', [['warning', `399 agenthive "${offer.slice(0, 80)}"`]]);
    }
    d.offer = offer;
    this.send(reply(m, 100, 'Trying', { from: src }), src);
    void this.admit(d);
  }

  /** Asks AgentHive whether to answer, then connects the audio and answers. */
  private async admit(d: Dialog) {
    const m = d.invite;
    try {
      const decision = await this.ask(d);
      if (d.cancelled) return;
      if (decision.action === 'reject') {
        const busy = decision.code === 486;
        return void this.reject(d, busy ? 486 : 480, busy ? 'Busy Here' : 'Temporarily Unavailable');
      }
      d.localIp = this.o.publicIp ?? (await this.routeTo(d.src.address));
      const rtp = await this.openRtp();
      if (d.cancelled) {
        rtp.socket.close();
        this.release(rtp.port);
        return;
      }
      d.rtpPort = rtp.port;
      let ws: WebSocket;
      try {
        ws = await this.openApp(decision.url);
      } catch (e) {
        rtp.socket.close();
        this.release(rtp.port);
        throw e;
      }
      if (d.cancelled) {
        ws.terminate();
        rtp.socket.close();
        this.release(rtp.port);
        return;
      }
      const bridge = new Bridge({
        rtp: rtp.socket,
        remote: { address: d.offer!.address, port: d.offer!.port },
        trusted: [d.src.address, d.offer!.address],
        ws,
        streamSid: `MZ${d.sessionId}`,
        callSid: d.callId,
        log: this.o.log,
        onAppClosed: (why) => {
          this.o.log('info', 'call ended by AgentHive', { why });
          this.hangUp(d, why);
        },
      });
      d.bridge = bridge;
      bridge.start();
      const sdp = buildAnswer(d.offer!, d.localIp, rtp.port, d.sessionId);
      d.state = 'answered';
      this.final(d, m, 200, 'OK', { body: sdp, recordRoute: d.routeSet });
      this.o.log('info', 'call answered', { from: userOf(header(m, 'from')) || d.src.address });
      this.retransmitUntil(d, () => d.state !== 'answered', () => this.hangUp(d, 'the caller never confirmed the call'));
    } catch (e) {
      if (d.cancelled) return;
      this.o.log('warn', 'a call could not be answered', { error: e instanceof Error ? e.message : String(e) });
      this.reject(d, 503, 'Service Unavailable', [['retry-after', '10']]);
    }
  }

  private async ask(d: Dialog): Promise<Decision> {
    const m = d.invite;
    const res = await this.fetchImpl(this.o.lineUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ from: userOf(header(m, 'from')) || d.src.address, to: userOf(header(m, 'to')) || null, callId: d.callId }),
      signal: anySignal(d.abort.signal, AbortSignal.timeout(8000)),
      redirect: 'error',
    });
    if (res.status === 403 || res.status === 404) throw new Error('AgentHive refused the line address (check LINE_URL: it must be copied exactly from the AI employee’s Voice tab)');
    if (!res.ok) throw new Error(`AgentHive answered ${res.status}`);
    const j: any = await res.json();
    if (j?.action === 'stream' && typeof j.url === 'string') return { action: 'stream', url: this.rewrite(j.url), callId: j.callId };
    if (j?.action === 'reject') return { action: 'reject', code: Number(j.code) || 480, reason: String(j.reason ?? '') };
    throw new Error('AgentHive sent an answer this gateway does not understand (is the line’s format set to “sip”?)');
  }

  private rewrite(url: string): string {
    if (!this.o.wsBase) return url;
    const u = new URL(url);
    return `${this.o.wsBase.replace(/\/+$/, '')}${u.pathname}${u.search}`;
  }

  private openApp(url: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      if (!/^wss?:\/\//i.test(url)) return reject(new Error('AgentHive sent an audio address that is not ws:// or wss://'));
      const ws = new WebSocket(url, { handshakeTimeout: 6000, maxPayload: 1024 * 1024 });
      ws.once('open', () => {
        ws.off('error', reject);
        ws.on('error', () => undefined); // the bridge listens too; this only keeps a late error from crashing the process
        resolve(ws);
      });
      ws.once('error', reject);
    });
  }

  private reject(d: Dialog, status: number, reason: string, extra: [string, string][] = []) {
    d.state = 'closed';
    this.final(d, d.invite, status, reason, { extra });
    // A refusal must be acknowledged; repeat it until it is, then forget the call a while later.
    this.retransmitUntil(d, () => false, () => undefined, 4);
    this.later(d, LINGER_MS, () => this.close(d));
  }

  /* ---------------------------------- in a call ---------------------------------- */

  private onAck(m: SipMessage) {
    const d = this.find(m);
    if (!d) return;
    if (d.state === 'answered') d.state = 'confirmed';
    this.clearTimers(d);
    if (d.state === 'closed') this.later(d, LINGER_MS, () => this.close(d));
  }

  private onBye(m: SipMessage, src: { address: string; port: number }) {
    const d = this.find(m);
    if (!d) return void this.send(reply(m, 481, 'Call/Transaction Does Not Exist', { from: src }), src);
    this.send(reply(m, 200, 'OK', { from: src, toTag: d.localTag }), src);
    if (d.state === 'inviting') {
      d.cancelled = true;
      d.abort.abort();
    }
    this.o.log('info', 'call ended by the caller');
    this.end(d);
  }

  private onCancel(m: SipMessage, src: { address: string; port: number }) {
    const d = this.dialogs.get(`${header(m, 'call-id')}|${paramOf(header(m, 'from'), 'tag') ?? ''}`);
    if (!d) return void this.send(reply(m, 481, 'Call/Transaction Does Not Exist', { from: src }), src);
    this.send(reply(m, 200, 'OK', { from: src, toTag: d.localTag }), src);
    if (d.state !== 'inviting') return; // too late: the call was answered, and BYE will end it
    d.cancelled = true;
    d.abort.abort();
    this.o.log('info', 'call cancelled by the caller before it was answered');
    this.reject(d, 487, 'Request Terminated');
  }

  /** A re-INVITE (the caller's phone system refreshing or moving the call) or an UPDATE/INFO. */
  private onReinvite(m: SipMessage, src: { address: string; port: number }, toTag: string) {
    const d = this.find(m, toTag);
    if (!d || (d.state !== 'answered' && d.state !== 'confirmed')) return void this.send(reply(m, 481, 'Call/Transaction Does Not Exist', { from: src }), src);
    const cs = cseqOf(m).n;
    if (d.lastReinvite && d.lastReinvite.cseq === cs) return void this.send(d.lastReinvite.response, src);
    if (cs < d.remoteCseq) return void this.send(reply(m, 500, 'Server Internal Error', { from: src, toTag }), src);
    d.remoteCseq = cs;
    const offer = m.body ? parseSdp(m.body) : d.offer!;
    if (typeof offer === 'string') return void this.send(reply(m, 488, 'Not Acceptable Here', { from: src, toTag }), src);
    d.offer = offer;
    d.bridge?.setRemote({ address: offer.address, port: offer.port });
    if (uriOf(header(m, 'contact'))) d.remoteTarget = uriOf(header(m, 'contact'));
    const body = buildAnswer({ ...offer, direction: 'sendrecv' }, d.localIp!, d.rtpPort!, d.sessionId);
    const buf = this.send(reply(m, 200, 'OK', { from: src, toTag, contact: this.contactFor(d), body, recordRoute: d.routeSet }), src);
    d.lastReinvite = { cseq: cs, response: buf };
  }

  private onInDialogOk(m: SipMessage, src: { address: string; port: number }) {
    const d = this.find(m, paramOf(header(m, 'to'), 'tag'));
    if (!d) return void this.send(reply(m, 481, 'Call/Transaction Does Not Exist', { from: src }), src);
    this.send(reply(m, 200, 'OK', { from: src, toTag: d.localTag }), src);
  }

  /** The caller answering our BYE. */
  private onResponse(m: SipMessage) {
    const cs = cseqOf(m);
    if (cs.method !== 'BYE') return;
    const d = [...this.dialogs.values()].find((x) => x.callId === header(m, 'call-id') && x.byeSent);
    if (!d || m.status < 200) return;
    this.close(d);
  }

  private find(m: SipMessage, toTag?: string): Dialog | undefined {
    const d = this.dialogs.get(this.keyOf(m));
    if (!d) return undefined;
    if (toTag !== undefined && toTag !== d.localTag) return undefined;
    return d;
  }

  /** The app ended the call (or the gateway is stopping): send BYE to the caller. */
  private hangUp(d: Dialog, why: string) {
    if (d.state === 'closed' || d.state === 'ending' || d.byeSent) return;
    const wasConfirmed = d.state === 'confirmed' || d.state === 'answered';
    d.state = 'ending';
    this.clearTimers(d);
    d.bridge?.stop();
    this.releasePort(d);
    if (!wasConfirmed) return void this.close(d);
    d.byeSent = true;
    const bye = this.buildBye(d);
    const buf = serialize(bye);
    this.send(buf, d.src);
    this.o.log('debug', 'sent BYE', { why });
    let tries = 0;
    const again = () => {
      if (!this.dialogs.has(d.key) || tries >= 4) return void this.close(d);
      tries++;
      this.send(buf, d.src);
      this.later(d, T1 * 2 ** tries, again);
    };
    this.later(d, T1, again);
  }

  /** The caller ended the call: stop the audio and forget the call a little later (it may repeat its BYE). */
  private end(d: Dialog) {
    if (d.state === 'closed') return;
    d.state = 'closed';
    this.clearTimers(d);
    d.bridge?.stop();
    this.releasePort(d);
    this.later(d, LINGER_MS, () => this.close(d));
  }

  private buildBye(d: Dialog): SipMessage {
    const inv = d.invite;
    const headers: [string, string][] = [
      ['via', `SIP/2.0/UDP ${d.localIp ?? '127.0.0.1'}:${this.sipPort};branch=${newBranch()};rport`],
      ['max-forwards', '70'],
      ...d.routeSet.map((r): [string, string] => ['route', r]),
      ['from', `${header(inv, 'to')!.replace(/;\s*tag=[^;,\s]*/i, '')};tag=${d.localTag}`],
      ['to', header(inv, 'from')!],
      ['call-id', d.callId],
      ['cseq', `${++d.localCseq} BYE`],
      ['contact', `<${this.contactFor(d)}>`],
      ['user-agent', 'AgentHive-Gateway'],
    ];
    return { isRequest: true, method: 'BYE', uri: d.remoteTarget, status: 0, reason: '', headers, body: '' };
  }

  /* ----------------------------------- plumbing ----------------------------------- */

  /** Sends the last reply again at 0.5 s, 1 s, 2 s, 4 s, 4 s … until `done()` or about 32 s have passed. */
  private retransmitUntil(d: Dialog, done: () => boolean, giveUp: () => void, max = 20) {
    let n = 0;
    let wait = T1;
    let waited = 0;
    const step = () => {
      if (!this.dialogs.has(d.key) || done() || d.state === 'confirmed') return;
      if (n >= max || waited >= LINGER_MS) return giveUp();
      n++;
      if (d.last) this.send(d.last, d.src);
      waited += wait;
      wait = Math.min(wait * 2, 4000);
      this.later(d, wait, step);
    };
    this.later(d, T1, step);
  }

  private later(d: Dialog, ms: number, fn: () => void) {
    const t = setTimeout(() => {
      d.timers.delete(t);
      fn();
    }, ms);
    t.unref();
    d.timers.add(t);
  }

  private clearTimers(d: Dialog) {
    for (const t of d.timers) clearTimeout(t);
    d.timers.clear();
  }

  private releasePort(d: Dialog) {
    if (d.rtpPort !== undefined) this.release(d.rtpPort);
    d.rtpPort = undefined;
  }

  private release(port: number) {
    this.usedPorts.delete(port);
  }

  private close(d: Dialog) {
    d.state = 'closed';
    this.clearTimers(d);
    d.bridge?.stop();
    this.releasePort(d);
    this.dialogs.delete(d.key);
  }

  /** The address of this machine that the caller can reach: the one the operating system would use to send to it. */
  private routeTo(peer: string): Promise<string> {
    return new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      const fail = () => {
        s.close();
        resolve('127.0.0.1');
      };
      s.once('error', fail);
      s.connect(9, peer, () => {
        const a = s.address().address;
        s.close();
        resolve(a);
      });
    });
  }

  private async openRtp(): Promise<{ socket: dgram.Socket; port: number }> {
    const [lo, hi] = this.o.rtpPorts;
    const tries = lo === 0 ? 1 : 60;
    for (let i = 0; i < tries; i++) {
      const port = lo === 0 ? 0 : lo + 2 * Math.floor(Math.random() * Math.max(1, Math.floor((hi - lo) / 2)));
      if (port !== 0 && this.usedPorts.has(port)) continue;
      const socket = dgram.createSocket('udp4');
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.bind(port, '0.0.0.0', () => {
            socket.off('error', reject);
            resolve();
          });
        });
        const bound = socket.address().port;
        this.usedPorts.add(bound);
        return { socket, port: bound };
      } catch {
        socket.close();
      }
    }
    throw new Error('no free audio port (widen RTP_PORTS)');
  }
}

/** Aborts when either signal does. */
function anySignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  return AbortSignal.any([a, b]);
}
