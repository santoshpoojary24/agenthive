import crypto from 'node:crypto';
import { type Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { AppError, badRequest } from '../lib/errors.ts';
import { newId, safeEqual } from '../lib/crypto.ts';
import type { Fetcher } from '../lib/http.ts';

const MIN_TOPUP_PAISE = 10_000;
const MAX_TOPUP_PAISE = 10_000_000;
/** Test-mode Razorpay key ids start with this; top-ups are only allowed with them (see requireTestKeys). */
const TEST_KEY = /^rzp_test_[A-Za-z0-9]+$/;
const asPaise = (value: number) => Math.ceil(Math.max(0, value) * 100);
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

export class CreditsService {
  constructor(private readonly db: Db, private readonly config: Config, private readonly fetcher: Fetcher) {}

  balancePaise(workspaceId: string): number {
    return this.db.get<{ balance_paise: number }>('SELECT balance_paise FROM credit_wallets WHERE workspace_id = ?', workspaceId)?.balance_paise ?? 0;
  }

  overview(workspaceId: string) {
    return {
      balancePaise: this.balancePaise(workspaceId),
      currency: 'INR',
      inrPerUsd: this.config.razorpay.inrPerUsd,
      paymentsEnabled: Boolean(this.config.razorpay.keyId && this.config.razorpay.keySecret),
      /** True when the keys on this server are Razorpay test keys, so no real money moves. Only then can a top-up start. */
      testMode: TEST_KEY.test(this.config.razorpay.keyId ?? ''),
      minTopupInr: MIN_TOPUP_PAISE / 100,
      maxTopupInr: MAX_TOPUP_PAISE / 100,
      transactions: this.db.all<{ type: string; amount_paise: number; balance_paise: number; description: string; created_at: string }>(
        'SELECT type, amount_paise, balance_paise, description, created_at FROM credit_transactions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 10',
        workspaceId,
      ).map((row) => ({
        type: row.type,
        amountPaise: row.amount_paise,
        balancePaise: row.balance_paise,
        description: row.description,
        createdAt: row.created_at,
      })),
    };
  }

  async createOrder(workspaceId: string, userId: string, amountInr: number) {
    const { keyId, keySecret } = this.requireTestKeys();
    const amountPaise = Math.round(amountInr * 100);
    if (!Number.isSafeInteger(amountPaise) || Math.abs(amountInr * 100 - amountPaise) > 1e-6 || amountPaise < MIN_TOPUP_PAISE || amountPaise > MAX_TOPUP_PAISE) {
      throw badRequest(`Top-ups must be between ₹${MIN_TOPUP_PAISE / 100} and ₹${(MAX_TOPUP_PAISE / 100).toLocaleString('en-IN')}.`);
    }
    const response = await this.request<{ id?: string; amount?: number; currency?: string }>(
      '/v1/orders',
      keyId,
      keySecret,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          amount: amountPaise,
          currency: 'INR',
          receipt: newId('topup'),
          notes: { workspace_id: workspaceId },
        }),
      },
    );
    if (!response.id || response.amount !== amountPaise || response.currency !== 'INR') {
      throw new AppError(502, 'razorpay_invalid_order', 'Razorpay returned an invalid order. No credits were added.');
    }
    this.db.run(
      `INSERT INTO credit_topups (order_id, workspace_id, user_id, amount_paise, status, created_at)
       VALUES (?,?,?,?,?,?)`,
      response.id,
      workspaceId,
      userId,
      amountPaise,
      'created',
      nowIso(),
    );
    return { orderId: response.id, amountPaise, currency: 'INR', keyId };
  }

  async verifyPayment(workspaceId: string, userId: string, input: { orderId: string; paymentId: string; signature: string }) {
    const { keyId, keySecret } = this.requireTestKeys();
    const topup = this.db.get<{ amount_paise: number; status: string; payment_id: string | null }>(
      'SELECT amount_paise, status, payment_id FROM credit_topups WHERE order_id = ? AND workspace_id = ? AND user_id = ?',
      input.orderId,
      workspaceId,
      userId,
    );
    if (!topup) throw new AppError(404, 'topup_not_found', 'Payment order not found for this workspace.');
    const expected = crypto.createHmac('sha256', keySecret).update(`${input.orderId}|${input.paymentId}`).digest('hex');
    if (!safeEqual(expected, input.signature)) throw new AppError(400, 'payment_signature_invalid', 'Razorpay payment signature could not be verified.');
    if (topup.status === 'paid') {
      if (topup.payment_id !== input.paymentId) throw new AppError(409, 'payment_already_applied', 'This order was already credited by another payment.');
      return this.overview(workspaceId);
    }
    const payment = await this.request<{ id?: string; order_id?: string; amount?: number; currency?: string; status?: string; captured?: boolean }>(
      `/v1/payments/${encodeURIComponent(input.paymentId)}`,
      keyId,
      keySecret,
    );
    if (
      payment.id !== input.paymentId ||
      payment.order_id !== input.orderId ||
      payment.amount !== topup.amount_paise ||
      payment.currency !== 'INR' ||
      payment.status !== 'captured' ||
      payment.captured !== true
    ) {
      throw new AppError(402, 'payment_not_captured', 'Razorpay has not confirmed this payment as captured. Credits have not been added.');
    }

    this.db.tx(() => {
      const current = this.db.get<{ status: string; payment_id: string | null }>('SELECT status, payment_id FROM credit_topups WHERE order_id = ?', input.orderId);
      if (!current || current.status === 'paid') {
        if (current?.payment_id === input.paymentId) return;
        throw new AppError(409, 'payment_already_applied', 'This order was already credited by another payment.');
      }
      const claimed = this.db.run(
        'UPDATE credit_topups SET status = ?, payment_id = ?, paid_at = ? WHERE order_id = ? AND status = ? AND payment_id IS NULL',
        'paid',
        input.paymentId,
        nowIso(),
        input.orderId,
        'created',
      );
      if (!claimed.changes) {
        const latest = this.db.get<{ payment_id: string | null }>('SELECT payment_id FROM credit_topups WHERE order_id = ?', input.orderId);
        if (latest?.payment_id === input.paymentId) return;
        throw new AppError(409, 'payment_already_applied', 'This order was already credited by another payment.');
      }
      const balance = this.balancePaise(workspaceId) + topup.amount_paise;
      this.db.run(
        `INSERT INTO credit_wallets (workspace_id, balance_paise, updated_at) VALUES (?,?,?)
         ON CONFLICT(workspace_id) DO UPDATE SET balance_paise = excluded.balance_paise, updated_at = excluded.updated_at`,
        workspaceId,
        balance,
        nowIso(),
      );
      this.db.run(
        `INSERT INTO credit_transactions (id, workspace_id, type, amount_paise, balance_paise, reference_id, description, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        newId('credit'),
        workspaceId,
        'topup',
        topup.amount_paise,
        balance,
        `payment:${input.paymentId}`,
        'Razorpay wallet top-up',
        nowIso(),
      );
    });
    return this.overview(workspaceId);
  }

  debitUsage(workspaceId: string, costUsd: number, inrPerUsd: number, referenceId: string): void {
    const debitPaise = asPaise(costUsd * inrPerUsd);
    if (!debitPaise) return;
    this.db.tx(() => {
      const balance = this.balancePaise(workspaceId);
      const charged = Math.min(balance, debitPaise);
      if (!charged) return;
      const remaining = balance - charged;
      this.db.run('UPDATE credit_wallets SET balance_paise = ?, updated_at = ? WHERE workspace_id = ?', remaining, nowIso(), workspaceId);
      this.db.run(
        `INSERT INTO credit_transactions (id, workspace_id, type, amount_paise, balance_paise, reference_id, description, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        newId('credit'),
        workspaceId,
        'usage',
        -charged,
        remaining,
        referenceId,
        'AI provider usage',
        nowIso(),
      );
    });
  }

  private requireTestKeys() {
    const { keyId, keySecret } = this.config.razorpay;
    if (!keyId || !keySecret) throw new AppError(503, 'payments_not_configured', 'Razorpay test-mode keys are not configured on this server.');
    if (!TEST_KEY.test(keyId)) throw new AppError(503, 'payments_test_mode_only', 'Wallet top-ups are available only with Razorpay test-mode keys.');
    return { keyId, keySecret };
  }

  private async request<T>(path: string, keyId: string, keySecret: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.config.endpoints.razorpayApi}${path}`, {
        ...init,
        headers: { authorization: basic(keyId, keySecret), accept: 'application/json', ...init.headers },
      });
    } catch {
      throw new AppError(502, 'razorpay_unavailable', 'Could not reach Razorpay. Please try again.');
    }
    let result: any;
    try {
      result = await response.json();
    } catch {
      throw new AppError(502, 'razorpay_invalid_response', 'Razorpay returned an unreadable response.');
    }
    if (!response.ok) {
      const message = result?.error?.description || 'Razorpay rejected the request.';
      throw new AppError(502, 'razorpay_error', message);
    }
    return result as T;
  }
}
