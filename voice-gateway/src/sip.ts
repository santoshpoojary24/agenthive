// The small part of SIP (RFC 3261) and SDP (RFC 4566) that a phone-call answering machine needs. Pure functions; no sockets.
// It answers calls that arrive over UDP, speaks G.711 μ-law (PCMU) only, and understands re-INVITEs, CANCEL, OPTIONS and BYE.

export interface SipMessage {
  isRequest: boolean;
  method: string;
  uri: string;
  status: number;
  reason: string;
  /** Header names are lower-case and written out in full (the one-letter forms are expanded). */
  headers: [string, string][];
  body: string;
}

const COMPACT: Record<string, string> = { i: 'call-id', f: 'from', t: 'to', v: 'via', m: 'contact', c: 'content-type', l: 'content-length', k: 'supported' };
/** Larger than any sane call request. UDP packets over this are not SIP from a phone system. */
const MAX_BYTES = 16 * 1024;

export function parseSip(raw: Buffer | string): SipMessage | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  if (text.length > MAX_BYTES || text.length < 12) return null;
  const split = /\r?\n\r?\n/.exec(text);
  const head = split ? text.slice(0, split.index) : text;
  const body = split ? text.slice(split.index + split[0].length) : '';
  const lines = head.split(/\r?\n/);
  const first = lines.shift() ?? '';
  const out: SipMessage = { isRequest: true, method: '', uri: '', status: 0, reason: '', headers: [], body };

  const res = /^SIP\/2\.0 (\d{3})(?: (.*))?$/.exec(first);
  if (res) {
    out.isRequest = false;
    out.status = Number(res[1]);
    out.reason = res[2] ?? '';
  } else {
    const req = /^([A-Z]{3,20}) (\S{1,512}) SIP\/2\.0$/.exec(first);
    if (!req) return null;
    out.method = req[1]!;
    out.uri = req[2]!;
  }

  // Header lines that begin with a space or tab continue the line before.
  const unfolded: string[] = [];
  for (const l of lines) {
    if (/^[ \t]/.test(l) && unfolded.length) unfolded[unfolded.length - 1] += ` ${l.trim()}`;
    else if (l) unfolded.push(l);
  }
  for (const l of unfolded) {
    const i = l.indexOf(':');
    if (i < 1) return null;
    let name = l.slice(0, i).trim().toLowerCase();
    name = COMPACT[name] ?? name;
    out.headers.push([name, l.slice(i + 1).trim()]);
  }
  for (const need of ['via', 'from', 'to', 'call-id', 'cseq']) if (!out.headers.some(([n]) => n === need)) return null;
  return out;
}

export const header = (m: SipMessage, name: string): string | undefined => m.headers.find(([n]) => n === name)?.[1];

/** Every value of a header, with comma-separated lists (Via, Record-Route) split into one entry each. */
export function headerList(m: SipMessage, name: string): string[] {
  const out: string[] = [];
  for (const [n, v] of m.headers) if (n === name) out.push(...splitList(v));
  return out;
}

/** Splits `<sip:a;lr>, <sip:b;lr>` at the commas that are not inside <> or quotes. */
export function splitList(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (const ch of v) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '<') depth++;
    if (!quoted && ch === '>') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0 && !quoted) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** `;tag=abc` from a From/To/Via value. */
export function paramOf(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  // Only look after the address part, so a `tag=` inside a display name or URI cannot be mistaken for the parameter.
  const rest = value.includes('>') ? value.slice(value.lastIndexOf('>') + 1) : value.slice(value.indexOf(';') >= 0 ? value.indexOf(';') : value.length);
  const m = new RegExp(`;\\s*${name}(?:=([^;,\\s]*))?`, 'i').exec(rest);
  return m ? (m[1] ?? '') : undefined;
}

/** The sip: address inside a From/To/Contact value. */
export function uriOf(value: string | undefined): string {
  if (!value) return '';
  const m = /<([^>]+)>/.exec(value);
  return (m ? m[1]! : value.split(';')[0]!).trim();
}

/** The user part of a SIP address ("+919876543210" from `"Asha" <sip:+919876543210@host>;tag=1`). */
export function userOf(value: string | undefined): string {
  const m = /^sips?:([^@;>]+)@/i.exec(uriOf(value));
  try {
    return m ? decodeURIComponent(m[1]!) : '';
  } catch {
    return m ? m[1]! : '';
  }
}

export const cseqOf = (m: SipMessage): { n: number; method: string } => {
  const [n, method] = (header(m, 'cseq') ?? '').split(/\s+/);
  return { n: Number(n) || 0, method: method ?? '' };
};

export function serialize(m: SipMessage): Buffer {
  const first = m.isRequest ? `${m.method} ${m.uri} SIP/2.0` : `SIP/2.0 ${m.status} ${m.reason}`;
  const body = m.body ?? '';
  const heads = m.headers.filter(([n]) => n !== 'content-length');
  heads.push(['content-length', String(Buffer.byteLength(body))]);
  const title = (n: string) => (n === 'call-id' ? 'Call-ID' : n === 'cseq' ? 'CSeq' : n.replace(/(^|-)([a-z])/g, (_x, a, b) => a + b.toUpperCase()));
  return Buffer.from(`${first}\r\n${heads.map(([n, v]) => `${title(n)}: ${v}`).join('\r\n')}\r\n\r\n${body}`, 'utf8');
}

const randomHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
export const newTag = () => randomHex(6);
export const newBranch = () => `z9hG4bK${randomHex(8)}`;

