/** Razorpay's checkout window, loaded on demand. The server creates the order and checks the payment; this only opens the window. */

export interface RazorpayPayment {
  orderId: string;
  paymentId: string;
  signature: string;
}

interface RazorpaySuccess {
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
      handler: (response: RazorpaySuccess) => void;
      prefill?: { name?: string; email?: string };
      theme: { color: string };
      modal?: { ondismiss?: () => void; confirm_close?: boolean };
    }) => RazorpayCheckout;
  }
}

const SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';
const UNREACHABLE = 'Razorpay checkout could not be loaded. Check your connection and try again.';

export function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-razorpay-checkout]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(UNREACHABLE)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.dataset.razorpayCheckout = 'true';
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove(); // so the next try loads it again instead of waiting on a script that failed
      reject(new Error(UNREACHABLE));
    };
    document.body.appendChild(script);
  });
}

export interface CheckoutOrder {
  keyId: string;
  orderId: string;
  amountPaise: number;
  currency: string;
}

export interface CheckoutEvents {
  /** The person paid. The server must still confirm it before any credit is added. */
  paid(payment: RazorpayPayment): void;
  /**
   * A try failed. Razorpay keeps its window open so the person can pick another way to pay, so this is not the end:
   * either `paid` or `dismissed` still follows.
   */
  failed(reason: string): void;
  /** The window was closed without a payment. */
  dismissed(): void;
}

export function openCheckout(order: CheckoutOrder, who: { name?: string; email?: string }, on: CheckoutEvents): void {
  if (!window.Razorpay) throw new Error('Razorpay checkout did not initialize. Reload and try again.');
  const checkout = new window.Razorpay({
    key: order.keyId,
    amount: order.amountPaise,
    currency: order.currency,
    name: 'AgentHive',
    description: 'AI credits top-up',
    order_id: order.orderId,
    prefill: { name: who.name, email: who.email },
    theme: { color: '#0E8A6B' },
    modal: { ondismiss: () => on.dismissed(), confirm_close: true },
    handler: (r) => on.paid({ orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature }),
  });
  checkout.on('payment.failed', (r) => on.failed(r.error?.description || 'The payment did not go through.'));
  checkout.open();
}
