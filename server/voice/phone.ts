import crypto from 'node:crypto';
import { safeEqual } from '../lib/crypto.ts';

export type LineStyle = 'twilio' | 'telnyx';

/** What the self-hosted SIP gateway is told when it asks whether to answer a call (JSON, since it is our own program and not a phone company). */
export type SipReply = { action: 'stream'; url: string; callId: string } | { action: 'reject'; code: 480 | 486; reason: string };

export const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Tells the phone provider to hand the call's audio to our WebSocket, in both directions. */
export function streamTwiml(socketUrl: string, style: LineStyle): string {
  const attrs = style === 'telnyx' ? ' bidirectionalMode="rtp" bidirectionalCodec="PCMU" codec="PCMU"' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${xmlEscape(socketUrl)}"${attrs}/></Connect></Response>`;
}

/** Says one sentence to the caller and hangs up. Used when a call cannot be answered. */
export function sayTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(message)}</Say><Hangup/></Response>`;
}

/** Rings the team's phones together; the first person to press 1 is connected. */
export function dialTwiml(o: { numbers: string[]; whisperUrl: string; actionUrl: string; timeoutSec?: number }): string {
  const nums = o.numbers.map((n) => `<Number url="${xmlEscape(o.whisperUrl)}" method="POST">${xmlEscape(n)}</Number>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="${o.timeoutSec ?? 25}" answerOnBridge="true" action="${xmlEscape(o.actionUrl)}" method="POST">${nums}</Dial></Response>`;
}

/** What the colleague hears before being connected, so they know who is on the line. Pressing 1 accepts (so voicemail never takes the call). */
export function whisperTwiml(sentence: string, acceptUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="dtmf" numDigits="1" timeout="8" action="${xmlEscape(acceptUrl)}" method="POST"><Say>${xmlEscape(`${sentence} Press 1 to take the call.`)}</Say></Gather><Hangup/></Response>`;
}

/** Twilio's request signature: base64 HMAC-SHA1 of the full URL followed by each POST field (sorted by name) as name+value. */
export function twilioSignature(authToken: string, url: string, params: Record<string, unknown>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + String(params[k] ?? ''), url);
  return crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(authToken: string, url: string, params: Record<string, unknown>, header: string | undefined): boolean {
  if (!header) return false;
  return safeEqual(twilioSignature(authToken, url, params), header);
}

/** ws:// or wss:// version of a public http(s) address. */
export const socketBase = (httpBase: string) => httpBase.replace(/\/+$/, '').replace(/^http/i, 'ws');

export const isE164 = (n: string) => /^\+[1-9]\d{7,14}$/.test(n);
