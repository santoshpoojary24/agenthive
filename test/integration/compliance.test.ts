import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';

describe('India DPDP compliance, cookies and timestamped consent ledger', () => {
  let h: Harness;

  before(async () => {
    h = await createHarness();
  });
  after(async () => h.close());

  it('exposes DPDP legal info, cookie inventory, SHA-256 policy hash and Grievance Officer details', async () => {
    const c = h.client();
    const res = await c.get('/api/legal/info');
    assert.equal(res.status, 200);
    assert.ok(res.body.noticeVersion);
    assert.match(res.body.policyHash, /^[a-f0-9]{64}$/);
    assert.ok(Array.isArray(res.body.purposes));
    assert.equal(res.body.purposes.length, 5);
    assert.ok(res.body.purposes.some((p: any) => p.key === 'essential' && p.required === true && p.titleHi));
    assert.ok(res.body.cookies.some((k: any) => k.name.includes('ah_session')));
    assert.match(res.body.india.governingLaw, /Digital Personal Data Protection Act, 2023/i);
    assert.equal(res.body.india.childAgeThreshold, 18);
    assert.ok(res.body.entity.grievanceOfficerEmail);
  });

  it('records timestamped consent receipts for anonymous visitors, links them on signup, and enforces withdrawal', async () => {
    const visitor: Client = h.client();

    // Initially no consent recorded
    const init = await visitor.get('/api/consent');
    assert.equal(init.status, 200);
    assert.equal(init.body.hasConsented, false);
    assert.equal(init.body.needsUpdate, true);
    assert.equal(init.body.purposes.preferences, false);

    // Anonymous visitor accepts custom preferences (essential forced true even if passed false)
    const saved = await visitor.post('/api/consent', {
      action: 'update',
      purposes: { essential: false, preferences: true, analytics: true, ai_processing: false, communications: false },
      source: 'cookies_page',
      language: 'hi',
    });
    assert.equal(saved.status, 201);
    assert.ok(saved.body.receipt.receiptId.startsWith('cns_'));
    assert.ok(saved.body.receipt.timestampUtc);
    assert.match(saved.body.receipt.timestampIst, /IST$/);
    assert.equal(saved.body.receipt.language, 'hi');
    assert.equal(saved.body.purposes.essential, true);
    assert.equal(saved.body.purposes.preferences, true);
    assert.equal(saved.body.purposes.ai_processing, false);
    assert.ok(visitor.jar.has('ah_visitor'), 'visitor receipt cookie is issued');

    // Verify receipt lookup works for this visitor and is blocked for another visitor
    const receiptCheck = await visitor.get(`/api/consent/receipt/${saved.body.receipt.receiptId}`);
    assert.equal(receiptCheck.status, 200);
    assert.equal(receiptCheck.body.receipt.receiptId, saved.body.receipt.receiptId);

    const stranger = h.client();
    const denied = await stranger.get(`/api/consent/receipt/${saved.body.receipt.receiptId}`);
    assert.equal(denied.status, 404);

    // Visitor signs up with explicit DPDP consentAccepted=true -> pre-signup record is linked AND signup consent recorded
    const phone = '+15555552222';
    const otp = await h.signupOtp(visitor, 'asha-dpdp@example.com', phone);
    const signupRes = await visitor.post('/api/auth/signup', {
      name: 'Asha Rao',
      email: 'asha-dpdp@example.com',
      phone,
      password: 'a-very-good-password',
      ...otp,
      consentAccepted: true,
      consentLanguage: 'en',
    });
    assert.equal(signupRes.status, 201);

    const stateAfterSignup = await visitor.get('/api/consent');
    assert.equal(stateAfterSignup.status, 200);
    assert.equal(stateAfterSignup.body.history.length, 2);
    assert.equal(stateAfterSignup.body.history[0].source, 'signup');
    assert.equal(stateAfterSignup.body.history[0].userId, signupRes.body.user.id);
    assert.equal(stateAfterSignup.body.history[1].userId, signupRes.body.user.id);

    // Withdraw non-essential consent -> appends immutable 'withdraw' timestamped entry & clears non-essential
    const withdrawn = await visitor.post('/api/consent/withdraw', { source: 'consent_page', language: 'en' });
    assert.equal(withdrawn.status, 201);
    assert.equal(withdrawn.body.receipt.action, 'withdraw');
    assert.equal(withdrawn.body.purposes.essential, true);
    assert.equal(withdrawn.body.purposes.preferences, false);
    assert.equal(withdrawn.body.purposes.ai_processing, false);
    assert.equal(withdrawn.body.history.length, 3);
  });

  it('supports DPDP Section 11 data export, Section 12-14 rights requests, and Section 13 grievance redressal', async () => {
    const { client, user } = await h.signup('dpdp-rights@example.com', 'Rohan Verma');

    // Submit DPDP erasure & nomination rights requests
    const req1 = await client.post('/api/consent/requests', {
      requestType: 'nomination',
      details: 'Nominate Priya Verma (priya@example.com) under Section 14.',
    });
    assert.equal(req1.status, 201);
    assert.ok(req1.body.request.id.startsWith('dpr_'));
    assert.match(req1.body.request.createdAtIst, /IST$/);

    const listReq = await client.get('/api/consent/requests');
    assert.equal(listReq.status, 200);
    assert.equal(listReq.body.requests.length, 1);

    // Submit grievance ticket (Sec 13 / IT Rules 2021)
    const grv = await client.post('/api/legal/grievances', {
      name: user.name,
      email: user.email,
      category: 'erasure_delay',
      description: 'Testing DPDP grievance acknowledgement and SLA deadline tracking.',
    });
    assert.equal(grv.status, 201);
    assert.ok(grv.body.ticket.id.startsWith('grv_'));
    assert.equal(grv.body.ticket.status, 'acknowledged');
    assert.match(grv.body.ticket.dueAtIst, /IST$/);

    const listGrv = await client.get('/api/consent/grievances');
    assert.equal(listGrv.status, 200);
    assert.equal(listGrv.body.grievances.length, 1);

    // Download personal data summary (Sec 11)
    const myData = await client.get('/api/consent/my-data');
    assert.equal(myData.status, 200);
    assert.equal(myData.body.dataPrincipal.email, 'dpdp-rights@example.com');
    assert.equal(myData.body.rightsRequests.length, 1);
    assert.equal(myData.body.grievances.length, 1);
    assert.ok(Array.isArray(myData.body.dataLocations?.databaseTablesHoldingUserData));
    assert.ok(!JSON.stringify(myData.body).includes('password_hash'));
  });

  it('supports content takedown grievances, retention pruning, complete data export, and verified account deletion across all tables', async () => {
    let emailPayload: any = null;
    const { createServer } = await import('node:http');
    const mailServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          emailPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'em_test_1' }));
      });
    });
    await new Promise<void>((r) => mailServer.listen(0, '127.0.0.1', () => r()));
    const mailPort = (mailServer.address() as any).port;

    const h2 = await createHarness({
      overrides: {
        email: { resendApiKey: 're_test_key', from: 'privacy@example.com' },
        endpoints: { resendApi: `http://127.0.0.1:${mailPort}` } as any,
      },
    });
    try {
      const ws = await h2.workspace({ email: 'delete-owner@example.com', name: 'Delete Owner' });
      const { client, user, wid } = ws;

      // Sign up sets granular consent; cookie banner stays pending until user acts on banner/cookies page
      const freshVisitor = h2.client();
      const phone = '+15555552223';
      const otp = await h2.signupOtp(freshVisitor, 'granular@example.com', phone);
      await freshVisitor.post('/api/auth/signup', {
        name: 'Granular User',
        email: 'granular@example.com',
        phone,
        password: 'a-very-good-password',
        ...otp,
        consentAccepted: true,
        consentPurposes: { preferences: false, analytics: false, ai_processing: false, communications: false },
      });
      const consentBeforeBanner = await freshVisitor.get('/api/consent');
      assert.equal(consentBeforeBanner.body.needsCookieBanner, true);
      assert.equal(consentBeforeBanner.body.purposes.preferences, false);

      // Content takedown grievance category works
      const td = await client.post('/api/legal/grievances', {
        name: user.name,
        email: user.email,
        category: 'content_takedown',
        description: 'Copyright takedown request under IT Rules 2021 for test media.',
      });
      assert.equal(td.status, 201);

      // Populate diverse user-scoped tables + media blob + engineer session + assistant + phone link + editor token
      const agentId = (await client.post(ws.w('/agents'), { name: 'Helper', title: 'Support' })).body.agent.id;
      await h2.svc.media.put(wid, Buffer.from('test-video-bytes'), 'video/mp4', { kind: 'video', label: 'temp' });
      h2.svc.db.run(
        'INSERT INTO assistant_conversations (id, workspace_id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        'asc_del1', wid, user.id, 'My Assistant Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
      );
      h2.svc.db.run(
        'INSERT INTO engineer_sessions (id, workspace_id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        'eng_del1', wid, user.id, 'My Code Build', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
      );
      h2.svc.db.run(
        'INSERT INTO chat_messages (id, workspace_id, agent_id, user_id, role, text, created_at) VALUES (?,?,?,?,?,?,?)',
        'msg_del1', wid, agentId, user.id, 'user', 'Hello agent', '2026-01-01T00:00:00Z',
      );
      h2.svc.db.run(
        'INSERT INTO notifications (id, workspace_id, user_id, kind, title, body, created_at) VALUES (?,?,?,?,?,?,?)',
        'ntf_del1', wid, user.id, 'system', 'Alert', 'Personal notification', '2026-01-01T00:00:00Z',
      );

      // Export covers the newly expanded sections
      const exported = await client.get('/api/consent/my-data');
      assert.equal(exported.status, 200);
      assert.equal(exported.body.assistantConversations.length, 1);
      assert.equal(exported.body.engineerSessions.length, 1);
      assert.equal(exported.body.agentChatMessages.length, 1);
      assert.equal(exported.body.notifications.length, 1);

      // Wrong password must refuse account deletion
      const badDel = await client.post('/api/auth/account/delete', {
        confirmEmail: user.email,
        password: 'wrong-password',
      });
      assert.equal(badDel.status, 400);

      // Shared workspace guard: invite another member -> sole owner cannot delete until transferring ownership
      const member = await h2.signup('teammate@example.com', 'Team Mate');
      const inv = await client.post(ws.w('/invites'), { email: 'teammate@example.com', role: 'member' });
      await member.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`);
      const blocked = await client.post('/api/auth/account/delete', {
        confirmEmail: user.email,
        password: 'a-very-good-password',
      });
      assert.equal(blocked.status, 409);

      // Delete teammate on their own (non-owner) -> cleans teammate user & nulls/deletes personal data, leaves shared ws intact
      const mateDel = await member.client.post('/api/auth/account/delete', {
        confirmEmail: 'teammate@example.com',
        password: 'a-very-good-password',
      });
      assert.equal(mateDel.status, 200);
      assert.equal(mateDel.body.deleted, true);
      assert.equal(h2.svc.db.get('SELECT 1 FROM users WHERE id = ?', member.user.id), undefined);
      assert.ok(h2.svc.db.get('SELECT 1 FROM workspaces WHERE id = ?', wid), 'shared workspace stays');

      // Now delete sole owner -> workspace + media + all direct user tables wiped + confirmation email sent!
      const ownerDel = await client.call('DELETE', '/api/auth/account', {
        confirmEmail: user.email,
        password: 'a-very-good-password',
      });
      assert.equal(ownerDel.status, 200, JSON.stringify(ownerDel.body));
      assert.equal(ownerDel.body.deleted, true);
      assert.equal(ownerDel.body.deletedWorkspaces.length, 1);
      assert.equal(ownerDel.body.emailConfirmation.status, 'sent');
      assert.equal(emailPayload?.to?.[0], 'delete-owner@example.com');
      assert.equal(h2.svc.db.get('SELECT 1 FROM users WHERE id = ?', user.id), undefined);
      assert.equal(h2.svc.db.get('SELECT 1 FROM workspaces WHERE id = ?', wid), undefined);
      assert.equal(h2.svc.db.get('SELECT 1 FROM chat_messages WHERE user_id = ?', user.id), undefined);
      assert.equal(h2.svc.db.get('SELECT 1 FROM notifications WHERE user_id = ?', user.id), undefined);
      assert.equal(h2.svc.db.get('SELECT 1 FROM grievance_tickets WHERE user_id = ?', user.id), undefined);
      assert.equal(h2.svc.db.get('SELECT 1 FROM media_files WHERE workspace_id = ?', wid), undefined);
      assert.equal((await client.get('/api/auth/me')).body.user, null, 'session invalidated');

      // Verify anonymized deletion audit event contains zero email PII
      const auditRow = h2.svc.db.get<{ detail_json: string; target_id: string }>(`SELECT target_id, detail_json FROM audit_log WHERE action = 'user.account_deleted' ORDER BY id DESC LIMIT 1`);
      assert.ok(auditRow);
      assert.ok(!auditRow!.detail_json.includes('delete-owner@example.com'));

      // Verify retention pruning in scheduler.runHousekeeping()
      const oldIso = '2024-01-01T00:00:00.000Z';
      h2.svc.db.run(
        `INSERT INTO consent_records (id, visitor_id, user_id, notice_version, policy_hash, action, purposes_json, source, language, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        'cns_old_anon', 'vis_old', null, 'v0', 'h', 'reject_non_essential', '{}', 'banner', 'en', oldIso,
      );
      h2.svc.scheduler.runHousekeeping();
      assert.equal(h2.svc.db.get('SELECT 1 FROM consent_records WHERE id = ?', 'cns_old_anon'), undefined, 'old unlinked consent pruned');
    } finally {
      await h2.close();
      await new Promise<void>((r) => mailServer.close(() => r()));
    }
  });
});
