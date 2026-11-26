import { useSyncExternalStore } from 'react';
import { store } from './storage';

/**
 * AgentHive counts AI costs in US dollars (that is what Google bills in). What you SEE is converted using a rate you can edit,
 * because there is no live exchange-rate feed here. The starting rates are approximate: set today's rate if you need it exact.
 */
export interface CurrencyInfo {
  code: string;
  symbol: string;
  name: string;
  locale: string;
  /** How many of this currency one US dollar buys (a starting value, not a live rate). */
  perUsd: number;
}

export const CURRENCIES: CurrencyInfo[] = [
  { code: 'INR', symbol: '₹', name: 'Indian rupee', locale: 'en-IN', perUsd: 90 },
  { code: 'USD', symbol: '$', name: 'US dollar', locale: 'en-US', perUsd: 1 },
  { code: 'EUR', symbol: '€', name: 'Euro', locale: 'de-DE', perUsd: 0.86 },
  { code: 'GBP', symbol: '£', name: 'British pound', locale: 'en-GB', perUsd: 0.76 },
  { code: 'AED', symbol: 'د.إ', name: 'UAE dirham', locale: 'en-AE', perUsd: 3.6725 },
  { code: 'SGD', symbol: 'S$', name: 'Singapore dollar', locale: 'en-SG', perUsd: 1.3 },
  { code: 'AUD', symbol: 'A$', name: 'Australian dollar', locale: 'en-AU', perUsd: 1.52 },
  { code: 'CAD', symbol: 'C$', name: 'Canadian dollar', locale: 'en-CA', perUsd: 1.38 },
];
export const DEFAULT_CURRENCY = 'INR';

interface State {
  code: string;
  /** Rates the person edited, by currency code. */
  rates: Record<string, number>;
}

const KEY = 'ah.currency';
const info = (code: string) => CURRENCIES.find((c) => c.code === code) ?? CURRENCIES[0]!;

function load(): State {
  const s = store.json<Partial<State>>(KEY, {});
  const code = CURRENCIES.some((c) => c.code === s.code) ? (s.code as string) : DEFAULT_CURRENCY;
  const rates: Record<string, number> = {};
  for (const [k, v] of Object.entries(s.rates ?? {})) if (CURRENCIES.some((c) => c.code === k) && Number.isFinite(v) && v > 0 && v < 1e7) rates[k] = v;
  return { code, rates };
}

let state: State = load();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const persist = () => store.setJson(KEY, state);

export const currencyCode = () => state.code;
export const rateFor = (code: string) => state.rates[code] ?? info(code).perUsd;
export const rateIsCustom = (code: string) => state.rates[code] !== undefined;

export function setCurrency(code: string) {
  if (!CURRENCIES.some((c) => c.code === code) || code === state.code) return;
  state = { ...state, code };
  persist();
  emit();
}
/** Pass null to go back to the starting rate. */
export function setRate(code: string, perUsd: number | null) {
  const rates = { ...state.rates };
  if (perUsd === null) delete rates[code];
  else if (Number.isFinite(perUsd) && perUsd > 0 && perUsd < 1e7) rates[code] = perUsd;
  else return;
  state = { ...state, rates };
  persist();
  emit();
}

export const fromUsd = (usd: number) => usd * rateFor(state.code);
export const toUsd = (amount: number) => amount / rateFor(state.code);
/** What goes in a "limit" box: the stored dollars, shown in the chosen currency, without float noise. */
export const amountField = (usd: number | null | undefined) => (usd == null ? '' : String(Math.round(fromUsd(usd) * 100) / 100));
/** What goes back to the server: dollars, to 4 places. */
export const usdFromField = (text: string) => Math.round(toUsd(Number(text)) * 10000) / 10000;

export function formatMoney(usd: number | null | undefined, code = state.code, rate = rateFor(code)): string {
  const c = info(code);
  const n = (usd ?? 0) * rate;
  const fmt = (v: number, digits: number) => v.toLocaleString(c.locale, { style: 'currency', currency: c.code, minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (n === 0) return fmt(0, 2);
  if (n < 0.01) return `<${fmt(0.01, 2)}`;
  return fmt(n, n < 100 ? 2 : 0);
}

/** Formats wallet credit balances with sub-cent clarity while spending happens in real time. */
export function formatWalletMoney(usd: number | null | undefined, code = state.code, rate = rateFor(code)): string {
  const c = info(code);
  const abs = Math.max(0, Number(usd ?? 0) || 0) * rate;
  const fmt = (v: number, digits: number) =>
    v.toLocaleString(c.locale, { style: 'currency', currency: c.code, minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (abs === 0) return fmt(0, 2);
  if (abs < 0.01) return fmt(abs, 4);
  if (abs < 10) return fmt(abs, 3);
  return fmt(abs, 2);
}

/** Formats a real-time credit delta (e.g. -₹0.0125 or +₹500.00). */
export function formatCreditDelta(deltaUsd: number, code = state.code, rate = rateFor(code)): string {
  const c = info(code);
  const sign = deltaUsd < 0 ? '-' : deltaUsd > 0 ? '+' : '';
  const abs = Math.abs(deltaUsd) * rate;
  const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  const formatted = abs.toLocaleString(c.locale, { style: 'currency', currency: c.code, minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${sign}${formatted}`;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

export function useCurrency() {
  const s = useSyncExternalStore(subscribe, snapshot, snapshot);
  const c = info(s.code);
  return { code: s.code, symbol: c.symbol, name: c.name, rate: s.rates[s.code] ?? c.perUsd, custom: s.rates[s.code] !== undefined, setCurrency, setRate, key: `${s.code}:${s.rates[s.code] ?? ''}` };
}

/** For tests. */
export function resetCurrencyForTests() {
  state = load();
  emit();
}
