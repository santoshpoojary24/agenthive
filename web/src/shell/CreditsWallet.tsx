import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { ArrowDownRight, ArrowUpRight, CheckCircle2, CreditCard, ExternalLink, Landmark, Lock, Plus, ShieldAlert, Smartphone, Wallet } from 'lucide-react';
import { formatCreditDelta, formatWalletMoney, rateFor, useCurrency } from '../lib/currency';
import { timeAgo } from '../lib/format';
import { useAction, useWQuery } from '../lib/query';
import { useWs } from '../lib/session';
import type { BillingSummary } from '../lib/types';
import { Button, Field, Input, Notice, Pill } from '../ui/kit';
import { Menu, MenuDivider, MenuItem, Modal } from '../ui/overlay';

interface OrderResponse {
  orderId: string;
  providerOrderId: string;
  paymentLinkId: string | null;
  checkoutUrl: string | null;
  keyId: string;
  mode: 'razorpay_test' | 'sandbox_test';
  testModeOnly: boolean;
  amountInr: number;
  amountPaise: number;
  amountUsd: number;
  fxRate: number;
  currency: string;
  testCheckoutToken?: string;
}

const PRESET_INR = [100, 500, 1000, 2500];

export function RazorpayTopupModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { api, refresh, ws } = useWs();
  const qc = useQueryClient();
  const cur = useCurrency();
  const [amountInrText, setAmountInrText] = useState('500');
  const [step, setStep] = useState<'amount' | 'checkout' | 'done'>('amount');
  const [order, setOrder] = useState<OrderResponse | null>(null);
  const [method, setMethod] = useState<'card' | 'upi' | 'netbanking'>('upi');
  const [upiId, setUpiId] = useState('success@razorpay');
  const [bank, setBank] = useState('HDFC Bank Test');
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const inrRate = rateFor('INR');
  const parsedAmount = Number(amountInrText);
  const amountValid = Number.isFinite(parsedAmount) && parsedAmount >= 10 && parsedAmount <= 100_000;

  useEffect(() => {
    if (!open) {
      setStep('amount');
      setOrder(null);
      setVerifyError(null);
    }
  }, [open]);

  const invalidateBilling = () => {
    qc.invalidateQueries({ queryKey: ['w', ws.id, '/billing'] });
    qc.invalidateQueries({ queryKey: ['w', ws.id, '/usage'] });
    qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/providers'] });
    qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/models'] });
    qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/keys'] });
    refresh();
  };

  const createOrder = useAction(
    () => api.post<OrderResponse>('/billing/razorpay/order', { amountInr: parsedAmount, fxRatePerUsd: inrRate }),
    {
      onSuccess: (res) => {
        setOrder(res);
        setVerifyError(null);
        setStep('checkout');
      },
    },
  );

  const verifyPayment = useAction(
    async (payload: { simulateFailure?: boolean; failureReason?: string }) => {
      if (!order) throw new Error('Missing payment order.');
      const methodLabel = method === 'upi' ? `upi:${upiId}` : method === 'netbanking' ? `netbanking:${bank}` : 'card:4111';
      try {
        return await api.post('/billing/razorpay/verify', {
          orderId: order.orderId,
          providerPaymentId: `pay_test_${Math.random().toString(36).slice(2, 12)}`,
          testCheckoutToken: order.testCheckoutToken,
          method: methodLabel,
          simulateFailure: payload.simulateFailure,
          failureReason: payload.failureReason,
        });
      } catch (e) {
        setVerifyError(e instanceof Error ? e.message : 'Test payment failed.');
        throw e;
      }
    },
    {
      success: 'Razorpay Test credits added.',
      onSuccess: () => {
        setVerifyError(null);
        setStep('done');
        invalidateBilling();
      },
    },
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      width="max-w-lg"
      title={
        <div className="flex items-center gap-2">
          <span>Add AI Credits</span>
          <Pill tone="signal">Razorpay Test Mode</Pill>
        </div>
      }
      description="Test-mode only — no real money is charged. Adding credits unlocks all AI providers and external API keys."
    >
      <div className="space-y-4" data-testid="razorpay-topup-modal">
        {step === 'amount' && (
          <>
            <Notice tone="info" title="Test mode safety">
              Transactions run through Razorpay Test Mode (<code className="text-xs">rzp_test_...</code>). Live cards are disabled.
            </Notice>
            <div>
              <div className="mb-1.5 text-xs font-medium text-muted">Quick select (INR)</div>
              <div className="grid grid-cols-4 gap-2">
                {PRESET_INR.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setAmountInrText(String(amt))}
                    className={clsx(
                      'rounded-lg border px-2.5 py-2 text-sm font-medium transition-colors',
                      Number(amountInrText) === amt
                        ? 'border-brand bg-brand-tint text-brand'
                        : 'border-line bg-panel2 text-ink hover:border-line2',
                    )}
                  >
                    ₹{amt.toLocaleString('en-IN')}
                  </button>
                ))}
              </div>
            </div>
            <Field
              label="Top-up amount (INR)"
              hint={amountValid ? `Adds ≈ ${formatWalletMoney(parsedAmount / inrRate, cur.code, cur.rate)} ($${(parsedAmount / inrRate).toFixed(2)} USD at ₹${inrRate}/USD)` : undefined}
              error={amountValid ? undefined : 'Enter an amount between ₹10 and ₹1,00,000.'}
            >
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">₹</span>
                <Input
                  type="number"
                  min={10}
                  max={100000}
                  step="1"
                  value={amountInrText}
                  onChange={(e) => setAmountInrText(e.target.value)}
                  className="pl-7"
                  data-testid="razorpay-amount-input"
                />
              </div>
            </Field>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={!amountValid}
                loading={createOrder.isPending}
                onClick={() => createOrder.mutate()}
                data-testid="razorpay-proceed-btn"
              >
                Continue to Razorpay Test Checkout
              </Button>
            </div>
          </>
        )}

        {step === 'checkout' && order && (
          <>
            <div className="rounded-lg border border-line bg-panel2 p-3.5 text-sm">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs text-muted">Order ID · {order.providerOrderId}</div>
                  <div className="text-lg font-semibold">₹{order.amountInr.toLocaleString('en-IN')} <span className="text-xs font-normal text-muted">(${order.amountUsd.toFixed(2)} credits)</span></div>
                </div>
                <Pill tone="signal">TEST MODE</Pill>
              </div>
              <div className="mt-1 text-xs text-faint">Key: <code>{order.keyId}</code></div>
            </div>

            {verifyError && (
              <Notice tone="danger" title="Test payment failed">
                {verifyError}
              </Notice>
            )}

            <div className="space-y-2">
              <div className="text-xs font-medium text-muted">Select test payment instrument</div>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setMethod('upi')}
                  className={clsx(
                    'flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-medium',
                    method === 'upi' ? 'border-brand bg-brand-tint text-brand' : 'border-line text-muted hover:text-ink',
                  )}
                >
                  <Smartphone size={14} /> Test UPI
                </button>
                <button
                  type="button"
                  onClick={() => setMethod('card')}
                  className={clsx(
                    'flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-medium',
                    method === 'card' ? 'border-brand bg-brand-tint text-brand' : 'border-line text-muted hover:text-ink',
                  )}
                >
                  <CreditCard size={14} /> Test Card
                </button>
                <button
                  type="button"
                  onClick={() => setMethod('netbanking')}
                  className={clsx(
                    'flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-medium',
                    method === 'netbanking' ? 'border-brand bg-brand-tint text-brand' : 'border-line text-muted hover:text-ink',
                  )}
                >
                  <Landmark size={14} /> Netbanking
                </button>
              </div>
            </div>

            {method === 'upi' && (
              <Field label="Razorpay Test UPI VPA" hint="Use success@razorpay for instant test approval, or failure@razorpay to test decline.">
                <Input value={upiId} onChange={(e) => setUpiId(e.target.value)} />
              </Field>
            )}
            {method === 'card' && (
              <div className="rounded-lg border border-line bg-panel2/60 p-3 text-xs text-muted">
                <div className="font-medium text-ink">Razorpay Test Visa Card</div>
                <div className="mt-1 font-mono">4111 1111 1111 1111 · Exp 12/30 · CVV 123</div>
              </div>
            )}
            {method === 'netbanking' && (
              <Field label="Test Bank">
                <select
                  value={bank}
                  onChange={(e) => setBank(e.target.value)}
                  className="h-9 w-full rounded-lg border border-line bg-panel px-3 text-sm text-ink"
                >
                  <option value="HDFC Bank Test">HDFC Bank (Test)</option>
                  <option value="ICICI Bank Test">ICICI Bank (Test)</option>
                  <option value="SBI Test">State Bank of India (Test)</option>
                </select>
              </Field>
            )}

            {order.checkoutUrl && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-xs">
                <span className="text-muted">Razorpay hosted test link created.</span>
                <a href={order.checkoutUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand hover:underline">
                  Open Hosted Link <ExternalLink size={12} />
                </a>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <Button
                variant="secondary"
                size="sm"
                loading={verifyPayment.isPending}
                onClick={() => verifyPayment.mutate({ simulateFailure: true, failureReason: 'Simulated declined payment in Razorpay Test Mode.' })}
                data-testid="razorpay-pay-fail"
              >
                Simulate Failure
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="ghost" onClick={() => setStep('amount')}>
                  Back
                </Button>
                <Button
                  variant="primary"
                  loading={verifyPayment.isPending}
                  onClick={() =>
                    verifyPayment.mutate(
                      upiId.trim().toLowerCase() === 'failure@razorpay'
                        ? { simulateFailure: true, failureReason: 'UPI failure@razorpay declined in test mode.' }
                        : {},
                    )
                  }
                  data-testid="razorpay-pay-success"
                >
                  Pay ₹{order.amountInr.toLocaleString('en-IN')} (Test)
                </Button>
              </div>
            </div>
          </>
        )}

        {step === 'done' && order && (
          <div className="space-y-4 py-2 text-center">
            <div className="mx-auto grid size-12 place-items-center rounded-full bg-ok/15 text-ok">
              <CheckCircle2 size={26} />
            </div>
            <div>
              <h3 className="text-lg font-semibold">₹{order.amountInr.toLocaleString('en-IN')} Added</h3>
              <p className="mt-1 text-sm text-muted">
                All configured AI providers and external keys are now unlocked for your workspace.
              </p>
            </div>
            <div className="flex justify-center pt-1">
              <Button variant="primary" onClick={onClose} data-testid="razorpay-done-close">
                Done
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Top-bar real-time wallet pill + live money deduction ticker + Razorpay test top-up popover. */
export function CreditsWallet() {
  const { ws, can, to, refresh } = useWs();
  const nav = useNavigate();
  const qc = useQueryClient();
  const cur = useCurrency();
  const admin = can('admin');
  const [modalOpen, setModalOpen] = useState(false);

  const billing = useWQuery<BillingSummary>('/billing', { poll: 12_000, staleTime: 2_000 });
  const [liveBalanceUsd, setLiveBalanceUsd] = useState<number>(ws.creditBalanceUsd ?? 0);
  const [delta, setDelta] = useState<{ amountUsd: number; key: number } | null>(null);
  const lastSseAtRef = useRef<number>(0);
  const lastQueryBalRef = useRef<number | null>(null);
  const fadeTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const qBal = billing.data?.balanceUsd;
    if (typeof qBal !== 'number' || billing.isFetching) return;
    if (lastQueryBalRef.current === qBal) return;
    lastQueryBalRef.current = qBal;
    if (Date.now() - lastSseAtRef.current < 1500) return;
    setLiveBalanceUsd(qBal);
  }, [billing.data?.balanceUsd, billing.isFetching]);

  useEffect(() => {
    lastQueryBalRef.current = null;
    lastSseAtRef.current = 0;
    setLiveBalanceUsd(ws.creditBalanceUsd ?? 0);
    setDelta(null);
  }, [ws.id]);

  // Real-time Server-Sent Events stream for instant top-bar deductions while AI works.
  useEffect(() => {
    const es = new EventSource(`/api/w/${encodeURIComponent(ws.id)}/billing/stream`, { withCredentials: true });
    const handleCredits = (e: MessageEvent) => {
      try {
        const ev = JSON.parse(String(e.data || '{}')) as { balanceUsd?: number; deltaUsd?: number; kind?: string };
        if (typeof ev.balanceUsd === 'number') {
          lastSseAtRef.current = Date.now();
          setLiveBalanceUsd((prev) => {
            // When crossing to 0 or recovering from 0, refresh workspace & AI lock status immediately.
            if ((prev > 0 && ev.balanceUsd! <= 0) || (prev <= 0 && ev.balanceUsd! > 0)) {
              qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/providers'] });
              qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/models'] });
              qc.invalidateQueries({ queryKey: ['w', ws.id, '/ai/keys'] });
              refresh();
            }
            return ev.balanceUsd!;
          });
          if (typeof ev.deltaUsd === 'number' && ev.deltaUsd !== 0) {
            window.clearTimeout(fadeTimer.current);
            setDelta({ amountUsd: ev.deltaUsd, key: Date.now() });
            fadeTimer.current = window.setTimeout(() => setDelta(null), 5000);
          }
          qc.invalidateQueries({ queryKey: ['w', ws.id, '/billing'] });
        }
      } catch {
        /* ignore malformed SSE frame */
      }
    };
    es.addEventListener('credits', handleCredits);
    return () => {
      window.clearTimeout(fadeTimer.current);
      es.close();
    };
  }, [ws.id, qc, refresh]);

  const exhausted = liveBalanceUsd <= 0;
  const ownGemini = billing.data?.ownGeminiKey ?? ws.ownGeminiKey;
  const txs = billing.data?.transactions ?? [];

  return (
    <>
      <div className="flex items-center gap-1">
        {delta && (
          <span
            key={delta.key}
            data-testid="topbar-credits-delta"
            className={clsx(
              'animate-pulse rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums',
              delta.amountUsd < 0 ? 'bg-danger/15 text-danger' : 'bg-ok/15 text-ok',
            )}
          >
            {formatCreditDelta(delta.amountUsd, cur.code, cur.rate)}
          </span>
        )}
        <Menu
          width="w-80"
          trigger={({ toggle, props }) => (
            <button
              type="button"
              onClick={toggle}
              {...props}
              data-testid="topbar-credits"
              title={exhausted ? 'Credits exhausted — click to top up via Razorpay Test Mode' : 'AI Credits Wallet (real-time deductions)'}
              className={clsx(
                'flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-sm font-medium transition-colors',
                exhausted
                  ? 'border-danger/40 bg-danger/10 text-danger hover:bg-danger/15'
                  : 'border-line bg-panel2/60 text-text hover:bg-panel2',
              )}
            >
              {exhausted ? <Lock size={14} className="shrink-0" /> : <Wallet size={15} className="shrink-0 text-brand" />}
              <span className="num tabular-nums" data-testid="topbar-credits-amount">
                {formatWalletMoney(liveBalanceUsd, cur.code, cur.rate)}
              </span>
              {exhausted && (
                <span className="hidden rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide sm:inline">
                  {ownGemini ? 'Free · Gemini only' : 'Free · Stopped'}
                </span>
              )}
            </button>
          )}
        >
          {(close) => (
            <>
              <div className="px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted">Available AI credits</span>
                  <Pill tone={exhausted ? 'danger' : 'ok'}>
                    {exhausted ? 'Free tier · Gemini only' : 'Live metering'}
                  </Pill>
                </div>
                <div className="num mt-0.5 text-xl font-semibold" data-testid="wallet-popover-balance">
                  {formatWalletMoney(liveBalanceUsd, cur.code, cur.rate)}
                </div>
                <div className="text-[11px] text-faint">≈ ${liveBalanceUsd.toFixed(4)} USD</div>
                {exhausted && (
                  <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-danger/30 bg-danger/10 p-2 text-[11.5px] text-danger">
                    <ShieldAlert size={14} className="mt-0.5 shrink-0" />
                    <span>
                      {ownGemini
                        ? 'Free tier active: only your workspace Gemini key is unlocked. Other AI keys require Razorpay credits.'
                        : 'Free tier active at ₹0 credits: only your own Gemini API key is allowed until you add Razorpay credits.'}
                    </span>
                  </div>
                )}
              </div>

              {admin && (
                <div className="px-3 pb-2">
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Plus size={14} />}
                    className="w-full"
                    onClick={() => {
                      close();
                      setModalOpen(true);
                    }}
                    data-testid="topbar-add-credits-btn"
                  >
                    Add credits (Razorpay Test)
                  </Button>
                </div>
              )}

              <MenuDivider />
              <div className="px-3 py-1 text-[11px] font-medium uppercase tracking-wider text-faint">Real-time deductions &amp; top-ups</div>
              {txs.length === 0 ? (
                <div className="px-3 py-3 text-xs text-muted">No credit activity yet. Money deducts live as AI runs.</div>
              ) : (
                <div className="max-h-56 divide-y divide-line overflow-y-auto px-1">
                  {txs.slice(0, 8).map((tx) => (
                    <div key={tx.id} className="flex items-start justify-between gap-2 px-2 py-1.5 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 font-medium text-ink">
                          {tx.amountUsd < 0 ? (
                            <ArrowDownRight size={12} className="shrink-0 text-danger" />
                          ) : (
                            <ArrowUpRight size={12} className="shrink-0 text-ok" />
                          )}
                          <span className="truncate">{tx.description}</span>
                        </div>
                        <div className="text-[10.5px] text-faint">{timeAgo(tx.createdAt)}</div>
                      </div>
                      <div className={clsx('num shrink-0 font-semibold tabular-nums', tx.amountUsd < 0 ? 'text-danger' : 'text-ok')}>
                        {formatCreditDelta(tx.amountUsd, cur.code, cur.rate)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <MenuDivider />
              <MenuItem
                onClick={() => {
                  close();
                  nav(to('settings/budget'));
                }}
              >
                Open billing &amp; usage history…
              </MenuItem>
            </>
          )}
        </Menu>
      </div>
      <RazorpayTopupModal open={modalOpen} onClose={() => setModalOpen(false)} />
    </>
  );
}
