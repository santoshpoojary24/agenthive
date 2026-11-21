import { AppError } from '../lib/errors.ts';
import { gapi, googleOAuth } from './google.ts';
import { clip, S, type ActionContext, type ConnectorDef, type InboundEvent } from './types.ts';

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const clean = (s: unknown) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

function emailList(v: unknown): string {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[,;]/);
  const out = list.map((x) => clean(x)).filter(Boolean);
  for (const a of out) if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a.replace(/^.*<(.+)>$/, '$1'))) throw new AppError(400, 'bad_request', `“${a}” is not a valid email address.`);
  return out.join(', ');
}

function buildRaw(opts: { to: string; subject: string; body: string; cc?: string; bcc?: string; inReplyTo?: string; references?: string; from?: string }): string {
  const headers = [
    opts.from ? `From: ${clean(opts.from)}` : '',
    `To: ${opts.to}`,
    opts.cc ? `Cc: ${opts.cc}` : '',
    opts.bcc ? `Bcc: ${opts.bcc}` : '',
    `Subject: ${encodeHeader(clean(opts.subject))}`,
    opts.inReplyTo ? `In-Reply-To: ${clean(opts.inReplyTo)}` : '',
    opts.references ? `References: ${clean(opts.references)}` : '',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ].filter(Boolean);
  const body = Buffer.from(opts.body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return b64url(`${headers.join('\r\n')}\r\n\r\n${body}`);
}

const hdr = (msg: any, name: string): string => (msg?.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value ?? '';

function decodeBody(payload: any): string {
  if (!payload) return '';
  const walk = (p: any, mime: string): string => {
    if (p.mimeType === mime && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString('utf8');
    for (const part of p.parts ?? []) {
      const r = walk(part, mime);
      if (r) return r;
    }
    return '';
  };
  const text = walk(payload, 'text/plain');
  if (text) return text;
  const html = walk(payload, 'text/html');
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

const base = (ctx: Pick<ActionContext, 'endpoints'>) => `${ctx.endpoints.gmail}/gmail/v1/users/me`;

async function summarizeMessage(ctx: ActionContext, id: string) {
  const u = new URL(`${base(ctx)}/messages/${id}`);
  u.searchParams.set('format', 'metadata');
  for (const h of ['From', 'To', 'Subject', 'Date']) u.searchParams.append('metadataHeaders', h);
  const full = await gapi(ctx, u.toString());
  return {
    id,
    threadId: full.threadId,
    from: hdr(full, 'From'),
    to: hdr(full, 'To'),
    subject: hdr(full, 'Subject'),
    date: hdr(full, 'Date'),
    snippet: full.snippet,
    unread: (full.labelIds ?? []).includes('UNREAD'),
    internalDate: Number(full.internalDate ?? 0),
    labels: full.labelIds ?? [],
  };
}

async function send(ctx: ActionContext, raw: string, threadId?: string) {
  const r = await gapi(ctx, `${base(ctx)}/messages/send`, { method: 'POST', json: { raw, ...(threadId ? { threadId } : {}) } });
  return { sent: true, messageId: r.id, threadId: r.threadId };
}

export const gmail: ConnectorDef = {
  key: 'gmail',
  name: 'Gmail',
  category: 'Google Workspace',
  description: 'Read, search, draft and send email from your Gmail account.',
  color: '#EA4335',
  icon: 'Mail',
  oauth: googleOAuth(['https://www.googleapis.com/auth/gmail.modify']),

  triggers: [
    {
      key: 'new_email',
      title: 'New email in inbox',
      description: 'Runs when a new email arrives in your inbox (checked every minute).',
      fields: [
        { name: 'from', description: 'Sender' },
        { name: 'subject', description: 'Subject' },
        { name: 'snippet', description: 'Preview text' },
        { name: 'messageId', description: 'Message id (use with Read email / Reply)' },
        { name: 'threadId', description: 'Thread id' },
      ],
    },
  ],

  actions: [
    {
      key: 'search_emails',
      title: 'Search emails',
      description: 'Search the mailbox using Gmail search syntax (e.g. "is:unread from:ravi subject:invoice newer_than:7d"). Returns sender, subject, date and a preview for each match.',
      risk: 'read',
      params: S.object({ query: S.string('Gmail search query'), limit: S.integer('Max results (1-20)') }, ['query']),
      run: async (ctx, p) => {
        const list = await gapi(ctx, `${base(ctx)}/messages`, { query: { q: String(p.query), maxResults: Math.min(Math.max(Number(p.limit) || 10, 1), 20) } });
        const out = [];
        for (const m of list.messages ?? []) out.push(await summarizeMessage(ctx, m.id));
        return { count: out.length, emails: out.map(({ internalDate, labels, ...rest }) => rest) };
      },
    },
    {
      key: 'read_email',
      title: 'Read an email',
      description: 'Read the full text of one email by message id.',
      risk: 'read',
      params: S.object({ message_id: S.string('Message id from search results') }, ['message_id']),
      run: async (ctx, p) => {
        const m = await gapi(ctx, `${base(ctx)}/messages/${encodeURIComponent(String(p.message_id))}`, { query: { format: 'full' } });
        return {
          id: m.id,
          threadId: m.threadId,
          from: hdr(m, 'From'),
          to: hdr(m, 'To'),
          cc: hdr(m, 'Cc'),
          subject: hdr(m, 'Subject'),
          date: hdr(m, 'Date'),
          body: clip(decodeBody(m.payload), 8000),
        };
      },
    },
    {
      key: 'send_email',
      title: 'Send an email',
      description: 'Send a new plain-text email from this Gmail account.',
      risk: 'external',
      params: S.object(
        { to: S.string('Recipient email address(es), comma separated'), subject: S.string('Subject'), body: S.string('Plain-text body'), cc: S.string('Cc addresses, comma separated'), bcc: S.string('Bcc addresses, comma separated') },
        ['to', 'subject', 'body'],
      ),
      summarize: (p) => `Email to ${clip(p.to, 60)} — “${clip(p.subject, 80)}”: ${clip(p.body, 140)}`,
      run: async (ctx, p) =>
        send(ctx, buildRaw({ to: emailList(p.to), cc: p.cc ? emailList(p.cc) : undefined, bcc: p.bcc ? emailList(p.bcc) : undefined, subject: String(p.subject), body: String(p.body) })),
    },
    {
      key: 'reply_to_email',
      title: 'Reply to an email',
      description: 'Reply in the same thread to an existing email (keeps subject and threading).',
      risk: 'external',
      params: S.object({ message_id: S.string('Message id of the email to reply to'), body: S.string('Plain-text reply') }, ['message_id', 'body']),
      summarize: (p) => `Reply to email ${p.message_id}: ${clip(p.body, 160)}`,
      run: async (ctx, p) => {
        const orig = await gapi(ctx, `${base(ctx)}/messages/${encodeURIComponent(String(p.message_id))}`, { query: { format: 'full' } });
        const replyTo = hdr(orig, 'Reply-To') || hdr(orig, 'From');
        const subj = hdr(orig, 'Subject');
        const msgId = hdr(orig, 'Message-ID') || hdr(orig, 'Message-Id');
        return send(
          ctx,
          buildRaw({
            to: emailList(replyTo),
            subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`,
            body: String(p.body),
            inReplyTo: msgId,
            references: `${hdr(orig, 'References')} ${msgId}`.trim(),
          }),
          orig.threadId,
        );
      },
    },
    {
      key: 'create_draft',
      title: 'Save an email as draft',
      description: 'Create a draft email without sending it, for a human to review.',
      risk: 'write',
      params: S.object({ to: S.string('Recipient email address(es)'), subject: S.string('Subject'), body: S.string('Plain-text body') }, ['to', 'subject', 'body']),
      summarize: (p) => `Draft to ${clip(p.to, 60)} — “${clip(p.subject, 80)}”`,
      run: async (ctx, p) => {
        const r = await gapi(ctx, `${base(ctx)}/drafts`, { method: 'POST', json: { message: { raw: buildRaw({ to: emailList(p.to), subject: String(p.subject), body: String(p.body) }) } } });
        return { drafted: true, draftId: r.id };
      },
    },
    {
      key: 'mark_as_read',
      title: 'Mark an email as read',
      description: 'Remove the unread flag from an email.',
      risk: 'write',
      params: S.object({ message_id: S.string('Message id') }, ['message_id']),
      run: async (ctx, p) => {
        await gapi(ctx, `${base(ctx)}/messages/${encodeURIComponent(String(p.message_id))}/modify`, { method: 'POST', json: { removeLabelIds: ['UNREAD'] } });
        return { ok: true };
      },
    },
  ],

  poll: {
    intervalSec: 60,
    run: async (ctx, cursor) => {
      // Cursor = newest internalDate (ms) we have already seen. First run starts "now" so old mail never floods the team.
      if (!cursor) return { events: [], cursor: String(Date.now()) };
      const since = Number(cursor);
      const list = await gapi(ctx, `${base(ctx)}/messages`, {
        query: { q: `in:inbox -from:me after:${Math.floor(since / 1000)}`, maxResults: 15 },
      });
      const events: InboundEvent[] = [];
      let newest = since;
      for (const m of list.messages ?? []) {
        const s = await summarizeMessage(ctx, m.id);
        if (s.internalDate <= since) continue;
        newest = Math.max(newest, s.internalDate);
        events.push({
          kind: 'new_email',
          externalId: s.id,
          threadId: s.threadId,
          sender: { id: s.from, name: s.from },
          text: `${s.subject}\n${s.snippet}`,
          receivedAt: new Date(s.internalDate).toISOString(),
          payload: { from: s.from, to: s.to, subject: s.subject, snippet: s.snippet, messageId: s.id, threadId: s.threadId },
        });
      }
      events.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      return { events, cursor: String(newest) };
    },
  },
};
