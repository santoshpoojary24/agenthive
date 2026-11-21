// RTP (RFC 3550) packets for G.711 μ-law, and the queue that plays the AI's voice out at exactly 20 ms a frame.

export const FRAME_BYTES = 160; // 20 ms of 8 kHz μ-law
export const FRAME_MS = 20;
export const SILENCE = 0xff; // μ-law zero
export const PCMU = 0;
/** About 30 seconds. If the app sends more than this at once, the newest audio is dropped rather than growing without limit. */
const MAX_QUEUE_BYTES = 30 * 8000;

export interface RtpPacket {
  pt: number;
  seq: number;
  ts: number;
  ssrc: number;
  marker: boolean;
  payload: Buffer;
}

export function buildRtp(p: { seq: number; ts: number; ssrc: number; payload: Buffer; marker?: boolean; pt?: number }): Buffer {
  const b = Buffer.alloc(12 + p.payload.length);
  b[0] = 0x80; // version 2, no padding, no extension, no CSRC
  b[1] = ((p.marker ? 1 : 0) << 7) | ((p.pt ?? PCMU) & 0x7f);
  b.writeUInt16BE(p.seq & 0xffff, 2);
  b.writeUInt32BE(p.ts >>> 0, 4);
  b.writeUInt32BE(p.ssrc >>> 0, 8);
  p.payload.copy(b, 12);
  return b;
}

export function parseRtp(buf: Buffer): RtpPacket | null {
  if (buf.length < 12 || buf.length > 1500) return null;
  if (buf[0]! >> 6 !== 2) return null;
  const cc = buf[0]! & 0x0f;
  let off = 12 + cc * 4;
  if (buf[0]! & 0x10) {
    if (buf.length < off + 4) return null;
    off += 4 + buf.readUInt16BE(off + 2) * 4;
  }
  let end = buf.length;
  if (buf[0]! & 0x20) end -= buf[buf.length - 1]!; // padding
  if (off > end) return null;
  return { pt: buf[1]! & 0x7f, marker: Boolean(buf[1]! & 0x80), seq: buf.readUInt16BE(2), ts: buf.readUInt32BE(4), ssrc: buf.readUInt32BE(8), payload: buf.subarray(off, end) };
}

/** True when `seq` is not newer than `last`: a late packet or a repeat of one already seen. Allows for the number wrapping around at 65536. */
export const isStale = (seq: number, last: number) => seq === last || ((seq - last) & 0xffff) >= 0x8000;

/**
 * What is waiting to be played to the caller. The app sends audio in bursts that are faster than real time; the caller's
 * phone needs it one 20 ms frame at a time, and needs a frame every 20 ms even when nobody is speaking (silence keeps the
 * stream and any NAT mapping alive). `next()` is called once per 20 ms and always returns a frame.
 * Marks are "tell me when everything before this point has been played", which is how the app waits for a goodbye to finish.
 */
export class Pacer {
  private chunks: Buffer[] = [];
  private head = 0;
  private queued = 0;
  private enqueued = 0;
  private played = 0;
  private marks: { name: string; at: number }[] = [];

  constructor(private readonly onMark: (name: string) => void) {}

  get queuedBytes() {
    return this.queued;
  }

  push(bytes: Buffer): void {
    const room = MAX_QUEUE_BYTES - this.queued;
    if (room <= 0 || !bytes.length) return;
    const take = bytes.length > room ? bytes.subarray(0, room) : bytes;
    this.chunks.push(take);
    this.queued += take.length;
    this.enqueued += take.length;
  }

  /** The caller spoke over the AI: forget what has not been played, and answer the marks that were waiting for it. */
  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.queued = 0;
    this.played = this.enqueued;
    this.flushMarks();
  }

  mark(name: string): void {
    if (this.played >= this.enqueued) this.onMark(name);
    else this.marks.push({ name, at: this.enqueued });
  }

  /** The next 160 bytes to send, and whether any of it is speech (false for pure silence). */
  next(): { frame: Buffer; speech: boolean } {
    const frame = Buffer.alloc(FRAME_BYTES, SILENCE);
    let n = 0;
    while (n < FRAME_BYTES && this.chunks.length) {
      const c = this.chunks[0]!;
      const take = Math.min(FRAME_BYTES - n, c.length - this.head);
      c.copy(frame, n, this.head, this.head + take);
      n += take;
      this.head += take;
      if (this.head >= c.length) {
        this.chunks.shift();
        this.head = 0;
      }
    }
    this.queued -= n;
    this.played += n;
    this.flushMarks();
    return { frame, speech: n > 0 };
  }

  private flushMarks() {
    while (this.marks.length && this.marks[0]!.at <= this.played) this.onMark(this.marks.shift()!.name);
  }
}
