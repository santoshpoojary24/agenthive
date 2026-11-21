import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { Services } from '../container.ts';
import { mulawToPcm16, pcm16ToMulaw, Resampler } from './audio.ts';
import type { ActiveCall, CallEvent, CallSink } from './service.ts';

export interface VoiceSockets {
  close(): void;
}

const send = (ws: WebSocket, data: string | Buffer) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(data);
};

/**
 * Audio sockets for calls. Two kinds connect here:
 *  - /voice/stream/web   a browser (the “Talk” button): raw 16 kHz PCM up, 24 kHz PCM down, JSON events.
 *  - /voice/stream/phone a phone provider streaming a call (Twilio's format, which Telnyx's TeXML also follows): μ-law 8 kHz both ways.
 * Both need a short-lived pass minted when the call was prepared.
 */
export function attachVoice(server: http.Server, svc: Services): VoiceSockets {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const log = svc.log.child({ c: 'voice' });

  const reject = (socket: Duplex, status: number, text: string) => {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://local');
    } catch {
      return reject(socket, 400, 'Bad Request');
    }
    const kind = url.pathname === '/voice/stream/web' ? 'web' : url.pathname === '/voice/stream/phone' ? 'phone' : null;
    if (!kind) return reject(socket, 404, 'Not Found');
    const ticket = url.searchParams.get('ticket') ?? '';
    const callId = ticket ? svc.voice.callIdFromTicket(ticket) : null;
    if (kind === 'web') {
      if (!callId) return reject(socket, 401, 'Unauthorized');
      const origin = req.headers.origin;
      if (origin) {
        try {
          const own = String((svc.config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '');
          const allowed = svc.config.appUrl ? new URL(svc.config.appUrl).host : own;
          const host = new URL(origin).host;
          if (host !== own && host !== allowed) return reject(socket, 403, 'Forbidden');
        } catch {
          return reject(socket, 403, 'Forbidden');
        }
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (kind === 'web') void handleWeb(ws, svc, callId!, log);
      else handlePhone(ws, svc, callId, log);
    });
  });

  return {
    close() {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}

/* ----------------------------------- browser ----------------------------------- */

async function handleWeb(ws: WebSocket, svc: Services, callId: string, log: Services['log']) {
  let call: ActiveCall | undefined;
  let closed = false;
  const queued: Buffer[] = [];
  const sink: CallSink = {
    audio: (pcm) => send(ws, pcm),
    clear: () => send(ws, JSON.stringify({ type: 'clear' })),
    event: (e: CallEvent) => send(ws, JSON.stringify(e)),
    hangup: () => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'ended');
    },
  };
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
      if (call) call.pushAudio(buf);
      else if (queued.length < 50) queued.push(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString());
      if (msg?.type === 'end') call?.end('ended by the person on the call');
    } catch {
      /* ignore malformed control messages */
    }
  });
  ws.on('close', () => {
    closed = true;
    call?.end('the browser closed the call');
  });
  ws.on('error', () => undefined);
  try {
    call = await svc.voice.connect(callId, sink);
    if (closed) return call.end('the browser closed the call');
    send(ws, JSON.stringify({ type: 'ready' }));
    for (const b of queued.splice(0)) call.pushAudio(b);
  } catch (e) {
    log.warn('web call could not start', { error: e instanceof Error ? e.message : String(e) });
    send(ws, JSON.stringify({ type: 'error', message: e instanceof Error ? e.message : 'The call could not start.' }));
    ws.close(1011, 'failed');
  }
}

/* ------------------------------------ phone ------------------------------------ */

function handlePhone(ws: WebSocket, svc: Services, urlCallId: string | null, log: Services['log']) {
  let call: ActiveCall | undefined;
  let streamSid: string | undefined;
  let started = false;
  let closed = false;
  const up = new Resampler(8000, 16000);
  const down = new Resampler(24000, 8000);
  const early: Buffer[] = [];
  /** When audio we already sent will have finished playing at the other end. */
  let playUntil = 0;
  let markWaiter: (() => void) | null = null;

  const out = (obj: Record<string, unknown>) => send(ws, JSON.stringify(streamSid ? { ...obj, streamSid } : obj));

  const sink: CallSink = {
    audio: (pcm24k) => {
      const mulaw = pcm16ToMulaw(down.process(pcm24k));
      for (let i = 0; i < mulaw.length; i += 3200) {
        const chunk = mulaw.subarray(i, i + 3200);
        out({ event: 'media', media: { payload: chunk.toString('base64') } });
      }
      playUntil = Math.max(playUntil, Date.now()) + mulaw.length / 8; // 8 bytes per millisecond
    },
    clear: () => {
      out({ event: 'clear' });
      playUntil = 0;
    },
    event: () => undefined,
    hangup: () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Let the goodbye finish playing before the line is closed. Twilio echoes the mark when playback is done.
      const remaining = Math.min(Math.max(playUntil - Date.now(), 0) + 400, 8000);
      if (remaining <= 400) return void ws.close(1000, 'ended');
      out({ event: 'mark', mark: { name: 'goodbye' } });
      const done = () => {
        markWaiter = null;
        if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'ended');
      };
      markWaiter = done;
      setTimeout(done, remaining).unref();
    },
  };

  const giveUp = setTimeout(() => {
    if (!started) ws.close(1008, 'no start event');
  }, 10_000);
  giveUp.unref();

  const begin = async (callId: string, start: any) => {
    started = true;
    clearTimeout(giveUp);
    const enc = String(start?.mediaFormat?.encoding ?? start?.media_format?.encoding ?? 'audio/x-mulaw');
    if (!/mulaw|pcmu/i.test(enc)) {
      log.warn('phone stream uses an audio format we do not support', { encoding: enc });
      svc.voice.markFailed(callId, `Unsupported audio format from the phone provider (${enc}). Use PCMU / μ-law.`);
      return void ws.close(1003, 'unsupported audio');
    }
    const ext = start?.callSid ?? start?.call_control_id ?? start?.call_session_id;
    if (ext) svc.voice.setExternalId(callId, String(ext));
    try {
      call = await svc.voice.connect(callId, sink);
      if (closed) return call.end('the caller hung up');
      for (const b of early.splice(0)) call.pushAudio(up.process(mulawToPcm16(b)));
    } catch (e) {
      log.warn('phone call could not start', { error: e instanceof Error ? e.message : String(e) });
      ws.close(1011, 'failed');
    }
  };

  ws.on('message', (data) => {
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg?.event) {
      case 'start': {
        if (started) return;
        streamSid = msg.start?.streamSid ?? undefined; // Twilio names the stream here; Telnyx puts stream_id at the top and needs no id back
        const callId = urlCallId ?? svc.voice.callIdFromTicket(String(msg.start?.customParameters?.ticket ?? ''));
        if (!callId) return void ws.close(1008, 'unauthorized');
        void begin(callId, msg.start);
        break;
      }
      case 'media': {
        if (msg.media?.track && msg.media.track !== 'inbound') return;
        const payload = msg.media?.payload;
        if (typeof payload !== 'string') return;
        const raw = Buffer.from(payload, 'base64');
        if (call) call.pushAudio(up.process(mulawToPcm16(raw)));
        else if (started && early.length < 100) early.push(raw);
        break;
      }
      case 'mark':
        markWaiter?.();
        break;
      case 'stop':
        call?.end('the caller hung up');
        break;
    }
  });
  ws.on('close', () => {
    closed = true;
    clearTimeout(giveUp);
    call?.end('the caller hung up');
  });
  ws.on('error', () => undefined);
}