/** Fills in `received` and `rport` on the top Via so the reply finds its way back through NAT (RFC 3581). */
export function markVia(via: string, ip: string, port: number): string {
  let v = via;
  const host = /^SIP\/2\.0\/UDP\s+([^;:\s]+)/i.exec(v)?.[1];
  if (/;\s*rport(?![=\w])/i.test(v)) v = v.replace(/;\s*rport(?![=\w])/i, `;rport=${port}`);
  if (host !== ip && !/;\s*received=/i.test(v)) v += `;received=${ip}`;
  return v;
}

export interface ReplyOptions {
  toTag?: string;
  contact?: string;
  body?: string;
  contentType?: string;
  recordRoute?: string[];
  extra?: [string, string][];
  from: { address: string; port: number };
}

/** A response to `req`. The Via headers, From, To, Call-ID and CSeq are copied from the request, as SIP requires. */
export function reply(req: SipMessage, status: number, reason: string, o: ReplyOptions): SipMessage {
  const headers: [string, string][] = [];
  headerList(req, 'via').forEach((v, i) => headers.push(['via', i === 0 ? markVia(v, o.from.address, o.from.port) : v]));
  for (const r of o.recordRoute ?? []) headers.push(['record-route', r]);
  headers.push(['from', header(req, 'from')!]);
  let to = header(req, 'to')!;
  if (o.toTag && status > 100 && paramOf(to, 'tag') === undefined) to += `;tag=${o.toTag}`;
  headers.push(['to', to]);
  headers.push(['call-id', header(req, 'call-id')!]);
  headers.push(['cseq', header(req, 'cseq')!]);
  if (o.contact) headers.push(['contact', `<${o.contact}>`]);
  headers.push(['allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE']);
  headers.push(['server', 'AgentHive-Gateway']);
  for (const e of o.extra ?? []) headers.push(e);
  if (o.body) headers.push(['content-type', o.contentType ?? 'application/sdp']);
  return { isRequest: false, method: '', uri: '', status, reason, headers, body: o.body ?? '' };
}

/* ------------------------------------- SDP ------------------------------------- */

export interface SdpMedia {
  media: string;
  port: number;
  proto: string;
  formats: string[];
}
export interface Sdp {
  /** Where the caller wants the audio sent. */
  address: string;
  port: number;
  media: SdpMedia[];
  /** Index in `media` of the audio line we answer. */
  audioIndex: number;
  direction: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
export const isIpv4 = (s: string) => IPV4.test(s);

/**
 * Reads what the caller offered. Returns a reason (text) when the offer cannot be answered: no audio, no μ-law, SRTP only
 * (this gateway carries plain RTP; a PBX in front of it converts), IPv6, or the audio is on hold at port 0.
 */
export function parseSdp(body: string): Sdp | string {
  const lines = body.split(/\r?\n/).filter(Boolean);
  let sessionAddr: string | undefined;
  const media: SdpMedia[] = [];
  const mediaAddr: (string | undefined)[] = [];
  let direction: Sdp['direction'] = 'sendrecv';
  let current = -1;
  for (const l of lines) {
    const c = /^c=IN (IP[46]) (\S+)$/.exec(l);
    if (c) {
      if (c[1] === 'IP6') return 'IPv6 audio is not supported';
      const addr = c[2]!.split('/')[0]!;
      if (current < 0) sessionAddr = addr;
      else mediaAddr[current] = addr;
      continue;
    }
    const m = /^m=(\S+) (\d+) (\S+) ?(.*)$/.exec(l);
    if (m) {
      media.push({ media: m[1]!, port: Number(m[2]), proto: m[3]!, formats: m[4] ? m[4].split(/\s+/) : [] });
      current = media.length - 1;
      continue;
    }
    const a = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(l);
    if (a && (current < 0 || media[current]!.media === 'audio')) direction = a[1] as Sdp['direction'];
  }
  const audioIndex = media.findIndex((m) => m.media === 'audio');
  if (audioIndex < 0) return 'the call has no audio';
  const a = media[audioIndex]!;
  if (!/^RTP\/AVP/i.test(a.proto) || /SAVP/i.test(a.proto)) return 'encrypted audio (SRTP) is not supported here';
  if (!a.formats.includes('0')) return 'the call does not offer G.711 μ-law (PCMU)';
  const address = mediaAddr[audioIndex] ?? sessionAddr;
  if (!address || !isIpv4(address)) return 'the call has no usable audio address';
  if (a.port === 0) return 'the audio is switched off in the offer';
  return { address, port: a.port, media, audioIndex, direction };
}

/** Our answer: the audio line we accept, PCMU only, and every other media line declined with port 0. */
export function buildAnswer(offer: Sdp, ip: string, rtpPort: number, sessionId: string): string {
  const lines = ['v=0', `o=agenthive ${sessionId} ${sessionId} IN IP4 ${ip}`, 's=AgentHive', `c=IN IP4 ${ip}`, 't=0 0'];
  offer.media.forEach((m, i) => {
    if (i === offer.audioIndex) {
      lines.push(`m=audio ${rtpPort} RTP/AVP 0`, 'a=rtpmap:0 PCMU/8000', 'a=ptime:20', `a=${offer.direction === 'sendonly' ? 'recvonly' : offer.direction === 'recvonly' ? 'sendonly' : offer.direction}`);
    } else lines.push(`m=${m.media} 0 ${m.proto} ${m.formats[0] ?? '0'}`);
  });
  return `${lines.join('\r\n')}\r\n`;
}
