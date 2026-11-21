import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Allow, maskLineUrl, parseAllow, RateWindow } from '../../voice-gateway/src/net.ts';
import { buildRtp, FRAME_BYTES, isStale, Pacer, parseRtp, SILENCE } from '../../voice-gateway/src/rtp.ts';
import { buildAnswer, cseqOf, header, headerList, markVia, paramOf, parseSdp, parseSip, reply, serialize, splitList, uriOf, userOf } from '../../voice-gateway/src/sip.ts';

const INVITE = [
  'INVITE sip:+14155550199@gw.example:5090 SIP/2.0',
  'Via: SIP/2.0/UDP 10.0.0.9:5060;branch=z9hG4bK776asdhds;rport',
  'Via: SIP/2.0/UDP 10.0.0.1:5060;branch=z9hG4bKhop',
  'Max-Forwards: 70',
  'Record-Route: <sip:proxy1.example;lr>, <sip:proxy2.example;lr>',
  'f: "Asha Rao" <sip:+919811122233@10.0.0.9>;tag=1928301774',
  't: <sip:+14155550199@gw.example>',
  'i: a84b4c76e66710@10.0.0.9',
  'CSeq: 314159 INVITE',
  'm: <sip:asha@10.0.0.9:5060>',
  'c: application/sdp',
  'Content-Length: 999',
  '',
  'v=0',
  'o=asha 2890844526 2890844526 IN IP4 10.0.0.9',
  's=-',
  'c=IN IP4 10.0.0.9',
  't=0 0',
  'm=audio 49170 RTP/AVP 8 0 101',
  'a=rtpmap:8 PCMA/8000',
  'a=rtpmap:0 PCMU/8000',
  'a=rtpmap:101 telephone-event/8000',
  'a=sendrecv',
  'm=video 0 RTP/AVP 31',
  '',
].join('\r\n');

