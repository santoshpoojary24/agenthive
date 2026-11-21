import { WebSocket, type RawData } from 'ws';
import { redactString } from '../lib/logger.ts';

/** A function the voice model may call during a conversation. */
export interface LiveTool {
  name: string;
  description: string;
  /** Gemini's schema dialect: upper-case type names. */
  parameters?: Record<string, unknown>;
}

export interface LiveCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveOptions {
  url: string;
  apiKey: string;
  model: string;
  systemInstruction: string;
  voiceName: string;
  tools: LiveTool[];
}

export interface LiveHandlers {
  /** 24 kHz 16-bit PCM from the model. */
  onAudio(pcm24k: Buffer): void;
  /** Fragments of what the caller said / what the model said (already transcribed by Google). */
  onInputText(text: string): void;
  onOutputText(text: string): void;
  /** The caller spoke over the model: stop playing what is queued. */
  onInterrupted(): void;
  onTurnComplete(): void;
  onToolCalls(calls: LiveCall[]): void;
  onUsage(u: { tokensIn: number; tokensOut: number }): void;
  onClose(reason: string): void;
}

export class LiveError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'model' | 'network',
  ) {
    super(message);
  }
}

const SETUP_TIMEOUT_MS = 12_000;

/**
 * One real-time conversation with Gemini Live over a WebSocket. Audio goes in as 16 kHz PCM, comes out as 24 kHz PCM.
 * Google documents the key as a `key=` parameter; if a (newer, AQ.…) key is refused that way, it is tried once as the
 * x-goog-api-key header, which is how Google's other Gemini endpoints take it.
 */
export class LiveSession {
  private closed = false;

  private constructor(
    private readonly ws: WebSocket,
    private readonly h: LiveHandlers,
  ) {}

  static async open(o: LiveOptions, h: LiveHandlers): Promise<LiveSession> {
    try {
      return await LiveSession.connect(o, h, 'query');
    } catch (e) {
      if (e instanceof LiveError && e.kind === 'auth') return LiveSession.connect(o, h, 'header');
      throw e;
    }
  }

  private static connect(o: LiveOptions, h: LiveHandlers, mode: 'query' | 'header'): Promise<LiveSession> {
    return new Promise((resolve, reject) => {
      const url = mode === 'query' ? `${o.url}?key=${encodeURIComponent(o.apiKey)}` : o.url;
      const ws = new WebSocket(url, { headers: mode === 'header' ? { 'x-goog-api-key': o.apiKey } : undefined, handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024 });
      const session = new LiveSession(ws, h);
      let ready = false;
      const fail = (err: LiveError) => {
        if (ready) return;
        ready = true;
        clearTimeout(timer);
        try {
          ws.terminate();
        } catch {
          /* already gone */
        }
        reject(err);
      };
      const timer = setTimeout(() => fail(new LiveError('Gemini did not answer in time. Check your internet connection and try again.', 'network')), SETUP_TIMEOUT_MS);

      ws.on('unexpected-response', (_req, res) => {
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403 || status === 400) fail(new LiveError(`Google rejected the Gemini API key for live voice (${status}). Both AQ.… and AIza… keys work; check the key in Settings → AI and that the Generative Language API is enabled for it.`, 'auth'));
        else if (status === 404) fail(new LiveError('Google does not know the live voice model. Set GEMINI_LIVE_MODEL to a current Live model.', 'model'));
        else fail(new LiveError(`Gemini live voice is unavailable right now (${status}).`, 'network'));
      });
      ws.on('error', (e) => fail(new LiveError(`Could not reach Gemini live voice: ${redactString(e.message)}`, 'network')));
      ws.on('open', () => {
        const setup = {
          setup: {
            model: `models/${o.model}`,
            generationConfig: {
              responseModalities: ['AUDIO'],
              // Native-audio models pick the spoken language themselves, so the language is requested in the instructions instead.
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voiceName } } },
            },
            systemInstruction: { parts: [{ text: o.systemInstruction }] },
            tools: o.tools.length ? [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, behavior: 'BLOCKING' })) }] : undefined,
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        };
        ws.send(JSON.stringify(setup));
      });
      ws.on('message', (raw: RawData) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!ready) {
          if (msg.setupComplete) {
            ready = true;
            clearTimeout(timer);
            ws.on('close', (code, reason) => session.finish(`closed (${code}${reason?.length ? `: ${reason.toString().slice(0, 120)}` : ''})`));
            resolve(session);
          } else if (msg.error) {
            fail(new LiveError(`Gemini refused the voice session: ${String(msg.error.message ?? 'unknown error').slice(0, 200)}`, /not found|unsupported|model/i.test(String(msg.error.message)) ? 'model' : 'auth'));
          }
          return;
        }
        session.handle(msg);
      });
      ws.on('close', (code) => {
        if (!ready) fail(new LiveError(code === 1008 || code === 4001 ? 'Google rejected the Gemini API key for live voice.' : `Gemini closed the connection (${code}) before the call started.`, code === 1008 || code === 4001 ? 'auth' : 'network'));
      });
    });
  }

  private handle(msg: any): void {
    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) this.h.onInterrupted();
      for (const part of sc.modelTurn?.parts ?? []) {
        const d = part?.inlineData;
        if (d?.data && /audio/i.test(String(d.mimeType ?? 'audio'))) this.h.onAudio(Buffer.from(d.data, 'base64'));
      }
      if (sc.inputTranscription?.text) this.h.onInputText(String(sc.inputTranscription.text));
      if (sc.outputTranscription?.text) this.h.onOutputText(String(sc.outputTranscription.text));
      if (sc.turnComplete) this.h.onTurnComplete();
    }
    if (msg.toolCall?.functionCalls?.length) {
      this.h.onToolCalls(msg.toolCall.functionCalls.map((c: any) => ({ id: String(c.id ?? c.name), name: String(c.name), args: c.args && typeof c.args === 'object' ? c.args : {} })));
    }
    const u = msg.usageMetadata;
    if (u) this.h.onUsage({ tokensIn: Number(u.promptTokenCount ?? 0), tokensOut: Number(u.responseTokenCount ?? u.candidatesTokenCount ?? 0) });
    if (msg.goAway) this.finish('Google is ending this session');
  }

  /** 16 kHz 16-bit PCM from the caller. */
  sendAudio(pcm16k: Buffer): void {
    this.send({ realtimeInput: { audio: { data: pcm16k.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  /** Make the model say something now (the greeting). */
  sendText(text: string): void {
    this.send({ realtimeInput: { text } });
  }

  sendToolResponses(responses: { id: string; name: string; response: Record<string, unknown> }[]): void {
    this.send({ toolResponse: { functionResponses: responses } });
  }

  private send(obj: unknown): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(obj));
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.h.onClose(reason);
  }

  close(): void {
    if (this.closed) return;
    this.finish('ended');
    try {
      this.ws.close(1000);
    } catch {
      /* already closed */
    }
  }
}
