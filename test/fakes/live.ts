import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

export interface LiveScriptStep {
  /** What the fake model does after it has received this many bytes of caller audio, or on the greeting text. */
  on: 'greeting' | 'audio' | 'toolResponse';
  fn(session: FakeLiveSession): void;
}

/** One connection from AgentHive, as the fake Gemini Live server sees it. */
export class FakeLiveSession {
  setup: any = null;
  audioBytes = 0;
  texts: string[] = [];
  toolResponses: any[] = [];
  closedByClient = false;
  constructor(readonly ws: WebSocket, readonly url: string, readonly headers: http.IncomingHttpHeaders) {}
  send(obj: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }
  /** The model speaks: audio plus the words Google would transcribe. */
  speak(text: string, pcm24k: Buffer) {
    this.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }] } } });
    this.send({ serverContent: { outputTranscription: { text } } });
  }
  hear(text: string) {
    this.send({ serverContent: { inputTranscription: { text } } });
  }
  turnComplete() {
    this.send({ serverContent: { turnComplete: true } });
  }
  interrupt() {
    this.send({ serverContent: { interrupted: true } });
  }
  callTool(name: string, args: Record<string, unknown>, id = `fc_${Math.random().toString(36).slice(2, 8)}`) {
    this.send({ toolCall: { functionCalls: [{ id, name, args }] } });
    return id;
  }
  usage(tokensIn: number, tokensOut: number) {
    this.send({ usageMetadata: { promptTokenCount: tokensIn, responseTokenCount: tokensOut, totalTokenCount: tokensIn + tokensOut } });
  }
  close() {
    this.ws.close(1000);
  }
}

/**
 * A stand-in for Google's Gemini Live WebSocket. It checks the key the way Google does (only keys in `keys`),
 * records everything it is sent, and lets a test script what the "model" says.
 */
export class FakeLiveServer {
  private server!: http.Server;
  private wss = new WebSocketServer({ noServer: true });
  port = 0;
  keys = new Set<string>(['test-key-not-used']);
  /** When set, the key is only accepted in the x-goog-api-key header (the ?key= form is refused). */
  headerKeyOnly = false;
  sessions: FakeLiveSession[] = [];
  attempts: { url: string; headers: http.IncomingHttpHeaders; accepted: boolean }[] = [];
  /** Called once per session after setup is acknowledged. Replace in a test to script the conversation. */
  onSession: (s: FakeLiveSession) => void = () => undefined;
  /** Behaviour for the first text message (the greeting request). */
  onText: (s: FakeLiveSession, text: string) => void = (s, text) => {
    s.speak('Hello, how can I help?', Buffer.alloc(4800));
    s.turnComplete();
    void text;
  };
  onAudio: (s: FakeLiveSession, total: number) => void = () => undefined;
  onToolResponse: (s: FakeLiveSession, r: any) => void = () => undefined;

  async start(): Promise<this> {
    this.server = http.createServer((_req, res) => res.writeHead(404).end());
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const queryKey = url.searchParams.get('key');
      const headerKey = String(req.headers['x-goog-api-key'] ?? '');
      const key = this.headerKeyOnly ? headerKey : queryKey || headerKey;
      const accepted = Boolean(key) && this.keys.has(key);
      this.attempts.push({ url: req.url ?? '', headers: req.headers, accepted });
      if (!accepted) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, req));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  url() {
    return `ws://127.0.0.1:${this.port}/ws/live`;
  }

  private accept(ws: WebSocket, req: http.IncomingMessage) {
    const s = new FakeLiveSession(ws, req.url ?? '', req.headers);
    this.sessions.push(s);
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.setup) {
        s.setup = msg.setup;
        s.send({ setupComplete: {} });
        this.onSession(s);
      } else if (msg.realtimeInput?.audio) {
        s.audioBytes += Buffer.from(msg.realtimeInput.audio.data, 'base64').length;
        this.onAudio(s, s.audioBytes);
      } else if (typeof msg.realtimeInput?.text === 'string') {
        s.texts.push(msg.realtimeInput.text);
        this.onText(s, msg.realtimeInput.text);
      } else if (msg.toolResponse) {
        s.toolResponses.push(msg.toolResponse);
        this.onToolResponse(s, msg.toolResponse);
      }
    });
    ws.on('close', () => {
      s.closedByClient = true;
    });
  }

  async stop() {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
