import type dgram from 'node:dgram';
import { WebSocket } from 'ws';
import { buildRtp, FRAME_MS, isStale, Pacer, parseRtp, PCMU } from './rtp.ts';

export type Log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export interface BridgeOptions {
  rtp: dgram.Socket;
  remote: { address: string; port: number };
  /** Addresses RTP may arrive from when it does not come from the address the caller wrote in its offer (callers behind NAT). */
  trusted: string[];
  ws: WebSocket;
  streamSid: string;
  callSid: string;
  log: Log;
  /** The app closed the audio socket (the AI hung up, the time limit passed, or the app stopped). */
  onAppClosed: (why: string) => void;
}

/**
 * One call's audio, in both directions. The phone side is RTP with G.711 μ-law; the app side is the same JSON "media stream"
 * messages that Twilio and Telnyx use, with the same μ-law bytes, so nothing is converted here.
 *   RTP in  → {"event":"media"}   to the app (one message per 20 ms packet)
 *   {"event":"media"} from the app → a queue that is played out one 20 ms RTP packet at a time
 *   {"event":"clear"}  from the app → the queue is emptied (the caller interrupted the AI)
 *   {"event":"mark"}   from the app → echoed back once everything sent before it has been played
 */
export class Bridge {
  private readonly pacer: Pacer;
  private remote: { address: string; port: number };
  private seq = Math.floor(Math.random() * 0xffff);
  private ts = Math.floor(Math.random() * 0xffffffff);
  private readonly ssrc = Math.floor(Math.random() * 0xffffffff);
  private lastIn = -1;
  private wasSpeech = false;
  private timer: NodeJS.Timeout | null = null;
  private nextAt = 0;
  private stopped = false;
  private chunk = 0;
  readonly stats = { packetsIn: 0, packetsOut: 0, droppedIn: 0 };

  constructor(private readonly o: BridgeOptions) {
    this.remote = o.remote;
    this.pacer = new Pacer((name) => this.sendApp({ event: 'mark', mark: { name } }));
  }

  start(): void {
    const { ws, rtp } = this.o;
    this.sendApp({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    this.sendApp({
      event: 'start',
      start: { streamSid: this.o.streamSid, callSid: this.o.callSid, tracks: ['inbound'], mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: {} },
    });
    ws.on('message', (data, isBinary) => this.fromApp(data as Buffer, isBinary));
    ws.on('close', () => this.appGone('the app closed the audio connection'));
    ws.on('error', (e) => this.appGone(`the audio connection failed (${e.message})`));
    rtp.on('message', (buf, rinfo) => this.fromPhone(buf, rinfo));
    rtp.on('error', (e) => this.o.log('warn', 'rtp socket error', { error: e.message }));
    this.nextAt = performance.now() + FRAME_MS;
    this.timer = setTimeout(this.tick, FRAME_MS);
  }

  /** The caller moved its audio (a re-INVITE). */
  setRemote(remote: { address: string; port: number }): void {
    this.remote = remote;
  }

  /** The call is over. Tells the app, closes the audio socket and the RTP port. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { ws, rtp } = this.o;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event: 'stop', streamSid: this.o.streamSid }));
      ws.close(1000, 'call ended');
    } else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    ws.removeAllListeners('message');
    ws.on('error', () => undefined);
    rtp.removeAllListeners('message');
    try {
      rtp.close();
    } catch {
      /* already closed */
    }
  }

  private appGone(why: string) {
    if (this.stopped) return;
    this.o.onAppClosed(why);
  }

  private sendApp(obj: Record<string, unknown>) {
    const ws = this.o.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(obj.event === 'start' || obj.event === 'connected' ? obj : { ...obj, streamSid: this.o.streamSid }));
  }

  private fromApp(data: Buffer, isBinary: boolean) {
    if (isBinary) return;
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg?.event) {
      case 'media': {
        const p = msg.media?.payload;
        if (typeof p !== 'string' || p.length > 90_000) return;
        this.pacer.push(Buffer.from(p, 'base64'));
        break;
      }
      case 'clear':
        this.pacer.clear();
        break;
      case 'mark':
        this.pacer.mark(String(msg.mark?.name ?? ''));
        break;
    }
  }

  private fromPhone(buf: Buffer, rinfo: dgram.RemoteInfo) {
    if (this.stopped) return;
    const same = rinfo.address === this.remote.address && rinfo.port === this.remote.port;
    if (!same) {
      // A caller behind NAT sends from a different address than it wrote in the offer. Follow it, but only for addresses we trust.
      if (!this.o.trusted.includes(rinfo.address)) return void this.stats.droppedIn++;
      this.remote = { address: rinfo.address, port: rinfo.port };
    }
    const p = parseRtp(buf);
    if (!p || p.pt !== PCMU) return void this.stats.droppedIn++; // not audio we use (for example key presses, which this gateway ignores)
    if (this.lastIn >= 0 && isStale(p.seq, this.lastIn)) return void this.stats.droppedIn++;
    this.lastIn = p.seq;
    this.stats.packetsIn++;
    if (this.o.ws.readyState !== WebSocket.OPEN || this.o.ws.bufferedAmount > 1_000_000) return;
    this.o.ws.send(JSON.stringify({ event: 'media', streamSid: this.o.streamSid, media: { track: 'inbound', chunk: String(++this.chunk), timestamp: String(Math.round(this.stats.packetsIn * FRAME_MS)), payload: p.payload.toString('base64') } }));
  }

  /** Once every 20 ms: the next frame of speech, or of silence. Catches up if the event loop was late, but never bursts. */
  private tick = () => {
    if (this.stopped) return;
    const now = performance.now();
    let sent = 0;
    while (this.nextAt <= now && sent < 5) {
      this.sendFrame();
      this.nextAt += FRAME_MS;
      sent++;
    }
    if (this.nextAt <= now) this.nextAt = now + FRAME_MS;
    this.timer = setTimeout(this.tick, Math.max(1, this.nextAt - performance.now()));
  };

  private sendFrame() {
    const { frame, speech } = this.pacer.next();
    const pkt = buildRtp({ seq: this.seq, ts: this.ts, ssrc: this.ssrc, payload: frame, marker: speech && !this.wasSpeech });
    this.wasSpeech = speech;
    this.seq = (this.seq + 1) & 0xffff;
    this.ts = (this.ts + frame.length) >>> 0;
    this.stats.packetsOut++;
    this.o.rtp.send(pkt, this.remote.port, this.remote.address, () => undefined);
  }
}
