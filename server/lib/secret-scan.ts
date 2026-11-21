/**
 * A last line of defence for anything the AI says to a customer: if a reply contains something shaped like a password,
 * API key or token, it is blanked out before it is sent. The AI never sees these (stored credentials are not put in its
 * prompts), so this is a backstop against a customer tricking it, or a key pasted into a knowledge note, leaking out.
 */
const PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'Google AI key', re: /\bAQ\.[A-Za-z0-9_-]{30,}/g },
  { kind: 'OpenAI-style key', re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { kind: 'Stripe or Razorpay key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b|\brzp_(?:live|test)_[A-Za-z0-9]{8,}\b/g },
  { kind: 'Telegram bot token', re: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g },
  { kind: 'Meta access token', re: /\b(?:EAA|IGAA|IGQV)[A-Za-z0-9_-]{40,}/g },
  { kind: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { kind: 'Twilio key', re: /\b(?:SK|AC)[0-9a-f]{32}\b/g },
  { kind: 'AWS key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'Private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { kind: 'Sign-in token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/gi },
  { kind: 'Password in a link', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@[^\s]+/gi },
];

export interface ScrubResult {
  text: string;
  /** What kinds of secret were removed (empty when the text was clean). */
  found: string[];
}

/** `exact` are values that must never appear as they are (the server's own master secret, its platform AI key…). */
export function scrubSecrets(text: string, exact: (string | undefined | null)[] = []): ScrubResult {
  let out = String(text ?? '');
  const found = new Set<string>();
  for (const v of exact) {
    if (v && v.length >= 12 && out.includes(v)) {
      out = out.split(v).join('[removed]');
      found.add('A stored secret');
    }
  }
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(out)) {
      re.lastIndex = 0;
      out = out.replace(re, '[removed]');
      found.add(kind);
    }
  }
  return { text: out, found: [...found] };
}

/** Cleans every text value inside an object or list (what an AI chose to send through an app). */
export function scrubDeep<T>(value: T, exact: (string | undefined | null)[] = []): { value: T; found: string[] } {
  const found = new Set<string>();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      const r = scrubSecrets(v, exact);
      r.found.forEach((f) => found.add(f));
      return r.text;
    }
    if (depth > 6) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, depth + 1)]));
    return v;
  };
  const out = walk(value, 0) as T;
  return { value: out, found: [...found] };
}
