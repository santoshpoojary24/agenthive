/**
 * Audio helpers for phone calls. Phone networks carry 8 kHz G.711 μ-law; Gemini Live takes 16 kHz 16-bit PCM and
 * answers with 24 kHz 16-bit PCM. Everything here works on little-endian 16-bit PCM buffers.
 */

const BIAS = 0x84;
const CLIP = 32635;

/** One 16-bit linear sample to one G.711 μ-law byte. */
export function mulawEncodeSample(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, sample));
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** One G.711 μ-law byte to one 16-bit linear sample. */
export function mulawDecodeSample(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -magnitude : magnitude;
}

export function mulawToPcm16(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) out.writeInt16LE(mulawDecodeSample(mulaw[i]!), i * 2);
  return out;
}

export function pcm16ToMulaw(pcm: Buffer): Buffer {
  const n = pcm.length >> 1;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = mulawEncodeSample(pcm.readInt16LE(i * 2));
  return out;
}

/**
 * Streaming sample-rate converter. Chunks can be any size; it remembers where it stopped so that consecutive chunks join
 * without clicks. Upsampling interpolates linearly; downsampling averages the samples each output sample covers, which
 * is a cheap low-pass filter and plenty for speech.
 */
export class Resampler {
  private readonly step: number;
  private pending: number[] = [];
  private pos = 0;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
  ) {
    this.step = fromRate / toRate;
  }

  process(pcm: Buffer): Buffer {
    if (this.fromRate === this.toRate) return Buffer.from(pcm);
    const n = pcm.length >> 1;
    for (let i = 0; i < n; i++) this.pending.push(pcm.readInt16LE(i * 2));
    const out: number[] = [];
    if (this.step > 1) {
      // downsample: average the window [pos, pos + step)
      while (this.pos + this.step <= this.pending.length) {
        const a = this.pos;
        const b = this.pos + this.step;
        let sum = 0;
        let weight = 0;
        for (let k = Math.floor(a); k < Math.ceil(b); k++) {
          const w = Math.min(k + 1, b) - Math.max(k, a);
          sum += this.pending[k]! * w;
          weight += w;
        }
        out.push(Math.round(sum / weight));
        this.pos += this.step;
      }
    } else {
      // upsample: interpolate between neighbours
      while (Math.floor(this.pos) + 1 < this.pending.length) {
        const i = Math.floor(this.pos);
        const f = this.pos - i;
        out.push(Math.round(this.pending[i]! * (1 - f) + this.pending[i + 1]! * f));
        this.pos += this.step;
      }
    }
    const drop = Math.floor(this.pos);
    if (drop > 0) {
      this.pending = this.pending.slice(drop);
      this.pos -= drop;
    }
    const buf = Buffer.alloc(out.length * 2);
    out.forEach((v, i) => buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2));
    return buf;
  }
}

/** Root-mean-square level of a PCM16 chunk, 0 to 1. Used to show a live level meter and to tell silence from speech. */
export function rms(pcm: Buffer): number {
  const n = pcm.length >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/** A sine wave as PCM16. Used by tests and by the fake Gemini server. */
export function tonePcm16(rate: number, ms: number, hz = 440, amplitude = 0.3): Buffer {
  const n = Math.floor((rate * ms) / 1000);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amplitude * 32767), i * 2);
  return out;
}
