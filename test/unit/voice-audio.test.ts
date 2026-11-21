import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mulawDecodeSample, mulawEncodeSample, mulawToPcm16, pcm16ToMulaw, Resampler, rms, tonePcm16 } from '../../server/voice/audio.ts';

describe('G.711 μ-law', () => {
  it('matches the standard code points', () => {
    assert.equal(mulawEncodeSample(0), 0xff);
    assert.equal(mulawEncodeSample(32767), 0x80);
    assert.equal(mulawEncodeSample(-32768), 0x00);
    assert.equal(mulawDecodeSample(0xff), 0);
    assert.equal(mulawDecodeSample(0x80), 32124);
    assert.equal(mulawDecodeSample(0x00), -32124);
  });

  it('round-trips speech-level samples with small error (μ-law is lossy by design)', () => {
    for (const s of [-30000, -8000, -1000, -100, -5, 0, 5, 100, 1000, 8000, 30000]) {
      const back = mulawDecodeSample(mulawEncodeSample(s));
      const tolerance = Math.max(8, Math.abs(s) * 0.04);
      assert.ok(Math.abs(back - s) <= tolerance, `${s} -> ${back}`);
    }
  });

  it('converts whole buffers in both directions', () => {
    const pcm = tonePcm16(8000, 100, 440);
    const mulaw = pcm16ToMulaw(pcm);
    assert.equal(mulaw.length, pcm.length / 2);
    const back = mulawToPcm16(mulaw);
    assert.equal(back.length, pcm.length);
    assert.ok(Math.abs(rms(back) - rms(pcm)) < 0.01);
  });
});

describe('Resampler', () => {
  it('turns 8 kHz into 16 kHz (twice the samples) and 24 kHz into 8 kHz (a third)', () => {
    const up = new Resampler(8000, 16000).process(tonePcm16(8000, 100));
    assert.ok(Math.abs(up.length / 2 - 1600) <= 2, `got ${up.length / 2}`);
    const down = new Resampler(24000, 8000).process(tonePcm16(24000, 120));
    assert.ok(Math.abs(down.length / 2 - 960) <= 2, `got ${down.length / 2}`);
  });

  it('keeps the loudness of a tone when converting', () => {
    const src = tonePcm16(24000, 200, 300);
    const out = new Resampler(24000, 16000).process(src);
    assert.ok(Math.abs(rms(out) - rms(src)) < 0.02);
  });

  it('is seamless across chunk boundaries: many small chunks give the same samples as one big chunk', () => {
    const src = tonePcm16(24000, 200, 500);
    const whole = new Resampler(24000, 8000).process(src);
    const r = new Resampler(24000, 8000);
    const parts: Buffer[] = [];
    for (let i = 0; i < src.length; i += 482) parts.push(r.process(src.subarray(i, Math.min(src.length, i + 482)))); // odd sizes on purpose
    const joined = Buffer.concat(parts);
    assert.equal(joined.length, whole.length);
    assert.ok(joined.equals(whole));
  });

  it('passes audio through untouched when the rates match, and rms of silence is zero', () => {
    const src = tonePcm16(16000, 20);
    assert.ok(new Resampler(16000, 16000).process(src).equals(src));
    assert.equal(rms(Buffer.alloc(320)), 0);
  });
});
