/**
 * Password rules: long enough, not on the lists attackers try first, and not built from the person's own details.
 * Length is what matters most, so there are no "must contain a symbol" rules, and a long sentence is welcome.
 */
export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 200;

// The most reused passwords, lower-cased. Anything ten characters or longer that appears here is refused.
const COMMON = new Set(
  `password12 password123 password1234 password12345 passw0rd123 qwertyuiop qwerty1234 qwerty12345 qwerty123456 1234567890 12345678910 0123456789 123456789a
  1q2w3e4r5t 1qaz2wsx3e q1w2e3r4t5 abcdefghij abcd123456 iloveyou12 iloveyou123 welcome123 welcome1234 letmein1234 letmein123 administrator admin12345 admin123456
  changeme123 changeme1234 trustno1234 monkey12345 dragon12345 football123 baseball123 superman123 princess123 sunshine123 mypassword1 mypassword123 whatever123
  passwordpassword qwertyqwerty asdfghjkl1 asdfghjklz zxcvbnm123 9876543210 1111111111 0000000000 aaaaaaaaaa agenthive1 agenthive123 agenthive12 india12345 india123456
  namaste123 krishna123 ganesh1234 shiva12345 lakshmi123 abcdefgh12 password!1 password@1 password@123 password#123 p@ssw0rd123 p@ssword123 admin@12345`
    .split(/\s+/)
    .filter(Boolean),
);

export function checkPassword(password: string, ctx: { email?: string; name?: string } = {}): string | null {
  if (password.length < MIN_PASSWORD) return `Use a password with at least ${MIN_PASSWORD} characters. A few random words strung together works well.`;
  if (password.length > MAX_PASSWORD) return 'That password is too long.';
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return 'That password is one of the most common ones, so it is guessed first. Choose something different.';
  if (new Set(lower).size <= 3) return 'That password repeats too much. Choose something harder to guess.';
  if (/^(?:0123456789|1234567890|abcdefghij|qwertyuiop|asdfghjklz?)+$/.test(lower)) return 'That password is a keyboard or number pattern. Choose something harder to guess.';
  const local = (ctx.email ?? '').split('@')[0]?.toLowerCase() ?? '';
  const parts = [local, ...local.split(/[^a-z0-9]+/)].filter((p) => p.length >= 5);
  if (parts.some((p) => lower.includes(p))) return 'Do not use your email address in your password.';
  const first = (ctx.name ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (first.length >= 4 && lower === first) return 'Do not use just your name as your password.';
  return null;
}