describe('SIP messages', () => {
  it('reads a request, expanding the one-letter header names, and keeps the body', () => {
    const m = parseSip(INVITE)!;
    assert.equal(m.isRequest, true);
    assert.equal(m.method, 'INVITE');
    assert.equal(m.uri, 'sip:+14155550199@gw.example:5090');
    assert.equal(header(m, 'call-id'), 'a84b4c76e66710@10.0.0.9');
    assert.equal(paramOf(header(m, 'from'), 'tag'), '1928301774');
    assert.equal(paramOf(header(m, 'to'), 'tag'), undefined);
    assert.equal(userOf(header(m, 'from')), '+919811122233');
    assert.equal(uriOf(header(m, 'contact')), 'sip:asha@10.0.0.9:5060');
    assert.deepEqual(cseqOf(m), { n: 314159, method: 'INVITE' });
    assert.match(m.body, /^v=0/);
  });

  it('splits comma-separated lists without breaking addresses', () => {
    const m = parseSip(INVITE)!;
    assert.deepEqual(headerList(m, 'record-route'), ['<sip:proxy1.example;lr>', '<sip:proxy2.example;lr>']);
    assert.deepEqual(headerList(m, 'via').length, 2);
    assert.deepEqual(splitList('"A, B" <sip:a@x;lr>, <sip:b@x>'), ['"A, B" <sip:a@x;lr>', '<sip:b@x>']);
  });

  it('joins folded header lines and accepts bare line feeds', () => {
    const m = parseSip('OPTIONS sip:x@y SIP/2.0\nVia: SIP/2.0/UDP 1.2.3.4;branch=z9hG4bK1\nFrom: <sip:a@b>;tag=1\nTo: <sip:c@d>\nCall-ID: z\nCSeq: 1 OPTIONS\nSubject: hello\n world\n\n')!;
    assert.equal(header(m, 'subject'), 'hello world');
  });

  it('ignores anything that is not a complete SIP message', () => {
    assert.equal(parseSip('\r\n\r\n'), null);
    assert.equal(parseSip('GET / HTTP/1.1\r\nHost: x\r\n\r\n'), null);
    assert.equal(parseSip('OPTIONS sip:x@y SIP/2.0\r\nVia: SIP/2.0/UDP 1.2.3.4\r\n\r\n'), null, 'missing From, To, Call-ID, CSeq');
    assert.equal(parseSip(Buffer.alloc(20000, 65)), null);
    assert.equal(parseSip(Buffer.from([0x17, 0x03, 0x03, 0x00, 0x20, 1, 2, 3, 4, 5, 6, 7, 8, 9])), null);
  });

  it('builds a reply that copies Via, From, To, Call-ID and CSeq, adds the tag, and fills in rport and received', () => {
    const req = parseSip(INVITE)!;
    const r = reply(req, 200, 'OK', { from: { address: '10.0.0.77', port: 5070 }, toTag: 'abc', contact: 'sip:agenthive@10.0.0.2:5090', body: 'v=0\r\n', recordRoute: ['<sip:proxy1.example;lr>'] });
    const text = serialize(r).toString();
    assert.match(text, /^SIP\/2\.0 200 OK\r\n/);
    assert.match(text, /Via: SIP\/2\.0\/UDP 10\.0\.0\.9:5060;branch=z9hG4bK776asdhds;rport=5070;received=10\.0\.0\.77/);
    assert.match(text, /Via: SIP\/2\.0\/UDP 10\.0\.0\.1:5060;branch=z9hG4bKhop\r\n/);
    assert.match(text, /To: <sip:\+14155550199@gw\.example>;tag=abc/);
    assert.match(text, /Call-ID: a84b4c76e66710@10\.0\.0\.9/);
    assert.match(text, /CSeq: 314159 INVITE/);
    assert.match(text, /Content-Length: 5\r\n\r\nv=0\r\n$/);
    assert.match(text, /Record-Route: <sip:proxy1\.example;lr>/);
    const trying = serialize(reply(req, 100, 'Trying', { from: { address: '10.0.0.9', port: 5060 }, toTag: 'abc' })).toString();
    assert.ok(!/;tag=abc/.test(trying), '100 Trying carries no To tag');
  });

  it('keeps an existing To tag and does not mistake a tag inside the address for the parameter', () => {
    assert.equal(paramOf('<sip:a@b;tag=fake>;tag=real', 'tag'), 'real');
    assert.equal(paramOf('"x;tag=no" <sip:a@b>', 'tag'), undefined);
    assert.equal(markVia('SIP/2.0/UDP 1.2.3.4:5060;branch=z9hG4bK1', '1.2.3.4', 5060), 'SIP/2.0/UDP 1.2.3.4:5060;branch=z9hG4bK1');
  });
});

