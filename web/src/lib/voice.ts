/**
 * The browser side of a call with an AI employee: microphone up as 16 kHz PCM, the AI's 24 kHz PCM down to the speaker.
 * The server does the rest (see server/voice/sockets.ts).
 */
export type VoiceState = 'idle' | 'connecting' | 'live' | 'ended' | 'error';

export interface VoiceTurn {
  role: 'caller' | 'agent';
  text: string;
  partial?: boolean;
}

export interface VoiceEvents {
  onState(state: VoiceState, detail?: string): void;
  onTranscript(turns: VoiceTurn[]): void;
  onSpeaking(who: 'agent' | 'caller' | 'none'): void;
  onNote(text: string): void;
  /** 0..1 loudness of what the microphone hears, about 20 times a second. */
  onLevel(level: number): void;
}

export class VoiceClient {
  private ws?: WebSocket;
  private mic?: MediaStream;
  private inCtx?: AudioContext;
  private outCtx?: AudioContext;
  private node?: AudioWorkletNode;
  private playAt = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private turns: VoiceTurn[] = [];
  private ended = false;
  muted = false;

  constructor(private readonly ev: VoiceEvents) {}

  /** `path` comes from the server (…/voice/ticket) and already carries the one-time pass. */
  async start(path: string): Promise<void> {
    this.ev.onState('connecting');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the microphone on this page. Open AgentHive over https (or localhost) in a current browser.');
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      const name = (e as DOMException)?.name;
      throw new Error(name === 'NotAllowedError' ? 'The microphone is blocked. Allow it for this site in your browser’s address bar, then try again.' : name === 'NotFoundError' ? 'No microphone was found on this device.' : (e as Error).message);
    }
    // Two audio clocks: 16 kHz for what we send, 24 kHz for what we play. The browser resamples for us.
    this.inCtx = new AudioContext({ sampleRate: 16000 });
    this.outCtx = new AudioContext({ sampleRate: 24000 });
    await Promise.all([this.inCtx.resume(), this.outCtx.resume()]);
    await this.inCtx.audioWorklet.addModule('/voice-worklet.js');
    const src = this.inCtx.createMediaStreamSource(this.mic);
    this.node = new AudioWorkletNode(this.inCtx, 'mic-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
    src.connect(this.node);

    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
    const ws = (this.ws = new WebSocket(url));
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (m) => (typeof m.data === 'string' ? this.onJson(JSON.parse(m.data)) : this.play(m.data as ArrayBuffer));
    ws.onerror = () => this.fail('The connection to AgentHive was interrupted.');
    ws.onclose = () => {
      if (!this.ended) this.finish('ended');
    };
    this.node.port.onmessage = (m) => {
      const buf = m.data as ArrayBuffer;
      if (ws.readyState === WebSocket.OPEN && !this.muted) ws.send(buf);
      const pcm = new Int16Array(buf);
      let sum = 0;
      for (let i = 0; i < pcm.length; i += 4) sum += (pcm[i]! / 32768) ** 2;
      this.ev.onLevel(this.muted ? 0 : Math.min(1, Math.sqrt(sum / (pcm.length / 4)) * 4));
    };
  }

  private onJson(e: any) {
    switch (e.type) {
      case 'ready':
        this.ev.onState('live');
        break;
      case 'partial': {
        const last = this.turns[this.turns.length - 1];
        if (last && last.partial && last.role === e.role) last.text = e.text;
        else this.turns.push({ role: e.role, text: e.text, partial: true });
        this.ev.onTranscript([...this.turns]);
        break;
      }
      case 'turn': {
        const last = this.turns[this.turns.length - 1];
        if (last && last.partial && last.role === e.role) {
          last.text = e.text;
          last.partial = false;
        } else this.turns.push({ role: e.role, text: e.text });
        this.ev.onTranscript([...this.turns]);
        break;
      }
      case 'speaking':
        this.ev.onSpeaking(e.who);
        break;
      case 'note':
        this.ev.onNote(`${e.note.callerName}: ${e.note.message}`);
        break;
      case 'clear':
        this.stopPlayback();
        break;
      case 'ended':
        this.finish('ended', e.reason);
        break;
      case 'error':
        this.fail(e.message);
        break;
    }
  }

