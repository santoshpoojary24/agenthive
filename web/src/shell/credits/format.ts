/** Money and date words for the credits screens. Plain functions, so they can be tested without a browser. */

/** The quick amounts offered on the top-up screen (in rupees). */
export const PRESET_AMOUNTS_INR = [500, 1000, 2000, 5000] as const;

const inr2 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inr0 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 0 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** "₹1,250.50" from paise. */
export const rupees = (paise: number): string => inr2.format(paise / 100);
/** "₹1,250" from whole rupees (for buttons and limits). */
export const rupeesShort = (inr: number): string => inr0.format(inr);
/** "+₹500.00" or "−₹0.12": a movement of money with its direction spelled out. */
export const signedRupees = (paise: number): string => `${paise < 0 ? '−' : '+'}${inr2.format(Math.abs(paise) / 100)}`;
/** What an amount of rupees buys in AI usage, in US dollars, at the server's rate. */
export const usdFor = (inr: number, inrPerUsd: number): string => usd.format(inrPerUsd > 0 ? inr / inrPerUsd : 0);
/** "1 Dec, 3:40 pm" in the viewer's time zone; empty when the date cannot be read. */
export const formatWhen = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : when.format(d);
};

export type AmountCheck = { ok: true; inr: number } | { ok: false; message: string | null };

/**
 * What was typed in the amount box. Nothing typed is not an error (no message yet); anything else that cannot be paid says why.
 * Rupees with up to two decimals, commas allowed ("1,000"), within the limits the server reports.
 */
export function checkAmount(text: string, min: number, max: number): AmountCheck {
  const t = text.trim().replace(/,/g, '').replace(/^₹\s*/, '');
  if (!t) return { ok: false, message: null };
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return { ok: false, message: 'Enter an amount in rupees, like 500.' };
  const inr = Number(t);
  if (inr < min) return { ok: false, message: `The smallest top-up is ${rupeesShort(min)}.` };
  if (inr > max) return { ok: false, message: `The largest top-up is ${rupeesShort(max)}.` };
  return { ok: true, inr };
}
