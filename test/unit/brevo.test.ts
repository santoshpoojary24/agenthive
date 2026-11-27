import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { decodeBrevoMcpApiKey, loadConfig } from '../../server/config.ts';
import {
  callBrevoMcp,
  clearBrevoSenderCache,
  resolveBrevoSender,
  sendBrevoEmail,
  sendSmtpEmail,
} from '../../server/lib/brevo.ts';
import { SecretBox } from '../../server/lib/crypto.ts';
import { createLogger } from '../../server/lib/logger.ts';
import { openDb } from '../../server/db/index.ts';
import { AccountDeletionService } from '../../server/services/account-deletion.ts';
import { AuditService } from '../../server/services/audit.ts';
import { AuthService } from '../../server/services/auth.ts';
import { AuthOtpService } from '../../server/services/auth-otp.ts';
import { SecurityService } from '../../server/services/security.ts';

function makeTempConfig(env: NodeJS.ProcessEnv = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthive-brevo-test-'));
  const config = loadConfig(
    { NODE_ENV: 'test', DATA_DIR: dataDir, ...env } as NodeJS.ProcessEnv,
    { dataDir, appSecret: 'test-app-secret-that-is-long-enough-123' },
  );
  return {
    config,
    cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }),
  };
}

describe('Brevo config, SMTP relay, sender resolution and MCP', () => {
  afterEach(() => {
    clearBrevoSenderCache();
  });

  it('parses BREVO_API_KEY, BREVO_SMTP_* and decodes BREVO_MCP_KEY fallback', () => {
    const mcpToken = Buffer.from(JSON.stringify({ api_key: 'xkeysib-decoded-from-mcp' }), 'utf8').toString('base64');
    assert.equal(decodeBrevoMcpApiKey(mcpToken), 'xkeysib-decoded-from-mcp');
    assert.equal(decodeBrevoMcpApiKey('not-valid-base64!!!'), undefined);

    const t1 = makeTempConfig({
      BREVO_MCP_KEY: mcpToken,
      BREVO_SMTP_KEY: 'bskl-smtp-secret',
      BREVO_SMTP_LOGIN: '12345@smtp-brevo.com',
      BREVO_SMTP_HOST: 'smtp-relay.brevo.com',
      BREVO_SMTP_PORT: '587',
    });
    try {
      assert.equal(t1.config.brevo?.apiKey, 'xkeysib-decoded-from-mcp');
      assert.equal(t1.config.brevo?.mcpKey, mcpToken);
      assert.equal(t1.config.brevo?.smtpKey, 'bskl-smtp-secret');
      assert.equal(t1.config.brevo?.smtpLogin, '12345@smtp-brevo.com');
      assert.equal(t1.config.brevo?.smtpHost, 'smtp-relay.brevo.com');
      assert.equal(t1.config.brevo?.smtpPort, 587);
      assert.equal(t1.config.endpoints.brevoMcp, 'https://mcp.brevo.com/v1/brevo/mcp');
    } finally {
      t1.cleanup();
    }

    const t2 = makeTempConfig({
      BREVO_API_KEY: 'xkeysib-explicit',
      BREVO_MCP_KEY: mcpToken,
    });
    try {
      assert.equal(t2.config.brevo?.apiKey, 'xkeysib-explicit');
    } finally {
      t2.cleanup();
    }
  });

  it('auto-resolves active verified sender from /v3/senders when BREVO_SENDER_EMAIL is unset', async () => {
    let senderCalls = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/v3/senders' && req.method === 'GET') {
        senderCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          senders: [
            { email: 'inactive@example.com', name: 'Old', active: false },
            { email: 'verified@example.com', name: 'Verified Sender', active: true },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const t = makeTempConfig({ BREVO_API_KEY: 'xkeysib-test' });
    t.config.endpoints.brevoApi = `http://127.0.0.1:${port}/v3`;
    t.config.brevo!.senderName = 'AgentHive Custom';

    try {
      const first = await resolveBrevoSender(t.config, fetch);
      const second = await resolveBrevoSender(t.config, fetch);
      assert.deepEqual(first, { email: 'verified@example.com', name: 'AgentHive Custom' });
      assert.deepEqual(second, { email: 'verified@example.com', name: 'AgentHive Custom' });
      assert.equal(senderCalls, 1, 'sender lookup is cached per API key and endpoint');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      t.cleanup();
    }
  });

  it('delivers transactional email over SMTP relay with STARTTLS upgrade and dot-stuffing', async () => {
    const transcript: string[] = [];
    let bodyReceived = '';
    const smtpServer = net.createServer((socket) => {
      let buffer = '';
      let authStep = 0;
      let inData = false;
      socket.write('220 smtp-relay.brevo.com ESMTP Ready\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (buffer.includes('\r\n')) {
          if (inData) {
            const endIdx = buffer.indexOf('\r\n.\r\n');
            if (endIdx === -1) return;
            bodyReceived = buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            inData = false;
            socket.write('250 2.0.0 Ok: queued\r\n');
            continue;
          }
          const idx = buffer.indexOf('\r\n');
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          transcript.push(line);
          if (line.startsWith('EHLO ')) {
            socket.write('250-smtp-relay.brevo.com\r\n250 AUTH LOGIN\r\n');
          } else if (line === 'STARTTLS') {
            socket.write('220 Ready to start TLS\r\n');
          } else if (line === 'AUTH LOGIN') {
            authStep = 1;
            socket.write('334 VXNlcm5hbWU6\r\n');
          } else if (authStep === 1) {
            authStep = 2;
            assert.equal(Buffer.from(line, 'base64').toString('utf8'), '99999@smtp-brevo.com');
            socket.write('334 UGFzc3dvcmQ6\r\n');
          } else if (authStep === 2) {
            authStep = 0;
            assert.equal(Buffer.from(line, 'base64').toString('utf8'), 'smtp-secret-key');
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else if (line.startsWith('MAIL FROM:')) {
            socket.write('250 Ok\r\n');
          } else if (line.startsWith('RCPT TO:')) {
            socket.write('250 Ok\r\n');
          } else if (line === 'DATA') {
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (line === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          }
        }
      });
    });

    await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
    const port = (smtpServer.address() as net.AddressInfo).port;
    try {
      await sendSmtpEmail({
        host: '127.0.0.1',
        port,
        login: '99999@smtp-brevo.com',
        password: 'smtp-secret-key',
        fromEmail: 'auth@example.com',
        fromName: 'AgentHive',
        toEmail: 'user@example.com',
        subject: 'Verification Code',
        text: 'Hello\n.leading dot line\nCode: 123456',
        upgradeSocket: async (sock) => sock,
      });

      assert.ok(transcript.includes('STARTTLS'));
      assert.ok(transcript.includes('AUTH LOGIN'));
      assert.ok(transcript.includes('MAIL FROM:<auth@example.com>'));
      assert.ok(transcript.includes('RCPT TO:<user@example.com>'));
      assert.match(bodyReceived, /Subject: Verification Code/);
      assert.match(bodyReceived, /\r\n\.\.leading dot line\r\n/);

      await assert.rejects(
        () => sendSmtpEmail({
          host: '127.0.0.1',
          port,
          login: 'x',
          password: 'y',
          fromEmail: 'bad\r\n@example.com',
          toEmail: 'user@example.com',
          subject: 'Hi',
          text: 'Body',
        }),
        /Invalid email address/,
      );
    } finally {
      await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    }
  });

  it('calls sendBrevoEmail via REST and falls through safely when SMTP login is unset', async () => {
    let failRest = false;
    let restPayloads: any[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v3/smtp/email' && req.method === 'POST') {
          if (failRest) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ message: 'temporarily unavailable' }));
            return;
          }
          restPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ messageId: 'm-direct' }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const t = makeTempConfig({
      BREVO_API_KEY: 'xkeysib-test',
      BREVO_SMTP_KEY: 'bskl-only',
      BREVO_SENDER_EMAIL: 'sender@example.com',
    });
    t.config.endpoints.brevoApi = `http://127.0.0.1:${port}/v3`;

    try {
      const sent = await sendBrevoEmail(t.config, fetch, {
        toEmail: 'bob@example.com',
        subject: 'Hello Bob',
        text: 'Message body',
      });
      assert.equal(sent.transport, 'brevo_api');
      assert.equal(restPayloads[0]?.sender?.email, 'sender@example.com');

      failRest = true;
      await assert.rejects(
        () => sendBrevoEmail(t.config, fetch, { toEmail: 'bob@example.com', subject: 'Hello', text: 'Body' }),
        /temporarily unavailable/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      t.cleanup();
    }
  });

  it('calls hosted Brevo MCP endpoint with Bearer token and parses JSON / SSE replies', async () => {
    const server = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, 'Bearer test-mcp-token');
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'brevo' } } })}\n\n`);
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error_description: 'IP not authorized' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const t = makeTempConfig({ BREVO_MCP_KEY: 'test-mcp-token' });
    t.config.endpoints.brevoMcp = `http://127.0.0.1:${port}/mcp`;

    try {
      const ok = await callBrevoMcp<{ serverInfo: { name: string } }>(t.config, fetch, 'initialize');
      assert.equal(ok.result?.serverInfo.name, 'brevo');
      await assert.rejects(() => callBrevoMcp(t.config, fetch, 'tools/list'), /IP not authorized/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      t.cleanup();
    }
  });

  it('supports AuthOtpService sender auto-discovery and AccountDeletionService Brevo fallback', async () => {
    let sentEmailBody: any = null;
    let smsCalls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (req.url === '/v3/senders' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ senders: [{ email: 'noreply@example.com', name: 'AgentHive', active: true }] }));
          return;
        }
        if (req.url === '/v3/smtp/email' && req.method === 'POST') {
          sentEmailBody = JSON.parse(raw);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ messageId: 'm1' }));
          return;
        }
        if (req.url === '/v3/transactionalSMS/send' && req.method === 'POST') {
          smsCalls += 1;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'SMS should not be called in email-only mode' }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const t = makeTempConfig({ BREVO_API_KEY: 'xkeysib-test' });
    t.config.endpoints.brevoApi = `http://127.0.0.1:${port}/v3`;
    const db = openDb(t.config.dbPath);
    const log = createLogger({ silent: true });

    try {
      const otpService = new AuthOtpService(db, t.config, fetch, log);
      const receipt = await otpService.issue({ purpose: 'signup', email: 'alice@example.com' });
      assert.ok(receipt.challengeId.startsWith('otp_'));
      assert.equal(receipt.channel, 'email');
      assert.equal(smsCalls, 0);
      assert.equal(sentEmailBody?.sender?.email, 'noreply@example.com');
      const code = String(sentEmailBody?.textContent ?? '').match(/\b\d{6}\b/)?.[0];
      assert.ok(code);
      otpService.verify({ challengeId: receipt.challengeId, purpose: 'signup', email: 'alice@example.com', emailCode: code! });

      const audit = new AuditService(db);
      const box = new SecretBox(t.config.appSecret);
      const auth = new AuthService(db, t.config, audit);
      const security = new SecurityService(db, t.config, box, audit, auth);
      const user = await auth.signup({
        name: 'Alice',
        email: 'alice@example.com',
        phone: '+919876543210',
        password: 'a-very-good-password',
      });
      const fakeWorkspaces = {
        async remove() {},
      } as any;
      const deletionService = new AccountDeletionService(db, t.config, box, audit, security, fakeWorkspaces, fetch, log);
      const del = await deletionService.deleteAccount({
        userId: user.id,
        sessionId: 'ses_test',
        confirmEmail: 'alice@example.com',
        password: 'a-very-good-password',
      });
      assert.equal(del.emailConfirmation.status, 'sent');
      assert.equal(del.emailConfirmation.provider, 'brevo');
      assert.equal(sentEmailBody?.to?.[0]?.email, 'alice@example.com');
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      t.cleanup();
    }
  });
});
