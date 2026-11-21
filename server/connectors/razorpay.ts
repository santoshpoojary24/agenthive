import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef } from './types.ts';

type Ctx = Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

const basic = (keyId: string, keySecret: string) => `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
const rupees = (paise: unknown) => (typeof paise === 'number' ? Math.round(paise) / 100 : undefined);
const isoFromUnix = (t: unknown) => (typeof t === 'number' && t > 0 ? new Date(t * 1000).toISOString() : undefined);

/** Rupees (or any major currency unit) -> integer paise, rejecting more than 2 decimals. */
function toPaise(amount: unknown, field: string): number {
  const n = Number(amount);
  if (amount === undefined || amount === null || amount === '' || !Number.isFinite(n) || n <= 0) {
    throw new AppError(400, 'bad_request', `${field} must be a positive number of rupees, e.g. 499.50.`);
  }
  const paise = Math.round(n * 100);
  if (Math.abs(n * 100 - paise) > 1e-6) throw new AppError(400, 'bad_request', `${field} can have at most 2 decimal places.`);
  if (!Number.isSafeInteger(paise)) throw new AppError(400, 'bad_request', `${field} is too large.`);
  return paise;
}

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const err: any = (e.body as any)?.error ?? {};
  const desc: string = err.description || e.message;
  if (e.status === 401) return new AppError(401, 'razorpay_keys_invalid', 'Razorpay rejected the API keys. Reconnect Razorpay in Apps.');
  if (e.status === 429) return new AppError(429, 'razorpay_rate_limited', `Razorpay is rate limiting this account${e.retryAfterSec ? ` (retry in ${e.retryAfterSec}s)` : ''}. It will retry shortly.`);
  if (e.status === 404) return new AppError(404, 'razorpay_not_found', 'Razorpay could not find that. Check the id and that it belongs to this account (test and live mode are separate).');
  if (e.status === 400) return new AppError(400, 'razorpay_rejected', `Razorpay rejected the request: ${desc}${err.field ? ` (field: ${err.field})` : ''}`);
  return new AppError(502, 'razorpay_error', `Razorpay error: ${desc}`);
}

async function rz<T = any>(ctx: Ctx, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  const keyId = ctx.credentials.extra?.keyId;
  if (!keyId) throw new AppError(400, 'bad_request', 'The Razorpay key id is missing from this connection. Reconnect Razorpay in Apps.');
  try {
    return await api<T>(ctx.fetch, `${ctx.endpoints.razorpayApi}${path}`, {
      ...req,
      headers: { authorization: basic(keyId, ctx.credentials.accessToken), ...(req.headers || {}) },
    });
  } catch (e) {
    throw friendly(e);
  }
}

function paymentRow(x: any) {
  return {
    id: x.id,
    amount: rupees(x.amount),
    currency: x.currency,
    status: x.status,
    method: x.method,
    captured: Boolean(x.captured),
    amount_refunded: rupees(x.amount_refunded),
    refund_status: x.refund_status ?? undefined,
    email: x.email || undefined,
    contact: x.contact || undefined,
    description: x.description ? clip(x.description, 160) : undefined,
    order_id: x.order_id || undefined,
    created_at: isoFromUnix(x.created_at),
    ...(x.error_description ? { error: x.error_description } : {}),
  };
}

export const razorpay: ConnectorDef = {
  key: 'razorpay',
  name: 'Razorpay',
  category: 'Commerce',
  description: 'Collect payments with payment links, look up payments and issue refunds on your Razorpay account.',
  color: '#0C2451',
  icon: 'IndianRupee',

  token: {
    helpUrl: 'https://razorpay.com/docs/payments/dashboard/account-settings/api-keys/',
    instructions: [
      'Log in to the Razorpay Dashboard and open Account & Settings → API keys.',
      'Click Generate Key (use a test-mode key to try things out).',
      'Copy the Key Id (rzp_live_… or rzp_test_…) and the Key Secret — the secret is shown only once — and paste both here.',
    ],
    fields: [
      { key: 'keyId', label: 'Key Id', placeholder: 'rzp_live_…' },
      { key: 'keySecret', label: 'Key Secret', secret: true },
    ],
    verify: async (env, input) => {
      const keyId = (input.keyId || '').trim();
      const keySecret = (input.keySecret || '').trim();
      if (!/^rzp_(live|test)_[A-Za-z0-9]+$/.test(keyId)) {
        throw new AppError(400, 'bad_request', 'The Key Id should look like rzp_live_… or rzp_test_….');
      }
      if (!keySecret) throw new AppError(400, 'bad_request', 'Paste your Razorpay Key Secret.');
      try {
        await rz({ fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken: keySecret, extra: { keyId } } }, '/v1/payments', { query: { count: 1 } });
      } catch (e) {
        if (e instanceof AppError && e.code === 'razorpay_keys_invalid') throw new AppError(400, 'bad_request', 'Razorpay rejected those keys');
        throw e;
      }
      const test = keyId.startsWith('rzp_test');
      return {
        credentials: { accessToken: keySecret, extra: { keyId } },
        account: { id: keyId, name: test ? 'Razorpay (test mode)' : 'Razorpay (live)', meta: { mode: test ? 'test' : 'live' } },
      };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'create_payment_link',
      title: 'Create a payment link',
      description:
        'Create a Razorpay payment link for a customer to pay online. amount is in rupees (e.g. 499.50, not paise). Returns a short_url you can send to the customer. This does not message the customer by itself; share the link through another channel. Optionally attach the customer details and your own reference_id (an order or invoice number).',
      risk: 'external',
      params: S.object(
        {
          amount: S.number('Amount in rupees (or the major unit of the currency), e.g. 499.50. Minimum 1.'),
          currency: S.string('3-letter currency code, default INR'),
          description: S.string('What the payment is for; shown to the customer'),
          customer_name: S.string('Customer name'),
          customer_email: S.string('Customer email'),
          customer_contact: S.string('Customer phone number with country code, e.g. +919876543210'),
          reference_id: S.string('Your own reference (order/invoice number), up to 40 characters; must be unique per link'),
        },
        ['amount', 'description'],
      ),
      summarize: (p) =>
        `Razorpay payment link for ${String(p.currency || 'INR').toUpperCase()} ${p.amount}${p.customer_name ? ` to ${p.customer_name}` : ''}: “${clip(p.description, 120)}”`,
      run: async (ctx, p) => {
        const paise = toPaise(p.amount, 'amount');
        if (paise < 100) throw new AppError(400, 'bad_request', 'The minimum payment link amount is 1.00.');
        const currency = String(p.currency || 'INR').trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) throw new AppError(400, 'bad_request', 'currency must be a 3-letter code such as INR.');
        const description = String(p.description ?? '').trim();
        if (!description) throw new AppError(400, 'bad_request', 'description is required.');
        if (description.length > 2048) throw new AppError(400, 'bad_request', 'description can be at most 2048 characters.');
        const referenceId = p.reference_id ? String(p.reference_id).trim() : '';
        if (referenceId.length > 40) throw new AppError(400, 'bad_request', 'reference_id can be at most 40 characters.');
        const email = p.customer_email ? String(p.customer_email).trim() : '';
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError(400, 'bad_request', 'customer_email is not a valid email address.');
        const name = p.customer_name ? String(p.customer_name).trim() : '';
        const contact = p.customer_contact ? String(p.customer_contact).trim() : '';
        const customer = { ...(name ? { name } : {}), ...(email ? { email } : {}), ...(contact ? { contact } : {}) };
        const r = await rz<any>(ctx, '/v1/payment_links', {
          method: 'POST',
          json: {
            amount: paise,
            currency,
            description,
            ...(referenceId ? { reference_id: referenceId } : {}),
            ...(Object.keys(customer).length ? { customer } : {}),
          },
        });
        return { created: true, id: r.id, short_url: r.short_url, status: r.status, amount: rupees(r.amount) ?? paise / 100, currency: r.currency ?? currency, reference_id: r.reference_id ?? (referenceId || undefined) };
      },
    },
    {
      key: 'get_payment_link',
      title: 'Check a payment link',
      description: 'Look up a payment link by its id (plink_…) to see whether it has been paid (status created, partially_paid, paid, expired or cancelled) and how much has been collected.',
      risk: 'read',
      params: S.object({ id: S.string('Payment link id, e.g. plink_Abc123') }, ['id']),
      run: async (ctx, p) => {
        const id = String(p.id ?? '').trim();
        if (!/^plink_\w+$/.test(id)) throw new AppError(400, 'bad_request', 'id must be a payment link id like plink_Abc123.');
        const r = await rz<any>(ctx, `/v1/payment_links/${id}`);
        return {
          id: r.id,
          status: r.status,
          short_url: r.short_url,
          amount: rupees(r.amount),
          amount_paid: rupees(r.amount_paid),
          currency: r.currency,
          description: r.description ? clip(r.description, 200) : undefined,
          reference_id: r.reference_id || undefined,
          customer: r.customer && Object.keys(r.customer).length ? r.customer : undefined,
          created_at: isoFromUnix(r.created_at),
          expire_by: isoFromUnix(r.expire_by),
          payments: Array.isArray(r.payments) ? r.payments.map((x: any) => ({ payment_id: x.payment_id, amount: rupees(x.amount), status: x.status, method: x.method })) : undefined,
        };
      },
    },
    {
      key: 'list_payments',
      title: 'List payments',
      description: 'List the most recent payments on the Razorpay account (newest first) with amount in rupees, status (created, authorized, captured, refunded, failed), method and customer contact. Use get_payment for one payment in full.',
      risk: 'read',
      params: S.object({ count: S.integer('How many payments (1-50, default 10)') }),
      run: async (ctx, p) => {
        const r = await rz<any>(ctx, '/v1/payments', { query: { count: clamp(p.count, 10, 50) } });
        return { payments: (Array.isArray(r.items) ? r.items : []).map(paymentRow) };
      },
    },
    {
      key: 'get_payment',
      title: 'Get a payment',
      description: 'Get the details of one payment by id (pay_…): amount, status, method, fees and tax, refunded amount, customer contact and the failure reason if it failed. Check this before issuing a refund.',
      risk: 'read',
      params: S.object({ payment_id: S.string('Payment id, e.g. pay_Abc123') }, ['payment_id']),
      run: async (ctx, p) => {
        const id = String(p.payment_id ?? '').trim();
        if (!/^pay_\w+$/.test(id)) throw new AppError(400, 'bad_request', 'payment_id must look like pay_Abc123.');
        const x = await rz<any>(ctx, `/v1/payments/${id}`);
        return {
          ...paymentRow(x),
          fee: rupees(x.fee),
          tax: rupees(x.tax),
          international: x.international ?? undefined,
          vpa: x.vpa || undefined,
          bank: x.bank || undefined,
          wallet: x.wallet || undefined,
          card_network: x.card?.network || undefined,
          error_code: x.error_code || undefined,
          error_reason: x.error_reason || undefined,
        };
      },
    },
    {
      key: 'create_refund',
      title: 'Refund a payment',
      description:
        'Refund a captured payment, sending money back to the customer. Give amount in rupees for a partial refund, or leave it out to refund the full payment. Refunds cannot be undone, so confirm the payment id and amount first (use get_payment).',
      risk: 'external',
      params: S.object(
        {
          payment_id: S.string('Payment id, e.g. pay_Abc123'),
          amount: S.number('Amount to refund in rupees; omit to refund the full payment'),
        },
        ['payment_id'],
      ),
      summarize: (p) => `Razorpay refund of ${p.amount ? `₹${p.amount}` : 'the full amount'} for payment ${p.payment_id}`,
      run: async (ctx, p) => {
        const id = String(p.payment_id ?? '').trim();
        if (!/^pay_\w+$/.test(id)) throw new AppError(400, 'bad_request', 'payment_id must look like pay_Abc123.');
        const hasAmount = p.amount !== undefined && p.amount !== null && p.amount !== '';
        const r = await rz<any>(ctx, `/v1/payments/${id}/refund`, { method: 'POST', json: hasAmount ? { amount: toPaise(p.amount, 'amount') } : {} });
        return { refunded: true, refund_id: r.id, payment_id: r.payment_id ?? id, amount: rupees(r.amount), currency: r.currency, status: r.status, speed_processed: r.speed_processed ?? undefined, created_at: isoFromUnix(r.created_at) };
      },
    },
  ],
};