  private play(buf: ArrayBuffer) {
    const ctx = this.outCtx;
    if (!ctx) return;
    const pcm = new Int16Array(buf);
    if (!pcm.length) return;
    const audio = ctx.createBuffer(1, pcm.length, 24000);
    const ch = audio.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i]! / 32768;
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    this.playAt = Math.max(this.playAt, now + 0.04);
    src.start(this.playAt);
    this.playAt += audio.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  /** The caller spoke over the AI: drop whatever has not played yet. */
  private stopPlayback() {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already finished */
      }
    }
    this.sources.clear();
    this.playAt = 0;
  }

  setMuted(m: boolean) {
    this.muted = m;
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = !m));
  }

  /** Hang up. */
  stop() {
    try {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'end' }));
    } catch {
      /* closing anyway */
    }
    this.finish('ended');
  }

  private fail(message: string) {
    if (this.ended) return;
    this.cleanup();
    this.ended = true;
    this.ev.onState('error', message);
  }

  private finish(state: 'ended', detail?: string) {
    if (this.ended) return;
    this.ended = true;
    this.cleanup();
    this.ev.onState(state, detail);
  }

  private cleanup() {
    this.stopPlayback();
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.mic?.getTracks().forEach((t) => t.stop());
    void this.inCtx?.close().catch(() => undefined);
    void this.outCtx?.close().catch(() => undefined);
    this.ev.onLevel(0);
  }
}

/* ------------------------------- API shapes ------------------------------- */
export interface VoiceSettings {
  agentId: string;
  enabled: boolean;
  voice: string;
  languageCode: string | null;
  greeting: string;
  maxMinutes: number;
}
export interface VoiceLine {
  id: string;
  provider: 'twilio' | 'voiceline';
  name: string;
  channel: 'phone' | 'whatsapp';
  format: 'telnyx' | 'twilio' | 'sip' | null;
  number: string | null;
  agentId: string | null;
  agentName: string | null;
  canDial: boolean;
  status: string;
  webhookConfigured: boolean;
}
export interface VoiceOverview {
  aiReady: boolean;
  addressProblem: string | null;
  liveModel: string;
  voices: { name: string; style: string }[];
  languages: { code: string; label: string }[];
  lines: VoiceLine[];
  agents: { id: string; name: string; title: string; avatarColor: string; status: string; enabled: boolean; voice: string }[];
}
export interface VoiceCall {
  id: string;
  agentId: string | null;
  agentName: string | null;
  connectionId: string | null;
  channel: 'web' | 'phone' | 'whatsapp';
  direction: 'inbound' | 'outbound';
  status: 'ringing' | 'in_progress' | 'completed' | 'failed' | 'missed';
  from: string | null;
  to: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number;
  endReason: string | null;
  summary: string | null;
  messages: number;
  costUsd: number;
  live: boolean;
  transcript?: { role: 'caller' | 'agent'; text: string; at: string }[];
  notes?: ({ kind: 'message'; callerName: string; callbackNumber: string; message: string; urgency: 'normal' | 'urgent'; at: string } | { kind: 'purpose'; text: string })[];
  tokensIn?: number;
  tokensOut?: number;
  /** Set when a person took over the call. */
  transferredTo?: string | null;
  handoff?: { reason?: string; summary?: string; result?: 'ringing' | 'answered' | 'nobody_answered' | 'no_numbers' | 'failed' } | null;
  /** How the call summary reached the owner: 'sent' or what went wrong, per place. */
  recap?: { email?: string; whatsapp?: string; at?: string } | null;
}

export const CHANNEL_NAME: Record<VoiceCall['channel'], string> = { web: 'Browser test', phone: 'Phone', whatsapp: 'WhatsApp' };
export const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
