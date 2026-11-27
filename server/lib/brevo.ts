import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Config } from '../config.ts';
import { api, type Fetcher, UpstreamError } from './http.ts';
import type { Logger } from './logger.ts';

export interface BrevoSender {
  email: string;
  name: string;
}

export interface BrevoEmailMessage {
  toEmail: string;
  toName?: string;
  subject: string;
  text: string;
  from?: BrevoSender;
}

export interface SmtpSendOptions {
  host: string;
  port: number;
  login: string;
  password: string;
  fromEmail: string;
  fromName?: string;
  toEmail: string;
  toName?: string;
  subject: string;
  text: string;
  timeoutMs?: number;
  /** Optional TLS upgrader override for unit tests over plain loopback sockets. */
  upgradeSocket?: (socket: net.Socket, host: string) => Promise<net.Socket>;
}

export interface BrevoMcpRpcResult<T = unknown> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: { code?: number; message?: string; data?: unknown };
}

interface SenderCacheEntry {
  sender: BrevoSender;
  expiresAt: number;
}

const SENDER_CACHE_TTL_MS = 5 * 60_000;
const senderCache = new Map<string, SenderCacheEntry>();
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

export function clearBrevoSenderCache(): void {
  senderCache.clear();
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeAddress(value: string): string {
  const email = sanitizeHeader(value);
  if (!SIMPLE_EMAIL_RE.test(email)) throw new Error('Invalid email address for SMTP delivery.');
  return email;
}

function formatMailbox(email: string, name?: string): string {
  const cleanEmail = sanitizeAddress(email);
  const cleanName = name ? sanitizeHeader(name).replace(/[\\"]/g, '\\$&') : '';
  return cleanName ? `"${cleanName}" <${cleanEmail}>` : `<${cleanEmail}>`;
}

function encodeSubject(subject: string): string {
  const clean = sanitizeHeader(subject);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function dotStuffBody(text: string): string {
  return text
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

class SmtpLineReader {
  private buffer = '';
  private lines: string[] = [];
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private ended: Error | null = null;
  private socket: net.Socket | tls.TLSSocket;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  private onData = (chunk: Buffer | string) => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const rawLine = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(rawLine);
      else this.lines.push(rawLine);
    }
  };

  private onError = (err: Error) => {
    this.failAll(err);
  };

  private onClose = () => {
    this.failAll(new Error('SMTP connection closed unexpectedly.'));
  };

  private onTimeout = () => {
    this.failAll(new Error('SMTP connection timed out.'));
  };

  private attach(socket: net.Socket | tls.TLSSocket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.on('timeout', this.onTimeout);
  }

  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    this.socket.off('timeout', this.onTimeout);
  }

  replaceSocket(nextSocket: net.Socket) {
    this.detach();
    this.socket = nextSocket;
    this.buffer = '';
    this.lines = [];
    this.attach(nextSocket);
  }

  private failAll(err: Error) {
    if (this.ended) return;
    this.ended = err;
    while (this.waiters.length) {
      this.waiters.shift()!.reject(err);
    }
  }

  private readLine(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.ended) return Promise.reject(this.ended);
    return new Promise<string>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async readReply(): Promise<{ code: number; message: string }> {
    const collected: string[] = [];
    while (true) {
      const line = await this.readLine();
      collected.push(line);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      if (match[2] === ' ') {
        return { code: Number(match[1]), message: collected.join('\n') };
      }
    }
  }
}

function writeSocket(socket: net.Socket | tls.TLSSocket, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(payload, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function sendSmtpCommand(
  socket: net.Socket | tls.TLSSocket,
  reader: SmtpLineReader,
  command: string,
  expectedCodes: number[],
  redactedLabel?: string,
): Promise<{ code: number; message: string }> {
  await writeSocket(socket, `${command}\r\n`);
  const reply = await reader.readReply();
  if (!expectedCodes.includes(reply.code)) {
    const label = redactedLabel ?? command.split(' ')[0];
    throw new Error(`SMTP ${label} failed (${reply.code}): ${reply.message.split('\n')[0]}`);
  }
  return reply;
}

/** Sends a transactional plain-text email via Brevo SMTP relay (STARTTLS on 587 or implicit TLS on 465). */
export async function sendSmtpEmail(opts: SmtpSendOptions): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const fromEmail = sanitizeAddress(opts.fromEmail);
  const toEmail = sanitizeAddress(opts.toEmail);
  const ehloDomain = sanitizeHeader(fromEmail.split('@')[1] || 'localhost') || 'localhost';

  let socket: net.Socket | tls.TLSSocket = opts.port === 465
    ? tls.connect({ host: opts.host, port: opts.port, servername: opts.host })
    : net.connect({ host: opts.host, port: opts.port });
  socket.setTimeout(timeoutMs);

  const reader = new SmtpLineReader(socket);
  try {
    const greeting = await reader.readReply();
    if (greeting.code !== 220) {
      throw new Error(`SMTP greeting failed (${greeting.code}): ${greeting.message}`);
    }

    await sendSmtpCommand(socket, reader, `EHLO ${ehloDomain}`, [250], 'EHLO');

    if (opts.port !== 465) {
      await sendSmtpCommand(socket, reader, 'STARTTLS', [220], 'STARTTLS');
      reader.detach();
      let upgraded: net.Socket;
      if (opts.upgradeSocket) {
        upgraded = await opts.upgradeSocket(socket, opts.host);
      } else {
        const tlsSocket = tls.connect({ socket, servername: opts.host });
        tlsSocket.setTimeout(timeoutMs);
        await new Promise<void>((resolve, reject) => {
          const onConnect = () => {
            tlsSocket.off('error', onError);
            resolve();
          };
          const onError = (err: Error) => {
            tlsSocket.off('secureConnect', onConnect);
            reject(err);
          };
          tlsSocket.once('secureConnect', onConnect);
          tlsSocket.once('error', onError);
        });
        upgraded = tlsSocket;
      }
      socket = upgraded;
      reader.replaceSocket(upgraded);
      await sendSmtpCommand(socket, reader, `EHLO ${ehloDomain}`, [250], 'EHLO');
    }

    await sendSmtpCommand(socket, reader, 'AUTH LOGIN', [334], 'AUTH LOGIN');
    await sendSmtpCommand(socket, reader, Buffer.from(opts.login, 'utf8').toString('base64'), [334], 'AUTH LOGIN username');
    await sendSmtpCommand(socket, reader, Buffer.from(opts.password, 'utf8').toString('base64'), [235], 'AUTH LOGIN password');

    await sendSmtpCommand(socket, reader, `MAIL FROM:<${fromEmail}>`, [250], 'MAIL FROM');
    await sendSmtpCommand(socket, reader, `RCPT TO:<${toEmail}>`, [250, 251], 'RCPT TO');
    await sendSmtpCommand(socket, reader, 'DATA', [354], 'DATA');

    const headers = [
      `From: ${formatMailbox(fromEmail, opts.fromName)}`,
      `To: ${formatMailbox(toEmail, opts.toName)}`,
      `Subject: ${encodeSubject(opts.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${crypto.randomUUID()}@${ehloDomain}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
    ].join('\r\n');

    const body = dotStuffBody(opts.text);
    await writeSocket(socket, `${headers}\r\n\r\n${body}\r\n.\r\n`);
    const dataReply = await reader.readReply();
    if (dataReply.code !== 250) {
      throw new Error(`SMTP DATA failed (${dataReply.code}): ${dataReply.message.split('\n')[0]}`);
    }

    try {
      await sendSmtpCommand(socket, reader, 'QUIT', [221, 250], 'QUIT');
    } catch {
      /* server may close cleanly right after 250 OK */
    }
  } finally {
    reader.detach();
    socket.destroy();
  }
}

/** Returns explicit sender config or resolves the first active verified sender from Brevo `/v3/senders`. */
export async function resolveBrevoSender(
  config: Config,
  fetcher: Fetcher,
  log?: Logger,
  opts: { throwOnApiError?: boolean } = {},
): Promise<BrevoSender | null> {
  const brevo = config.brevo;
  const senderName = brevo?.senderName?.trim() || 'AgentHive';
  const explicitEmail = brevo?.senderEmail?.trim();
  if (explicitEmail) return { email: explicitEmail, name: senderName };
  if (!brevo?.apiKey) return null;

  const base = config.endpoints.brevoApi.replace(/\/$/, '');
  const cacheKey = `${base}|${brevo.apiKey}`;
  const cached = senderCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { email: cached.sender.email, name: brevo.senderName?.trim() || cached.sender.name };
  }

  try {
    const res = await api<{ senders?: Array<{ email?: string; name?: string; active?: boolean }> }>(
      fetcher,
      `${base}/senders`,
      { headers: { 'api-key': brevo.apiKey }, timeoutMs: 8000 },
    );
    const senders = Array.isArray(res?.senders) ? res.senders : [];
    const active = senders.find((s) => s.active !== false && s.email && SIMPLE_EMAIL_RE.test(s.email.trim()))
      ?? senders.find((s) => s.email && SIMPLE_EMAIL_RE.test(s.email.trim()));
    if (!active?.email) return null;
    const resolved: BrevoSender = {
      email: active.email.trim(),
      name: brevo.senderName?.trim() || active.name?.trim() || 'AgentHive',
    };
    senderCache.set(cacheKey, { sender: resolved, expiresAt: Date.now() + SENDER_CACHE_TTL_MS });
    return resolved;
  } catch (error) {
    log?.warn('failed to resolve Brevo sender from /senders', {
      status: error instanceof UpstreamError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    if (opts.throwOnApiError) throw error;
    return null;
  }
}

export function hasBrevoSmtpFallback(config: Config): boolean {
  const brevo = config.brevo;
  return Boolean(brevo?.smtpKey?.trim() && brevo?.smtpLogin?.trim());
}

/** Sends email via Brevo HTTP `/smtp/email` with automatic SMTP relay fallback when `BREVO_SMTP_KEY` + `BREVO_SMTP_LOGIN` are configured. */
export async function sendBrevoEmail(
  config: Config,
  fetcher: Fetcher,
  message: BrevoEmailMessage,
  log?: Logger,
): Promise<{ transport: 'brevo_api' | 'brevo_smtp' }> {
  const brevo = config.brevo;
  const sender = message.from ?? (await resolveBrevoSender(config, fetcher, log));
  if (!sender) {
    throw new Error('Brevo sender email is not configured and could not be resolved from /v3/senders.');
  }

  const smtpConfigured = hasBrevoSmtpFallback(config);
  const deliverViaSmtp = async () => {
    await sendSmtpEmail({
      host: brevo?.smtpHost?.trim() || 'smtp-relay.brevo.com',
      port: brevo?.smtpPort ?? 587,
      login: brevo!.smtpLogin!.trim(),
      password: brevo!.smtpKey!.trim(),
      fromEmail: sender.email,
      fromName: sender.name,
      toEmail: message.toEmail,
      toName: message.toName,
      subject: message.subject,
      text: message.text,
      timeoutMs: 10_000,
    });
    return { transport: 'brevo_smtp' as const };
  };

  if (brevo?.apiKey) {
    const base = config.endpoints.brevoApi.replace(/\/$/, '');
    try {
      await api(fetcher, `${base}/smtp/email`, {
        json: {
          sender: { name: sender.name, email: sender.email },
          to: [{ email: message.toEmail, ...(message.toName ? { name: message.toName } : {}) }],
          subject: message.subject,
          textContent: message.text,
        },
        headers: { 'api-key': brevo.apiKey },
        timeoutMs: 10_000,
      });
      return { transport: 'brevo_api' };
    } catch (error) {
      if (!smtpConfigured) throw error;
      log?.warn('Brevo REST email failed; falling back to Brevo SMTP relay', {
        status: error instanceof UpstreamError ? error.status : undefined,
      });
      return deliverViaSmtp();
    }
  }

  if (smtpConfigured) return deliverViaSmtp();
  throw new Error('Brevo email credentials are not configured.');
}

/** Sends a JSON-RPC 2.0 request to the hosted Brevo MCP endpoint using `BREVO_MCP_KEY`. */
export async function callBrevoMcp<T = unknown>(
  config: Config,
  fetcher: Fetcher,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<BrevoMcpRpcResult<T>> {
  const mcpKey = config.brevo?.mcpKey?.trim();
  if (!mcpKey) throw new Error('BREVO_MCP_KEY is not configured.');

  const res = await fetcher(config.endpoints.brevoMcp, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mcpKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const raw = await res.text();
  let body: unknown = raw;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith('data:'))
      ?.slice(5)
      .trim();
    if (dataLine) {
      try {
        body = JSON.parse(dataLine);
      } catch {
        body = raw;
      }
    }
  } else {
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = raw;
    }
  }

  if (!res.ok) {
    const errBody = body && typeof body === 'object' ? (body as Record<string, any>) : undefined;
    const msg = errBody?.error_description || errBody?.message || `Brevo MCP returned HTTP ${res.status}`;
    throw new UpstreamError(msg, res.status, body);
  }
  return (body && typeof body === 'object' ? body : {}) as BrevoMcpRpcResult<T>;
}
