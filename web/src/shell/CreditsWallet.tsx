import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Coins, Plus, Wallet } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import { errorText } from '../lib/api';
import { Button, Field, Input, Loading, Notice } from '../ui/kit';
import { Modal } from '../ui/overlay';

interface WalletData {
  balancePaise: number;
  currency: 'INR';
  inrPerUsd: number;
  paymentsEnabled: boolean;
  transactions: { type: 'topup' | 'usage'; amountPaise: number; balancePaise: number; description: string; createdAt: string }[];
}

interface RazorpayResult {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface RazorpayCheckout {
  open(): void;
  on(event: 'payment.failed', handler: (response: { error?: { description?: string } }) => void): void;
}

declare global {
  interface Window {
    Razorpay?: new (options: {
      key: string;
      amount: number;
      currency: string;
      name: string;
      description: string;
      order_id: string;
      handler: (response: RazorpayResult) => void;
      prefill?: { name?: string; email?: string };
      theme: { color: string };
    }) => RazorpayCheckout;
  }
}

const rupees = (paise: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(paise / 100);

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-razorpay-checkout]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Razorpay checkout could not be loaded. Check your connection and try again.')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.dataset.razorpayCheckout = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Razorpay checkout could not be loaded. Check your connection and try again.'));
    document.body.appendChild(script);
  });
}

export function CreditsWallet() {
  const { api, can, wid } = useWs();
  const { user } = useSession();
  const queryClient = useQueryClient();
  const wallet = useWQuery<WalletData>('/credits', { poll: 20_000 });
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('500');
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');
  const admin = can('admin');

  const refreshWallet = () => queryClient.invalidateQueries({ queryKey: ['w', wid, '/credits'] });

  const pay = async () => {
    const amountInr = Number(amount);
    if (!Number.isFinite(amountInr) || amountInr < 100 || amountInr > 100000) {
      setError('Enter an amount between ₹100 and ₹100,000.');
      return;
    }
    setPaying(true);
    setError('');
    try {
      await loadRazorpay();
      if (!window.Razorpay) throw new Error('Razorpay checkout did not initialize. Reload and try again.');
      const order = await api.post<{ orderId: string; amountPaise: number; currency: string; keyId: string }>('/credits/order', { amountInr });
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amountPaise,
        currency: order.currency,
        name: 'AgentHive',
        description: 'AI credits top-up',
        order_id: order.orderId,
        prefill: { name: user?.name, email: user?.email },
        theme: { color: '#0E8A6B' },
        handler: async (result) => {
          setPaying(true);
          setError('');
          try {
            await api.post('/credits/verify', {
              orderId: result.razorpay_order_id,
              paymentId: result.razorpay_payment_id,
              signature: result.razorpay_signature,
            });
            await refreshWallet();
            setOpen(false);
          } catch (e) {
            setError(errorText(e));
          } finally {
            setPaying(false);
          }
        },
      });
      checkout.on('payment.failed', (result) => {
        setError(result.error?.description || 'Payment failed. Your wallet has not been credited.');
        setPaying(false);
      });
      checkout.open();
      setPaying(false);
    } catch (e) {
      setError(errorText(e));
      setPaying(false);
    }
  };

  const balance = wallet.data?.balancePaise;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError('');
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
      <Modal
        open={open}
        onClose={() => {
          if (!paying) setOpen(false);
        }}
        title="AI credits"
        description="Top up your workspace balance to keep using AI providers. Paid-provider usage is estimated from reported costs or token pricing. Gemini continues using its configured API key when the wallet is empty."
        width="max-w-md"
        footer={
          admin ? (
            <Button variant="primary" icon={<Plus size={15} />} loading={paying} disabled={!wallet.data?.paymentsEnabled || wallet.isLoading} onClick={() => void pay()}>
              Continue to secure checkout
            </Button>
          ) : undefined
        }
      >
        {wallet.isLoading ? (
          <Loading label="Loading wallet…" />
        ) : wallet.isError ? (
          <Notice tone="danger" title="Wallet unavailable">{errorText(wallet.error)}</Notice>
        ) : (
          <div className="space-y-4">
            <div className="rounded-lg border border-line bg-panel2 p-4">
              <p className="text-xs text-muted">Available balance</p>
              <p className="num mt-1 text-2xl font-semibold">{rupees(wallet.data!.balancePaise)}</p>
            </div>
            {!admin && <Notice tone="info" title="Ask a workspace admin to top up">Only workspace admins can add credits.</Notice>}
            {admin && !wallet.data!.paymentsEnabled && (
              <Notice tone="signal" title="Razorpay test mode is not configured">
                Set <code>RAZORPAY_KEY_ID</code> and <code>RAZORPAY_KEY_SECRET</code> on the server to enable checkout.
              </Notice>
            )}
            {admin && wallet.data!.paymentsEnabled && (
              <Field label="Top-up amount (INR)" hint={`Minimum ₹100. Usage is deducted at the server rate of ₹${wallet.data!.inrPerUsd} per US dollar.`}>
                <Input type="number" min={100} max={100000} step={1} value={amount} onChange={(e) => setAmount(e.target.value)} />
              </Field>
            )}
            {error && <Notice tone="danger" title="Payment could not be completed">{error}</Notice>}
            {wallet.data!.transactions.length > 0 && (
              <div>
                <h3 className="mb-2 text-sm font-medium">Recent activity</h3>
                <ul className="divide-y divide-line rounded-md border border-line">
                  {wallet.data!.transactions.map((transaction, index) => (
                    <li key={`${transaction.createdAt}-${index}`} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                      <span className="flex min-w-0 items-center gap-2">
                        <Coins size={14} className={transaction.type === 'topup' ? 'text-ok' : 'text-muted'} />
                        <span className="truncate">{transaction.description}</span>
                      </span>
                      <span className="num shrink-0">{rupees(transaction.amountPaise)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