describe('SDP offers and answers', () => {
  const body = parseSip(INVITE)!.body;

  it('finds where the caller wants audio and picks the audio line', () => {
    const s = parseSdp(body);
    assert.ok(typeof s !== 'string');
    if (typeof s === 'string') return;
    assert.equal(s.address, '10.0.0.9');
    assert.equal(s.port, 49170);
    assert.equal(s.audioIndex, 0);
    assert.equal(s.media.length, 2);
  });

  it('answers with PCMU only, declines the other media lines, and mirrors hold', () => {
    const s = parseSdp(body);
    if (typeof s === 'string') throw new Error(s);
    const a = buildAnswer(s, '10.0.0.2', 20000, '1');
    assert.match(a, /^v=0\r\no=agenthive 1 1 IN IP4 10\.0\.0\.2\r\n/);
    assert.match(a, /c=IN IP4 10\.0\.0\.2\r\n/);
    assert.match(a, /m=audio 20000 RTP\/AVP 0\r\na=rtpmap:0 PCMU\/8000\r\na=ptime:20\r\na=sendrecv\r\n/);
    assert.match(a, /m=video 0 RTP\/AVP 31\r\n/);
    assert.match(buildAnswer({ ...s, direction: 'sendonly' }, '10.0.0.2', 20000, '1'), /a=recvonly/);
    assert.ok(a.endsWith('\r\n'));
  });

  it('uses the audio line’s own address when it has one', () => {
    const s = parseSdp('v=0\r\nc=IN IP4 1.1.1.1\r\nt=0 0\r\nm=audio 4000 RTP/AVP 0\r\nc=IN IP4 2.2.2.2\r\n');
    assert.ok(typeof s !== 'string' && s.address === '2.2.2.2');
  });

  it('says why an offer cannot be answered', () => {
    assert.match(String(parseSdp('v=0\r\nc=IN IP4 1.1.1.1\r\nm=audio 4000 RTP/AVP 8 18\r\n')), /μ-law/);
    assert.match(String(parseSdp('v=0\r\nc=IN IP4 1.1.1.1\r\nm=audio 4000 RTP/SAVP 0\r\n')), /SRTP/);
    assert.match(String(parseSdp('v=0\r\nc=IN IP4 1.1.1.1\r\nm=video 4000 RTP/AVP 31\r\n')), /no audio/);
    assert.match(String(parseSdp('v=0\r\nc=IN IP6 ::1\r\nm=audio 4000 RTP/AVP 0\r\n')), /IPv6/);
    assert.match(String(parseSdp('v=0\r\nc=IN IP4 1.1.1.1\r\nm=audio 0 RTP/AVP 0\r\n')), /switched off/);
    assert.match(String(parseSdp('v=0\r\nm=audio 4000 RTP/AVP 0\r\n')), /address/);
    assert.match(String(parseSdp('v=0\r\nc=IN IP4 999.1.1.1\r\nm=audio 4000 RTP/AVP 0\r\n')), /address/);
  });
});

describe('RTP', () => {
  it('writes and reads a G.711 packet byte for byte', () => {
    const p = buildRtp({ seq: 0x1234, ts: 0x00010000, ssrc: 0xdeadbeef, payload: Buffer.from([1, 2, 3]), marker: true });
    assert.equal(p.toString('hex'), '80801234000100 00deadbeef010203'.replace(' ', ''));
    const r = parseRtp(p)!;
    assert.deepEqual({ pt: r.pt, seq: r.seq, ts: r.ts, ssrc: r.ssrc, marker: r.marker, payload: [...r.payload] }, { pt: 0, seq: 0x1234, ts: 0x10000, ssrc: 0xdeadbeef, marker: true, payload: [1, 2, 3] });
  });

  it('skips CSRC entries, header extensions and padding, and refuses what is not RTP', () => {
    const base = buildRtp({ seq: 1, ts: 2, ssrc: 3, payload: Buffer.from([9, 9, 9, 9]) });
    const withCsrc = Buffer.concat([Buffer.from([0x82]), base.subarray(1, 12), Buffer.from([0, 0, 0, 1, 0, 0, 0, 2]), Buffer.from([7, 7])]);
    assert.deepEqual([...parseRtp(withCsrc)!.payload], [7, 7]);
    const ext = Buffer.concat([Buffer.from([0x90]), base.subarray(1, 12), Buffer.from([0xbe, 0xde, 0, 1, 1, 1, 1, 1]), Buffer.from([5])]);
    assert.deepEqual([...parseRtp(ext)!.payload], [5]);
    const pad = Buffer.concat([Buffer.from([0xa0]), base.subarray(1, 12), Buffer.from([4, 4, 0, 0, 2])]);
    assert.deepEqual([...parseRtp(pad)!.payload], [4, 4, 0]);
    assert.equal(parseRtp(Buffer.alloc(11)), null);
    assert.equal(parseRtp(Buffer.alloc(40, 0x40)), null, 'version must be 2');
    assert.equal(parseRtp(Buffer.alloc(2000, 0x80)), null);
  });

  it('knows a late or repeated packet from a new one, across the wrap at 65536', () => {
    assert.equal(isStale(5, 6), true);
    assert.equal(isStale(6, 6), true);
    assert.equal(isStale(7, 6), false);
    assert.equal(isStale(65535, 1), true);
    assert.equal(isStale(1, 65535), false);
    assert.equal(isStale(0, 65535), false);
  });
});

