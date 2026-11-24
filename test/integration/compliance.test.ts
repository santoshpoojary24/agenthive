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
    const signupRes = await visitor.post('/api/auth/signup', {
      name: 'Asha Rao',
      email: 'asha-dpdp@example.com',
      password: 'a-very-good-password',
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
    assert.ok(!JSON.stringify(myData.body).includes('password_hash'));
  });
});
