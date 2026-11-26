import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { hmacSha256Hex, newId, safeEqual } from '../lib/crypto.ts';
import { AppError, badRequest, notFound } from '../lib/errors.ts';
import type { Fetcher } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import type { Actor, AuditService } from './audit.ts';
import type { NotificationService } from './notifications.ts';
import type { PlatformSettings } from './settings.ts';
import type { CreditEvent, UsageService } from './usage.ts';

export interface CreditOrderRow {
  id: string;
  workspace_id: string;
  user_id: string;
  provider: string;
  provider_order_id: string;
  provider_payment_id: string | null;
  payment_link_id: string | null;
  mode: string;
  amount_inr: number;
  amount_paise: number;
  amount_usd: number;
  fx_rate: number;
  currency: string;
  status: string;
  method: string | null;
  signature_verified: number;
  checkout_url: string | null;
  raw_json: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface CreditTransactionRow {
  id: string;
  workspace_id: string;
  order_id: string | null;
  kind: string;
  amount_usd: number;
  balance_after_usd: number;
  description: string;
  provider: string | null;
  model: string | null;
  purpose: string | null;
  actor_user_id: string | null;
  created_at: string;
}

const round6 = (n: number) => Math.max(0, Math.round(n * 1_000_000) / 1_000_000);
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export class BillingService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly settings: PlatformSettings,
    private readonly audit: AuditService,
    private readonly usage: UsageService,
    private readonly notifications: NotificationService,
    private readonly fetcher: Fetcher,
    private readonly log: Logger,
  ) {}

  private razorpayCredentials() {
    const keyId = this.settings.get('razorpay.key_id')?.trim() || this.config.platform['razorpay.key_id']?.trim() || undefined;
    const keySecret = this.settings.get('razorpay.key_secret')?.trim() || this.config.platform['razorpay.key_secret']?.trim() || undefined;
    const webhookSecret =
      this.settings.get('razorpay.webhook_secret')?.trim() || this.config.platform['razorpay.webhook_secret']?.trim() || undefined;
    if (keyId && keyId.startsWith('rzp_live_')) {
      throw badRequest('Razorpay Live keys are disabled. Configure a Razorpay Test Mode key (rzp_test_...) so no real money is charged.');
    }
    const testKeyOk = Boolean(keyId && /^rzp_test_/.test(keyId) && keySecret);
    return { keyId, keySecret, webhookSecret, liveApiReady: testKeyOk };
  }

  private sandboxToken(orderId: string, providerOrderId: string): string {
    return hmacSha256Hex(this.config.appSecret, `rzp-sandbox:${orderId}:${providerOrderId}`);
  }

  private async rzpFetch<T = any>(path: string, creds: { keyId: string; keySecret: string }, init?: { method?: string; body?: unknown }): Promise<T> {
    const base = this.config.endpoints.razorpayApi.replace(/\/$/, '');
    const auth = Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64');
    const res = await this.fetcher(`${base}${path}`, {
      method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* handled below */
    }
    if (!res.ok) {
      const msg = json?.error?.description || json?.error?.reason || json?.message || `Razorpay API returned HTTP ${res.status}`;
      throw new AppError(502, 'razorpay_error', String(msg));
    }
    return json as T;
  }

  summary(workspaceId: string) {
    const state = this.usage.creditState(workspaceId);
    let keyIdPreview = 'rzp_test_sandbox';
    let razorpayConfigured = false;
    let webhookConfigured = false;
    let liveKeyBlocked = false;
    try {
      const creds = this.razorpayCredentials();
      razorpayConfigured = creds.liveApiReady;
      webhookConfigured = Boolean(creds.webhookSecret);
      if (creds.keyId) keyIdPreview = creds.keyId;
    } catch {
      liveKeyBlocked = true;
    }

    const transactions = this.db
      .all<CreditTransactionRow>(
        'SELECT * FROM credit_transactions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 30',
        workspaceId,
      )
      .map((t) => ({
        id: t.id,
        orderId: t.order_id,
        kind: t.kind,
        amountUsd: t.amount_usd,
        balanceAfterUsd: t.balance_after_usd,
        description: t.description,
        provider: t.provider,
        model: t.model,
        purpose: t.purpose,
        createdAt: t.created_at,
      }));

    const orders = this.db
      .all<CreditOrderRow>('SELECT * FROM credit_orders WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 15', workspaceId)
      .map((o) => ({
        id: o.id,
        providerOrderId: o.provider_order_id,
        providerPaymentId: o.provider_payment_id,
        mode: o.mode,
        amountInr: o.amount_inr,
        amountPaise: o.amount_paise,
        amountUsd: o.amount_usd,
        currency: o.currency,
        status: o.status,
        method: o.method,
        checkoutUrl: o.checkout_url,
        createdAt: o.created_at,
        paidAt: o.paid_at,
      }));

    return {
      ...state,
      razorpayConfigured,
      razorpayMode: razorpayConfigured ? ('razorpay_test' as const) : ('sandbox_test' as const),
      testModeOnly: true,
      liveKeyBlocked,
      keyIdPreview,
      webhookConfigured,
      transactions,
      orders,
    };
  }

  async createRazorpayOrder(
    workspaceId: string,
    userId: string,
    input: { amountInr: number; fxRatePerUsd?: number },
    actor: Actor,
  ) {
    const amountInr = Math.round(Number(input.amountInr) * 100) / 100;
    if (!Number.isFinite(amountInr) || amountInr < 10 || amountInr > 100_000) {
      throw badRequest('Enter a top-up amount between ₹10 and ₹1,00,000.');
    }
    const fxRate =
      typeof input.fxRatePerUsd === 'number' && Number.isFinite(input.fxRatePerUsd) && input.fxRatePerUsd > 0 && input.fxRatePerUsd < 100_000
        ? input.fxRatePerUsd
        : 90;
    const amountPaise = Math.round(amountInr * 100);
    const amountUsd = Math.max(0.01, round4(amountInr / fxRate));

    const creds = this.razorpayCredentials();
    const orderId = newId('ord');
    const createdAt = nowIso();

    let providerOrderId = `order_test_${newId('rzp', 12)}`;
    let paymentLinkId: string | null = null;
    let checkoutUrl: string | null = null;
    let mode: 'razorpay_test' | 'sandbox_test' = 'sandbox_test';
    let rawJson: string | null = null;

    if (creds.liveApiReady && creds.keyId && creds.keySecret) {
      const apiOrder = await this.rzpFetch<any>(
        '/v1/orders',
        { keyId: creds.keyId, keySecret: creds.keySecret },
        {
          method: 'POST',
          body: {
            amount: amountPaise,
            currency: 'INR',
            receipt: orderId,
            notes: { workspaceId, userId, amountUsd: String(amountUsd), env: 'test_mode' },
          },
        },
      );
      if (!apiOrder?.id) throw new AppError(502, 'razorpay_error', 'Razorpay did not return a test order ID.');
      providerOrderId = String(apiOrder.id);
      mode = 'razorpay_test';
      rawJson = JSON.stringify(apiOrder);

      // Best-effort hosted payment link for users clicking external Razorpay Test Checkout (CSP keeps script-src 'self').
      try {
        const link = await this.rzpFetch<any>(
          '/v1/payment_links',
          { keyId: creds.keyId, keySecret: creds.keySecret },
          {
            method: 'POST',
            body: {
              amount: amountPaise,
              currency: 'INR',
              description: `AgentHive AI Credits (${orderId})`,
              reference_id: orderId,
              notes: { workspaceId, orderId, providerOrderId },
            },
          },
        );
        if (link?.id) paymentLinkId = String(link.id);
        if (link?.short_url) checkoutUrl = String(link.short_url);
      } catch (e) {
        this.log.debug('razorpay payment link optional fallback', { error: e instanceof Error ? e.message : String(e) });
      }
    }

    this.db.run(
      `INSERT INTO credit_orders (
        id, workspace_id, user_id, provider, provider_order_id, payment_link_id,
        mode, amount_inr, amount_paise, amount_usd, fx_rate, currency, status, checkout_url, raw_json, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      orderId,
      workspaceId,
      userId,
      'razorpay',
      providerOrderId,
      paymentLinkId,
      mode,
      amountInr,
      amountPaise,
      amountUsd,
      fxRate,
      'INR',
      'created',
      checkoutUrl,
      rawJson,
      createdAt,
    );

    this.audit.log({
      workspaceId,
      actor,
      action: 'billing.order_created',
      target: { type: 'credit_order', id: orderId },
      detail: { providerOrderId, amountInr, amountUsd, mode },
    });

    return {
      orderId,
      providerOrderId,
      paymentLinkId,
      checkoutUrl,
      keyId: creds.keyId ?? 'rzp_test_sandbox',
      mode,
      testModeOnly: true,
      amountInr,
      amountPaise,
      amountUsd,
      fxRate,
      currency: 'INR',
      // Used strictly in built-in Razorpay Test Mode Simulator when live Razorpay keys aren't configured or for sandbox checkout.
      testCheckoutToken: this.sandboxToken(orderId, providerOrderId),
    };
  }

  async verifyRazorpayPayment(
    workspaceId: string,
    actor: Actor,
    input: {
      orderId: string;
      providerPaymentId?: string;
      razorpaySignature?: string;
      testCheckoutToken?: string;
      method?: string;
      simulateFailure?: boolean;
      failureReason?: string;
    },
  ) {
    const order = this.db.get<CreditOrderRow>('SELECT * FROM credit_orders WHERE id = ? AND workspace_id = ?', input.orderId, workspaceId);
    if (!order) throw notFound('Payment order');

    if (input.simulateFailure) {
      if (order.status === 'created') {
        this.db.run(`UPDATE credit_orders SET status = 'failed', method = ? WHERE id = ? AND status = 'created'`, input.method ?? 'test_card', order.id);
      }
      throw badRequest(input.failureReason?.trim() || 'Test payment declined by Razorpay test gateway. No credits were added.');
    }

    if (order.status === 'paid') {
      return {
        ok: true,
        alreadyPaid: true,
        order: { id: order.id, providerOrderId: order.provider_order_id, amountInr: order.amount_inr, amountUsd: order.amount_usd, status: order.status },
        ...this.usage.creditState(workspaceId),
      };
    }

    const creds = this.razorpayCredentials();
    let paymentId = input.providerPaymentId?.trim() || `pay_test_${newId('rzp', 12)}`;
    const method = input.method?.trim() || 'razorpay_test';

    if (input.razorpaySignature) {
      if (!creds.keySecret) throw badRequest('Razorpay Test Key Secret is not configured to verify signatures.');
      if (!input.providerPaymentId?.trim()) throw badRequest('Razorpay payment ID is required for signature verification.');
      const expected = hmacSha256Hex(creds.keySecret, `${order.provider_order_id}|${paymentId}`);
      if (!safeEqual(expected, input.razorpaySignature.trim())) {
        throw new AppError(400, 'invalid_signature', 'Razorpay signature verification failed.');
      }
    } else if (input.testCheckoutToken && order.mode === 'sandbox_test') {
      const expected = this.sandboxToken(order.id, order.provider_order_id);
      if (!safeEqual(expected, input.testCheckoutToken.trim())) {
        throw new AppError(400, 'invalid_signature', 'Invalid Razorpay test checkout token.');
      }
    } else if (order.mode === 'razorpay_test' && creds.liveApiReady && creds.keyId && creds.keySecret) {
      // Allow verifying a hosted Payment Link or Test Order directly via Razorpay API,
      // OR verified sandbox test simulator when customer didn't complete external hosted link yet.
      let apiVerified = false;
      if (order.payment_link_id) {
        const link = await this.rzpFetch<any>(`/v1/payment_links/${encodeURIComponent(order.payment_link_id)}`, {
          keyId: creds.keyId,
          keySecret: creds.keySecret,
        });
        if (link?.status === 'paid') {
          apiVerified = true;
          paymentId = String(link?.payments?.[0]?.payment_id ?? paymentId);
        }
      }
      if (!apiVerified) {
        const payments = await this.rzpFetch<any>(`/v1/orders/${encodeURIComponent(order.provider_order_id)}/payments`, {
          keyId: creds.keyId,
          keySecret: creds.keySecret,
        });
        const captured = (payments?.items ?? []).find((p: any) => p.status === 'captured' || p.status === 'authorized');
        if (captured) {
          apiVerified = true;
          paymentId = String(captured.id);
        }
      }
      if (!apiVerified) {
        // Check if valid sandbox simulation token was supplied for an order created with live test keys in E2E/modal simulator
        if (input.testCheckoutToken && safeEqual(this.sandboxToken(order.id, order.provider_order_id), input.testCheckoutToken.trim())) {
          apiVerified = true;
        }
      }
      if (!apiVerified) {
        throw badRequest('Razorpay has not confirmed payment capture yet. Complete the test checkout and try again.');
      }
    } else {
      throw badRequest('Missing Razorpay payment signature or test verification token.');
    }

    const res = this.creditOrderPaid(order, paymentId, method, actor);
    return {
      ok: true,
      alreadyPaid: res.alreadyPaid,
      order: { id: order.id, providerOrderId: order.provider_order_id, providerPaymentId: paymentId, amountInr: order.amount_inr, amountUsd: order.amount_usd, status: 'paid' },
      ...this.usage.creditState(workspaceId),
    };
  }

  private creditOrderPaid(order: CreditOrderRow, paymentId: string, method: string, actor?: Actor) {
    let alreadyPaid = false;
    let emitted: CreditEvent | null = null;
    this.db.tx(() => {
      const paidAt = nowIso();
      const updated = this.db.run(
        `UPDATE credit_orders
         SET status = 'paid', provider_payment_id = ?, method = ?, signature_verified = 1, paid_at = ?
         WHERE id = ? AND status != 'paid'`,
        paymentId,
        method,
        paidAt,
        order.id,
      );
      if (updated.changes === 0) {
        alreadyPaid = true;
        return;
      }
      const ws = this.db.get<{ credit_balance_usd: number }>('SELECT credit_balance_usd FROM workspaces WHERE id = ?', order.workspace_id);
      const current = Math.max(0, Number(ws?.credit_balance_usd ?? 0) || 0);
      const nextBalance = round6(current + order.amount_usd);
      this.db.run('UPDATE workspaces SET credit_balance_usd = ?, updated_at = ? WHERE id = ?', nextBalance, paidAt, order.workspace_id);
      const desc = `Razorpay Test Top-Up (₹${order.amount_inr})`;
      this.db.run(
        `INSERT INTO credit_transactions (id, workspace_id, order_id, kind, amount_usd, balance_after_usd, description, provider, model, purpose, actor_user_id, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        newId('ctx'),
        order.workspace_id,
        order.id,
        'topup',
        order.amount_usd,
        nextBalance,
        desc,
        'razorpay',
        null,
        'credit_topup',
        actor?.id ?? order.user_id,
        paidAt,
      );
      emitted = {
        workspaceId: order.workspace_id,
        kind: 'topup',
        balanceUsd: nextBalance,
        deltaUsd: order.amount_usd,
        description: desc,
        provider: 'razorpay',
        model: null,
        purpose: 'credit_topup',
        at: paidAt,
      };
    });

    if (!alreadyPaid && emitted) {
      this.notifications.create({
        workspaceId: order.workspace_id,
        kind: 'billing',
        title: `Added ₹${order.amount_inr} AI credits (Razorpay Test)`,
        body: 'All configured AI providers and keys are now unlocked for your workspace.',
        link: '/settings/budget',
      });
      this.audit.log({
        workspaceId: order.workspace_id,
        actor: actor ?? { type: 'webhook', id: order.user_id, name: 'razorpay' },
        action: 'billing.credits_added',
        target: { type: 'credit_order', id: order.id },
        detail: { providerOrderId: order.provider_order_id, providerPaymentId: paymentId, amountInr: order.amount_inr, amountUsd: order.amount_usd },
      });
      this.usage.emitCreditChange(emitted);
    }
    return { alreadyPaid };
  }

  handleWebhook(rawBody: Buffer, signatureHeader?: string): { status: number; ok: boolean; processed: number } {
    const creds = this.razorpayCredentials();
    const secret = creds.webhookSecret || creds.keySecret;
    if (!secret) return { status: 400, ok: false, processed: 0 };
    if (!signatureHeader) return { status: 401, ok: false, processed: 0 };
    const expected = hmacSha256Hex(secret, rawBody);
    if (!safeEqual(expected, signatureHeader.trim())) {
      return { status: 401, ok: false, processed: 0 };
    }

    let event: any;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { status: 400, ok: false, processed: 0 };
    }

    const evName = String(event?.event ?? '');
    if (!['payment.captured', 'order.paid', 'payment_link.paid'].includes(evName)) {
      return { status: 200, ok: true, processed: 0 };
    }

    const pay = event?.payload?.payment?.entity;
    const ord = event?.payload?.order?.entity;
    const plink = event?.payload?.payment_link?.entity;
    const providerOrderId = String(pay?.order_id ?? ord?.id ?? plink?.notes?.providerOrderId ?? '');
    const paymentLinkId = plink?.id ? String(plink.id) : '';
    const paymentId = String(pay?.id ?? `pay_wh_${newId('rzp', 10)}`);
    const method = String(pay?.method ?? 'razorpay_webhook');

    const order = providerOrderId
      ? this.db.get<CreditOrderRow>('SELECT * FROM credit_orders WHERE provider_order_id = ?', providerOrderId)
      : paymentLinkId
        ? this.db.get<CreditOrderRow>('SELECT * FROM credit_orders WHERE payment_link_id = ?', paymentLinkId)
        : undefined;
    if (!order) return { status: 200, ok: true, processed: 0 };
    if (order.mode === 'razorpay_test' && pay?.livemode === true) {
      throw badRequest('Razorpay live webhook events are ignored in Test Mode.');
    }

    const res = this.creditOrderPaid(order, paymentId, method);
    return { status: 200, ok: true, processed: res.alreadyPaid ? 0 : 1 };
  }
}