describe('the playout queue', () => {
  const frames = (p: Pacer, n: number) => Array.from({ length: n }, () => p.next());

  it('plays speech one 20 ms frame at a time, pads the last partial frame with silence, then plays silence', () => {
    const marks: string[] = [];
    const p = new Pacer((n) => marks.push(n));
    p.push(Buffer.alloc(400, 0x11)); // 2.5 frames
    const f = frames(p, 4);
    assert.deepEqual(f.map((x) => x.speech), [true, true, true, false]);
    assert.ok(f.every((x) => x.frame.length === FRAME_BYTES));
    assert.equal(f[2]!.frame[79], 0x11);
    assert.equal(f[2]!.frame[80], SILENCE, 'the end of the last frame is padded');
    assert.equal(f[3]!.frame.every((b) => b === SILENCE), true);
  });

  it('answers a mark only after the audio before it has been played', () => {
    const marks: string[] = [];
    const p = new Pacer((n) => marks.push(n));
    p.push(Buffer.alloc(320));
    p.mark('goodbye');
    assert.deepEqual(marks, []);
    p.next();
    assert.deepEqual(marks, []);
    p.next();
    assert.deepEqual(marks, ['goodbye']);
  });

  it('answers a mark at once when nothing is waiting', () => {
    const marks: string[] = [];
    const p = new Pacer((n) => marks.push(n));
    p.mark('now');
    assert.deepEqual(marks, ['now']);
  });

  it('empties the queue when the caller interrupts, and still answers the waiting marks', () => {
    const marks: string[] = [];
    const p = new Pacer((n) => marks.push(n));
    p.push(Buffer.alloc(8000));
    p.next();
    p.mark('m');
    p.clear();
    assert.deepEqual(marks, ['m']);
    assert.equal(p.queuedBytes, 0);
    assert.equal(p.next().speech, false);
    p.push(Buffer.alloc(160, 0x22));
    p.mark('after');
    assert.equal(p.next().speech, true);
    assert.deepEqual(marks, ['m', 'after']);
  });

  it('does not grow without limit', () => {
    const p = new Pacer(() => undefined);
    for (let i = 0; i < 100; i++) p.push(Buffer.alloc(80_000));
    assert.ok(p.queuedBytes <= 240_000);
  });
});

describe('who may call', () => {
  it('allows listed addresses and ranges only', () => {
    const a = new Allow(['203.0.113.7', '10.0.0.0/8', '192.168.1.0/24']);
    assert.equal(a.has('203.0.113.7'), true);
    assert.equal(a.has('203.0.113.8'), false);
    assert.equal(a.has('10.200.3.4'), true);
    assert.equal(a.has('11.0.0.1'), false);
    assert.equal(a.has('192.168.1.99'), true);
    assert.equal(a.has('192.168.2.1'), false);
    assert.equal(a.has('::ffff:10.1.1.1'), true);
    assert.equal(a.has('not an address'), false);
    assert.equal(new Allow(['0.0.0.0/0']).has('8.8.8.8'), true);
  });

  it('explains a bad setting', () => {
    assert.throws(() => parseAllow(['10.0.0.0/40']), /not an IPv4 address or range/);
    assert.throws(() => parseAllow(['example.com']), /example\.com/);
    assert.throws(() => parseAllow(['300.1.1.1']), /300\.1\.1\.1/);
  });

  it('limits how often one address may start calls', () => {
    let now = 0;
    const r = new RateWindow(3, 1000, () => now);
    assert.deepEqual([r.take('a'), r.take('a'), r.take('a'), r.take('a')], [true, true, true, false]);
    assert.equal(r.take('b'), true);
    now = 1500;
    assert.equal(r.take('a'), true);
  });

  it('never logs the secret in a line address', () => {
    assert.equal(maskLineUrl('https://app.example/voice/in/con_123/sEcReT-token?x=1'), 'https://app.example/voice/in/con_123/…?x=1');
  });
});
