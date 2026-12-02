import { useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, Loader2, Lock, Plus, ShieldCheck, Sparkles, Wallet } from 'lucide-react';
import clsx from 'clsx';
import { useSession, useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import { ApiError, errorText } from '../lib/api';
import { Button, Field, Input, Loading, Notice } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { checkAmount, formatWhen, PRESET_AMOUNTS_INR, rupees, rupeesShort, signedRupees, usdFor } from './credits/format';
import { loadRazorpay, openCheckout, type RazorpayPayment } from './credits/razorpay';

interface WalletData {
  balancePaise: number;
  currency: 'INR';
  inrPerUsd: number;
  paymentsEnabled: boolean;
  testMode: boolean;
  minTopupInr: number;
  maxTopupInr: number;
  transactions: { type: 'topup' | 'usage'; amountPaise: number; balancePaise: number; description: string; createdAt: string }[];
}

/** Where a top-up is. Only `choose` lets the person edit; the others are the steps of one payment. */
type Phase =
  | { name: 'choose' }
  | { name: 'opening' } // creating the order and loading Razorpay
  | { name: 'checkout' } // Razorpay's window is open
  | { name: 'confirming'; payment: RazorpayPayment; amountPaise: number } // paid; the server is checking with Razorpay
  | { name: 'unconfirmed'; payment: RazorpayPayment; amountPaise: number; message: string; retry: boolean } // paid, but the check did not go through; `retry` says whether asking again can help
  | { name: 'done'; payment: RazorpayPayment; amountPaise: number; balancePaise: number; at: string };

type Note = { tone: 'danger' | 'info'; title: string; text: string };

/** Answers from the server that asking again cannot change (anything else, like Razorpay not having captured yet or a dropped connection, can). */
const FINAL_ANSWERS = new Set(['payment_signature_invalid', 'topup_not_found', 'payment_already_applied', 'payments_not_configured', 'payments_test_mode_only']);
const canRetry = (e: unknown) => !(e instanceof ApiError && FINAL_ANSWERS.has(e.code));

/* ------------------------------ the pieces ------------------------------ */

function BalanceCard({ balancePaise, testMode }: { balancePaise: number; testMode: boolean }) {
  return (
    <div className="relative overflow-hidden rounded-xl border border-line bg-brand-tint/60 p-4 sm:p-5">
      <div aria-hidden className="pointer-events-none absolute -right-10 -top-12 size-40 rounded-full bg-brand/10" />
      <div aria-hidden className="pointer-events-none absolute -bottom-16 right-10 size-32 rounded-full bg-brand/5" />
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted">Available balance</p>
          <p className="num mt-1 truncate text-3xl font-semibold tracking-tight" data-testid="credits-balance">
            {rupees(balancePaise)}
          </p>
        </div>
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-panel text-brand shadow-sm" aria-hidden>
          <Wallet size={20} />
        </span>
      </div>
      <p className="relative mt-3 text-xs leading-relaxed text-muted">Paid AI providers draw from this balance. Gemini keeps using its own key when the balance is empty.</p>
      {testMode && (
        <p className="relative mt-3 inline-flex items-center gap-1.5 rounded-full bg-signal-tint px-2.5 py-1 text-xs font-medium text-signal-ink">
          <span className="size-1.5 rounded-full bg-signal" aria-hidden />
          Test mode: no real money moves
        </p>
      )}
    </div>
  );
}

function AmountPicker({ amountText, setAmountText, error, disabled, min, max }: { amountText: string; setAmountText: (v: string) => void; error: string | null; disabled: boolean; min: number; max: number }) {
  const typed = Number(amountText.replace(/,/g, ''));
  return (
    <div className="space-y-3">
      <div role="group" aria-label="Quick amounts" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {PRESET_AMOUNTS_INR.map((inr) => {
          const on = typed === inr;
          return (
            <button
              key={inr}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              onClick={() => setAmountText(String(inr))}
              className={clsx(
                'btn-press num h-11 rounded-lg border text-[15px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-55',
                on ? 'border-brand bg-brand-tint text-ink ring-1 ring-brand' : 'border-line bg-panel hover:border-line2 hover:bg-panel2',
              )}
            >
              {rupeesShort(inr)}
            </button>
          );
        })}
      </div>
      <Field label="Or type an amount" error={error} hint={error ? undefined : `From ${rupeesShort(min)} to ${rupeesShort(max)}.`}>
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            ₹
          </span>
          <Input
            inputMode="decimal"
            autoComplete="off"
            value={amountText}
            disabled={disabled}
            onChange={(e) => setAmountText(e.target.value)}
            placeholder="500"
            aria-invalid={error ? true : undefined}
            className="num !pl-7 text-base"
            data-testid="credits-amount"
          />
        </div>
      </Field>
    </div>
  );
}

function SummaryRow({ label, value, note, strong }: { label: string; value: string; note?: string; strong?: boolean }) {
  return (
    <div className={clsx('flex items-baseline justify-between gap-4 px-3.5 py-2.5', strong && 'border-t border-line text-[15px] font-semibold')}>
      <dt className={clsx(!strong && 'text-muted')}>
        {label}
        {note && <span className="block text-xs font-normal text-faint">{note}</span>}
      </dt>
      <dd className="num shrink-0">{value}</dd>
    </div>
  );
}

function OrderSummary({ inr, inrPerUsd }: { inr: number | null; inrPerUsd: number }) {
  return (
    <dl className="overflow-hidden rounded-lg border border-line bg-panel2/60 text-sm" aria-label="Order summary">
      <SummaryRow label="Credits added" value={inr === null ? '—' : rupees(Math.round(inr * 100))} />
      <SummaryRow label="Covers about" value={inr === null ? '—' : usdFor(inr, inrPerUsd)} note={`of AI usage, at ₹${inrPerUsd} per US dollar`} />
      <SummaryRow label="You pay" value={inr === null ? '—' : rupees(Math.round(inr * 100))} strong />
    </dl>
  );
}

function Activity({ items }: { items: WalletData['transactions'] }) {
  return (
    <section aria-labelledby="credits-activity">
      <h3 id="credits-activity" className="mb-2 text-sm font-semibold">
        Recent activity
      </h3>
      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-4 py-5 text-center text-sm text-muted">Nothing yet. Top-ups and AI usage will show up here.</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line">
          {items.map((t, i) => (
            <li key={`${t.createdAt}-${i}`} className="flex items-center gap-3 px-3 py-2.5">
              <span className={clsx('grid size-8 shrink-0 place-items-center rounded-full', t.type === 'topup' ? 'bg-ok-tint text-ok' : 'bg-panel2 text-muted')} aria-hidden>
                {t.type === 'topup' ? <Plus size={15} /> : <Sparkles size={14} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{t.description}</span>
                <span className="block text-xs text-muted">{formatWhen(t.createdAt)}</span>
              </span>
              <span className="shrink-0 text-right">
                <span className={clsx('num block text-[13.5px]', t.type === 'topup' && 'text-ok')}>{signedRupees(t.amountPaise)}</span>
                <span className="block text-xs text-faint">Balance {rupees(t.balancePaise)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A centred message for the steps where the person only waits. */
function Waiting({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="status" className="flex flex-col items-center px-2 py-10 text-center">
      <span className="grid size-14 place-items-center rounded-full bg-brand-tint text-brand">
        <Loader2 size={26} className="animate-spin" aria-hidden />
      </span>
      <p className="mt-4 text-base font-semibold">{title}</p>
      <p className="mt-1 max-w-xs text-sm text-muted">{children}</p>
    </div>
  );
}

function Receipt({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="overflow-hidden rounded-lg border border-line text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-baseline justify-between gap-4 border-b border-line px-3.5 py-2.5 last:border-b-0">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-all text-right font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Success({ phase }: { phase: Extract<Phase, { name: 'done' }> }) {
  return (
    <div className="space-y-5">
      <div role="status" className="flex flex-col items-center px-2 pt-6 text-center">
        <span className="pop-in grid size-16 place-items-center rounded-full bg-ok-tint text-ok">
          <CheckCircle2 size={34} aria-hidden />
        </span>
        <p className="mt-4 text-xl font-semibold">{rupees(phase.amountPaise)} added</p>
        <p className="mt-1 text-sm text-muted">Your credits are ready to use.</p>
      </div>
      <Receipt
        rows={[
          ['New balance', rupees(phase.balancePaise)],
          ['Amount paid', rupees(phase.amountPaise)],
          ['Paid on', formatWhen(phase.at)],
          ['Payment reference', phase.payment.paymentId],
        ]}
      />
    </div>
  );
}

function Unconfirmed({ phase }: { phase: Extract<Phase, { name: 'unconfirmed' }> }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-col items-center px-2 pt-4 text-center">
        <span className="grid size-14 place-items-center rounded-full bg-signal-tint text-signal-ink">
          <CircleAlert size={28} aria-hidden />
        </span>
        {phase.retry ? (
          <>
            <p className="mt-4 text-lg font-semibold">We have not confirmed your payment yet</p>
            <p className="mt-1 max-w-sm text-sm text-muted">Your {rupees(phase.amountPaise)} credits are added as soon as Razorpay confirms the payment. Press “Check again” in a minute. Nothing is charged twice.</p>
          </>
        ) : (
          <>
            <p className="mt-4 text-lg font-semibold">This payment could not be verified</p>
            <p className="mt-1 max-w-sm text-sm text-muted">No credits were added. Trying again here will not change that.</p>
          </>
        )}
      </div>
      <Notice tone="danger" title="What we were told">
        {phase.message}
      </Notice>
      <Receipt rows={[['Payment reference', phase.payment.paymentId]]} />
      <p className="text-xs text-muted">
        {phase.retry
          ? 'If you were charged, do not pay again: press “Check again”. If it keeps failing, keep the payment reference above and ask whoever runs this server to look it up in Razorpay.'
          : 'If you were charged, keep the payment reference above and ask whoever runs this server to look it up in Razorpay.'}
      </p>
    </div>
  );
}

/* ------------------------------ the wallet ------------------------------ */

export function CreditsWallet() {
  const { api, can, wid } = useWs();
  const { user } = useSession();
  const queryClient = useQueryClient();
  const wallet = useWQuery<WalletData>('/credits', { poll: 20_000 });
  const [open, setOpen] = useState(false);
  const [amountText, setAmountText] = useState('500');
  const [phase, setPhase] = useState<Phase>({ name: 'choose' });
  const [note, setNote] = useState<Note | null>(null);
  /** One top-up attempt: Razorpay can report a failed try and then a good one, and can close the window after either. */
  const attempt = useRef<{ done: boolean; failure: string | null } | null>(null);
  const admin = can('admin');

  const data = wallet.data;
  const min = data?.minTopupInr ?? 100;
  const max = data?.maxTopupInr ?? 100_000;
  const check = checkAmount(amountText, min, max);
  const canPay = Boolean(admin && data?.paymentsEnabled && data.testMode);
  const busy = phase.name === 'opening' || phase.name === 'checkout' || phase.name === 'confirming';

  const refreshWallet = () => queryClient.invalidateQueries({ queryKey: ['w', wid, '/credits'] });

  const confirm = async (payment: RazorpayPayment, amountPaise: number) => {
    setPhase({ name: 'confirming', payment, amountPaise });
    try {
      const after = await api.post<WalletData>('/credits/verify', { orderId: payment.orderId, paymentId: payment.paymentId, signature: payment.signature });
      void refreshWallet();
      setPhase({ name: 'done', payment, amountPaise, balancePaise: after.balancePaise, at: new Date().toISOString() });
    } catch (e) {
      setPhase({ name: 'unconfirmed', payment, amountPaise, message: errorText(e), retry: canRetry(e) });
    }
  };

  const pay = async () => {
    if (!check.ok) return;
    setNote(null);
    setPhase({ name: 'opening' });
    try {
      await loadRazorpay();
      const order = await api.post<{ orderId: string; amountPaise: number; currency: string; keyId: string }>('/credits/order', { amountInr: check.inr });
      const mine = { done: false, failure: null as string | null };
      attempt.current = mine;
      openCheckout(order, { name: user?.name, email: user?.email }, {
        paid: (payment) => {
          if (mine.done) return;
          mine.done = true;
          void confirm(payment, order.amountPaise);
        },
        failed: (reason) => {
          mine.failure = reason;
        },
        dismissed: () => {
          if (mine.done) return;
          mine.done = true;
          setNote(
            mine.failure
              ? { tone: 'danger', title: 'The payment did not go through', text: `${mine.failure} Nothing was added to your credits and you can try again.` }
              : { tone: 'info', title: 'Checkout closed', text: 'You have not been charged.' },
          );
          setPhase({ name: 'choose' });
        },
      });
      setPhase((p) => (p.name === 'opening' ? { name: 'checkout' } : p));
    } catch (e) {
      setNote({ tone: 'danger', title: 'Checkout could not be opened', text: errorText(e) });
      setPhase({ name: 'choose' });
    }
  };

  const close = () => {
    setOpen(false); // the dialog is locked while a payment is in the middle of happening, so this is not reached then
    if (phase.name === 'done') setPhase({ name: 'choose' });
    setNote(null);
  };

  const balance = data?.balancePaise;

  let body: ReactNode;
  let footer: ReactNode;
  if (wallet.isLoading) {
    body = <Loading label="Loading wallet…" />;
  } else if (wallet.isError || !data) {
    body = (
      <Notice tone="danger" title="Wallet unavailable">
        {errorText(wallet.error)}
      </Notice>
    );
  } else if (phase.name === 'opening') {
    body = <Waiting title="Opening secure checkout…">This takes a moment. Please keep this window open.</Waiting>;
  } else if (phase.name === 'checkout') {
    body = <Waiting title="Complete your payment">Finish paying in the Razorpay window. Close it any time to come back here; you will not be charged unless you pay.</Waiting>;
  } else if (phase.name === 'confirming') {
    body = <Waiting title="Confirming your payment…">Razorpay is confirming {rupees(phase.amountPaise)}. Please do not close this window.</Waiting>;
  } else if (phase.name === 'done') {
    body = <Success phase={phase} />;
    footer = (
      <Button variant="primary" className="w-full sm:w-auto" onClick={close}>
        Done
      </Button>
    );
  } else if (phase.name === 'unconfirmed') {
    body = <Unconfirmed phase={phase} />;
    footer = (
      <>
        <Button variant={phase.retry ? 'secondary' : 'primary'} onClick={() => setPhase({ name: 'choose' })}>
          Back to top-up
        </Button>
        {phase.retry && (
          <Button variant="primary" onClick={() => void confirm(phase.payment, phase.amountPaise)}>
            Check again
          </Button>
        )}
      </>
    );
  } else {
    body = (
      <div className="space-y-5">
        <BalanceCard balancePaise={data.balancePaise} testMode={data.testMode} />
        {!admin && (
          <Notice tone="info" title="Ask a workspace admin to top up">
            Only workspace admins can add credits.
          </Notice>
        )}
        {admin && !data.paymentsEnabled && (
          <Notice tone="signal" title="Payments are not set up on this server">
            Set <code>RAZORPAY_KEY_ID</code> and <code>RAZORPAY_KEY_SECRET</code> on the server to turn on checkout.
          </Notice>
        )}
        {admin && data.paymentsEnabled && !data.testMode && (
          <Notice tone="signal" title="Test keys needed">
            This server only takes Razorpay test-mode keys for now. Use keys that start with <code>rzp_test_</code>.
          </Notice>
        )}
        {note && (
          <Notice tone={note.tone} title={note.title}>
            {note.text}
          </Notice>
        )}
        {canPay && (
          <form
            id="credits-topup-form"
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void pay();
            }}
          >
            <h3 className="text-sm font-semibold">Add credits</h3>
            <AmountPicker amountText={amountText} setAmountText={setAmountText} error={check.ok ? null : check.message} disabled={false} min={min} max={max} />
            <OrderSummary inr={check.ok ? check.inr : null} inrPerUsd={data.inrPerUsd} />
          </form>
        )}
        <Activity items={data.transactions} />
      </div>
    );
    if (canPay) {
      footer = (
        <div className="w-full space-y-2">
          <Button type="submit" form="credits-topup-form" variant="primary" icon={<Lock size={15} />} disabled={!check.ok} className="min-h-11 w-full text-[15px]" data-testid="credits-pay">
            {check.ok ? `Pay ${rupees(Math.round(check.inr * 100))}` : 'Pay'}
          </Button>
          <p className="flex items-center justify-center gap-1.5 text-center text-xs text-muted">
            <ShieldCheck size={14} className="shrink-0 text-ok" aria-hidden />
            You pay in Razorpay’s secure window. Your card, UPI and bank details never reach AgentHive.
          </p>
        </div>
      );
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setNote(null);
          setOpen(true);
        }}
        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-xs font-medium text-text transition-colors hover:border-line2 hover:bg-panel2 sm:px-3"
        aria-label={balance === undefined ? 'AI credits' : `AI credits: ${rupees(balance)}`}
        title={wallet.isError ? errorText(wallet.error) : 'AI credits'}
        data-testid="credits-wallet-button"
      >
        <Wallet size={15} className="text-brand" />
        <span className="hidden sm:inline">Credits</span>
        <span className="num">{balance === undefined ? (wallet.isError ? '—' : '…') : rupees(balance)}</span>
        {admin && <Plus size={13} className="text-muted" />}
      </button>
      <Modal open={open} onClose={close} locked={busy} title="AI credits" width="max-w-lg" footer={footer}>
        {body}
      </Modal>
    </>
  );
}
