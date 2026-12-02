import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Eye, EyeOff } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorText } from '../lib/api';
import { useSession } from '../lib/session';
import type { User, Workspace } from '../lib/types';
import { Button, Field, Input, Notice, Loading } from '../ui/kit';
import { HiveHero } from '../ui/art';

export function AuthFrame({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside className="relative hidden overflow-hidden bg-rail p-12 text-white lg:flex lg:flex-col lg:justify-between">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-[10px] bg-brand">
            <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden>
              <path d="M16 6.5l8 4.6v9.8l-8 4.6-8-4.6v-9.8z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
              <circle cx="16" cy="16" r="2.7" fill="#F2A516" />
            </svg>
          </span>
          <span className="font-display text-xl font-semibold">AgentHive</span>
        </div>
        <div className="page-enter relative z-10 max-w-md">
          <h2 className="font-display text-[2.6rem] font-semibold leading-[1.08] tracking-tight">Hire AI employees who actually do the work.</h2>
          <ul className="mt-8 space-y-4 text-[16px] text-white/75">
            <li>They answer your customers on Instagram, WhatsApp and email, in your voice.</li>
            <li>They use your apps for you, and ask before anything important.</li>
            <li>They keep working on schedules and triggers while you are away.</li>
          </ul>
        </div>
        <HiveHero className="pointer-events-none absolute -bottom-24 -right-24 w-[25rem] opacity-90 [mask-image:linear-gradient(to_bottom,transparent_6%,black_30%)] xl:w-[29rem]" />
        <p className="relative z-10 max-w-[15rem] text-sm text-white/50">Your data stays in your workspace. Credentials are encrypted.</p>
      </aside>
      <main className="flex items-center justify-center px-5 py-10">
        <div className="page-enter w-full max-w-[26rem]">
          <div className="mb-8 flex items-center gap-2 lg:hidden">
            <span className="grid size-8 place-items-center rounded-[9px] bg-brand">
              <svg viewBox="0 0 32 32" width="20" height="20" aria-hidden>
                <path d="M16 6.5l8 4.6v9.8l-8 4.6-8-4.6v-9.8z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
                <circle cx="16" cy="16" r="2.7" fill="#F2A516" />
              </svg>
            </span>
            <span className="font-display text-lg font-semibold">AgentHive</span>
          </div>
          <h1 className="text-[2rem] font-semibold">{title}</h1>
          {subtitle && <p className="mt-1.5 text-[15px] text-muted">{subtitle}</p>}
          <div className="mt-7">{children}</div>
          {footer && <div className="mt-6 text-sm text-muted">{footer}</div>}
          <div className="mt-6 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-4 text-xs text-faint">
            <Link to="/cookies" className="hover:text-ink hover:underline">Cookie Choices &amp; Opt-Out</Link>
            <Link to="/consent" className="hover:text-ink hover:underline">Privacy &amp; Data Rights</Link>
            <Link to="/privacy" className="hover:text-ink hover:underline">Privacy Policy</Link>
            <Link to="/terms" className="hover:text-ink hover:underline">Terms</Link>
          </div>
        </div>
      </main>
    </div>
  );
}

const useAuthConfig = () => useQuery({ queryKey: ['auth-config'], queryFn: () => api.get<{ signupOpen: boolean; firstRun: boolean; googleLogin: boolean }>('/auth/config'), staleTime: 30_000 });

function GoogleButton({ next }: { next: string }) {
  return (
    <a href={`/api/auth/google/start?returnTo=${encodeURIComponent(next)}`} className="flex h-[var(--ctl-h)] items-center justify-center gap-2.5 rounded-md border border-line2 bg-panel text-sm font-medium transition-colors hover:bg-panel2">
      <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden>
        <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.5 5.8c4.4-4.1 6.8-10.1 6.8-17.2z" />
        <path fill="#FBBC05" d="M10.5 28.7a14.5 14.5 0 0 1 0-9.4l-7.9-6.1a24 24 0 0 0 0 21.6l7.9-6.1z" />
        <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.9 2.3-8.4 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z" />
      </svg>
      Continue with Google
    </a>
  );
}
const OrDivider = () => (
  <div className="my-5 flex items-center gap-3 text-xs text-faint">
    <span className="h-px flex-1 bg-line" />
    or use your email
    <span className="h-px flex-1 bg-line" />
  </div>
);

function useAfterAuth() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { setMe } = useSession();
  const [sp] = useSearchParams();
  const next = sp.get('next');
  return (me: { user: User; workspaces: Workspace[] }) => {
    setMe(me);
    void qc.invalidateQueries({ queryKey: ['consent'] });
    const safe = next && next.startsWith('/') && !next.startsWith('//') ? next : null;
    nav(safe ?? (me.workspaces[0] ? `/w/${me.workspaces[0].id}` : '/welcome'), { replace: true });
  };
}

type LoginResult = { user: User; workspaces: Workspace[]; recoveryCodesLeft?: number } | { needsTwoFactor: true; challenge: string };

export function Login() {
  const { user, loading } = useSession();
  const cfg = useAuthConfig();
  const [sp] = useSearchParams();
  const after = useAfterAuth();
  // Coming back from "forgot password" (or from the link on this page), the email is already filled in.
  const carried = (useLocation().state as { email?: string } | null)?.email ?? '';
  const [email, setEmail] = useState(carried);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(sp.get('error'));
  // Second step: a code from the authenticator app. The page can arrive here after a Google sign-in (?twofactor=1),
  // in which case the server already holds the ticket in a cookie and no challenge is needed.
  const [step, setStep] = useState<'password' | 'code'>(sp.get('twofactor') === '1' ? 'code' : 'password');
  const [challenge, setChallenge] = useState<string | undefined>();
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const next = sp.get('next') ?? '/';

  if (loading || cfg.isLoading) return <Loading />;
  if (user) return <Navigate to="/" replace />;
  if (cfg.data?.firstRun) return <Navigate to={`/signup${sp.toString() ? `?${sp}` : ''}`} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<LoginResult>('/auth/login', { email, password });
      if ('needsTwoFactor' in r) {
        setChallenge(r.challenge);
        setPassword('');
        setStep('code');
      } else after(r);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const submitCode = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<Exclude<LoginResult, { needsTwoFactor: true }>>('/auth/login/2fa', { challenge, code: code.trim() });
      after(r);
    } catch (err) {
      setError(errorText(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  const startOver = () => {
    setStep('password');
    setChallenge(undefined);
    setCode('');
    setRecovery(false);
    setError(null);
  };

  if (step === 'code')
    return (
      <AuthFrame
        title="Enter your code"
        subtitle={recovery ? 'Type one of the recovery codes you saved. Each one works only once.' : 'Open your authenticator app and type the 6-digit code for AgentHive.'}
        footer={
          <button type="button" className="font-medium text-brand hover:underline" onClick={startOver}>
            Back to sign in
          </button>
        }
      >
        {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
        <form onSubmit={submitCode} className="space-y-4">
          <Field label={recovery ? 'Recovery code' : 'Code from your app'}>
            <Input
              key={recovery ? 'rc' : 'otp'}
              inputMode={recovery ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              required
              autoFocus
              maxLength={recovery ? 24 : 10}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder={recovery ? 'xxxxx-xxxxx' : '123 456'}
              className="font-mono tracking-widest"
              data-testid="code-input"
            />
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={code.trim().length < 6}>
            Sign in
          </Button>
        </form>
        <button
          type="button"
          className="mt-4 text-sm font-medium text-brand hover:underline"
          onClick={() => {
            setRecovery((v) => !v);
            setCode('');
            setError(null);
          }}
        >
          {recovery ? 'Use the code from my app' : 'I lost my phone: use a recovery code'}
        </button>
      </AuthFrame>
    );

  return (
    <AuthFrame title="Welcome back" subtitle="Sign in to see what your team has been up to." footer={cfg.data?.signupOpen !== false ? <>New here? <Link className="font-medium text-brand hover:underline" to={`/signup${sp.toString() ? `?${sp}` : ''}`}>Create an account</Link></> : undefined}>
      {sp.get('deleted') === '1' && !error && (
        <Notice tone="ok" className="mb-5">
          Your account and personal data have been permanently deleted.
        </Notice>
      )}
      {sp.get('reset') === '1' && !error && (
        <Notice tone="ok" className="mb-5" title="Password changed">
          You have been signed out on every device. Sign in with your new password.
        </Notice>
      )}
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      {cfg.data?.googleLogin && (
        <>
          <GoogleButton next={next} />
          <OrDivider />
        </>
      )}
      <form onSubmit={submit} className="space-y-4">
        <Field label="Email">
          <Input type="email" autoComplete="email" required autoFocus={!carried} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@business.com" />
        </Field>
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2 text-[13px] font-medium">
            <label htmlFor="login-password">Password</label>
            <Link to={{ pathname: '/forgot-password', search: sp.get('next') ? `?next=${encodeURIComponent(sp.get('next')!)}` : '' }} state={{ email: email.trim() }} className="font-normal text-brand hover:underline">
              Forgot password?
            </Link>
          </div>
          <Input id="login-password" type="password" autoComplete="current-password" required autoFocus={Boolean(carried)} value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          Sign in
        </Button>
      </form>
    </AuthFrame>
  );
}

/** A password box with an optional show/hide button. Built by hand (not Field) so the button is not part of the label's name. */
function PasswordField({ label, hint, error, value, onChange, autoComplete, show, onToggle }: { label: string; hint?: string; error?: string | null; value: string; onChange: (v: string) => void; autoComplete: string; show: boolean; onToggle?: () => void }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[13px] font-medium">{label}</label>
      <div className="relative">
        <Input id={id} type={show ? 'text' : 'password'} autoComplete={autoComplete} required value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-note` : undefined} className={onToggle ? '!pr-11' : undefined} />
        {onToggle && (
          <button type="button" onClick={onToggle} aria-pressed={show} aria-label={show ? 'Hide passwords' : 'Show passwords'} className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-faint hover:bg-panel2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-brand">
            {show ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
          </button>
        )}
      </div>
      {error ? <p id={`${id}-note`} className="mt-1 text-[13px] text-danger">{error}</p> : hint ? <p id={`${id}-note`} className="mt-1 text-[13px] text-muted">{hint}</p> : null}
    </div>
  );
}

/** Whole seconds left until `until` (a Date.now() value), counting down once a second; 0 when there is nothing to wait for. */
function useSecondsLeft(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    setNow(Date.now());
    const t = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) window.clearInterval(t);
    }, 500);
    return () => window.clearInterval(t);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/** The server allows a new code every 30 seconds; the page counts that down so nobody taps a button that will be refused. */
const RESEND_AFTER_MS = 30_000;
const MIN_PASSWORD = 10;

/**
 * Forgot password. Step one asks for the email and sends a six-digit code; step two takes the code and the new password.
 * The words never say whether an account exists for the address (the server does not either).
 */
export function ForgotPassword() {
  const { user, loading } = useSession();
  const cfg = useAuthConfig();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const carried = (useLocation().state as { email?: string } | null)?.email ?? '';
  const [email, setEmail] = useState(carried);
  const [receipt, setReceipt] = useState<{ challengeId: string; maskedEmail: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resent, setResent] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const wait = useSecondsLeft(resendAt);
  const next = sp.get('next');
  const back = <Link className="font-medium text-brand hover:underline" to={{ pathname: '/login', search: next ? `?next=${encodeURIComponent(next)}` : '' }} state={{ email: email.trim() }}>Back to sign in</Link>;

  if (loading || cfg.isLoading) return <Loading />;
  if (user) return <Navigate to="/" replace />;
  if (cfg.data?.firstRun) return <Navigate to="/signup" replace />;

  const send = async (isResend: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ challengeId: string; maskedEmail: string }>('/auth/password/forgot', { email: email.trim() });
      setReceipt(r);
      setCode('');
      setResent(isResend);
      setResendAt(Date.now() + RESEND_AFTER_MS);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const mismatch = again.length > 0 && again !== password;
  const tooShort = password.length > 0 && password.length < MIN_PASSWORD;
  const ready = code.length === 6 && password.length >= MIN_PASSWORD && password === again;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!receipt) return send(false);
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password/reset', { email: email.trim(), challengeId: receipt.challengeId, emailCode: code, newPassword: password });
      const q = new URLSearchParams();
      if (next) q.set('next', next);
      q.set('reset', '1');
      nav(`/login?${q}`, { replace: true, state: { email: email.trim() } });
    } catch (err) {
      const message = errorText(err);
      setError(message);
      if (/code|verification/i.test(message)) setCode('');
      setBusy(false);
    }
  };

  const startOver = () => {
    setReceipt(null);
    setCode('');
    setPassword('');
    setAgain('');
    setError(null);
    setResent(false);
  };

  if (!receipt)
    return (
      <AuthFrame title="Reset your password" subtitle="Enter the email you signed up with. We will email you a 6-digit code." footer={back}>
        {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
        <form onSubmit={submit} className="space-y-4">
          <Field label="Email">
            <Input type="email" autoComplete="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@business.com" />
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!email.trim()}>
            Email me a code
          </Button>
        </form>
      </AuthFrame>
    );

  return (
    <AuthFrame title="Check your email" subtitle={<>If there is an account for <strong className="font-medium text-ink">{receipt.maskedEmail}</strong>, a 6-digit code is on its way. It works for 10 minutes.</>} footer={back}>
      {resent && !error && <Notice tone="ok" className="mb-5">We sent a new code. Earlier codes no longer work.</Notice>}
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      <form onSubmit={submit} className="space-y-4">
        <Field label="6-digit code" hint="Nothing yet? Look in spam, or ask for a new code below.">
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            autoFocus
            maxLength={6}
            pattern="[0-9]{6}"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="123456"
            className="font-mono text-lg tracking-[0.4em]"
            data-testid="reset-code"
          />
        </Field>
        <PasswordField label="New password" hint={`At least ${MIN_PASSWORD} characters. A few random words work well.`} error={tooShort ? `Use at least ${MIN_PASSWORD} characters.` : null} value={password} onChange={setPassword} autoComplete="new-password" show={show} onToggle={() => setShow((v) => !v)} />
        <PasswordField label="Type it again" error={mismatch ? 'The two passwords are not the same.' : null} value={again} onChange={setAgain} autoComplete="new-password" show={show} />
        <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!ready}>
          Change password
        </Button>
        <p className="text-xs leading-relaxed text-muted">You will be signed out on every device. If you use an authenticator app, you will still need it to sign in.</p>
      </form>
      <div className="mt-4 flex flex-wrap justify-between gap-x-4 gap-y-1 text-sm">
        <button type="button" className="font-medium text-brand hover:underline" onClick={startOver}>
          Use a different email
        </button>
        <button type="button" className="font-medium text-brand hover:underline disabled:cursor-not-allowed disabled:text-faint disabled:no-underline" disabled={busy || wait > 0} onClick={() => void send(true)}>
          {wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code'}
        </button>
      </div>
    </AuthFrame>
  );
}

export function Signup() {
  const { user, loading } = useSession();
  const cfg = useAuthConfig();
  const [sp] = useSearchParams();
  const after = useAfterAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [prefAnalyticsOptIn, setPrefAnalyticsOptIn] = useState(false);
  const [commsOptIn, setCommsOptIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invite = sp.get('invite') ?? undefined;
  const inviteEmail = sp.get('email') ?? '';
  useEffect(() => {
    if (inviteEmail) setEmail(inviteEmail);
  }, [inviteEmail]);

  if (loading || cfg.isLoading) return <Loading />;
  if (user) return <Navigate to="/" replace />;
  const first = cfg.data?.firstRun;
  const closed = cfg.data && !cfg.data.signupOpen && !invite;

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    try {
      const receipt = await api.post<{ challengeId: string; maskedEmail: string }>('/auth/signup/send-otp', { email, invite });
      setChallengeId(receipt.challengeId);
      setSentTo(receipt.maskedEmail);
      setEmailCode('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!consentAccepted) {
      setError('Please tick the DPDP Act 2023 consent box above before creating your account.');
      return;
    }
    if (!challengeId) {
      await sendCode();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      after(await api.post('/auth/signup', {
        name,
        email,
        password,
        invite,
        challengeId,
        emailCode,
        consentAccepted,
        consentLanguage: 'en',
        consentPurposes: {
          preferences: prefAnalyticsOptIn,
          analytics: prefAnalyticsOptIn,
          ai_processing: false,
          communications: commsOptIn,
        },
      }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  if (closed)
    return (
      <AuthFrame title="Sign-ups are closed" subtitle="Ask the person who runs this workspace to send you an invite link." footer={<Link className="font-medium text-brand hover:underline" to="/login">Back to sign in</Link>}>
        <p className="text-sm text-muted">An invite link lets you join their workspace directly.</p>
      </AuthFrame>
    );
  return (
    <AuthFrame
      title={first ? 'Set up your AgentHive' : 'Create your account'}
      subtitle={first ? 'You are the first one here, so this account will manage the whole installation.' : 'It takes a minute. You can add your team later.'}
      footer={!first ? <>Already have an account? <Link className="font-medium text-brand hover:underline" to={`/login${sp.toString() ? `?${sp}` : ''}`}>Sign in</Link></> : undefined}
    >
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      {!challengeId && cfg.data?.googleLogin && (
        <>
          <GoogleButton next={invite ? `/invite/${invite}` : '/'} />
          <OrDivider />
        </>
      )}
      <form onSubmit={submit} className="space-y-4">
        {!challengeId ? (
          <>
            <Field label="Your name">
              <Input autoComplete="name" required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Asha Rao" />
            </Field>
            <Field label="Email">
              <Input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} readOnly={!!inviteEmail} placeholder="you@business.com" />
            </Field>
            <Field label="Password" hint="At least 10 characters. A few random words work well.">
              <Input type="password" autoComplete="new-password" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </>
        ) : (
          <>
            <Notice tone="ok">We sent a verification code to {sentTo}.</Notice>
            <Field label="Email verification code">
              <Input inputMode="numeric" autoComplete="one-time-code" required maxLength={6} pattern="[0-9]{6}" value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
            </Field>
            <div className="flex justify-between text-sm">
              <button type="button" className="font-medium text-brand hover:underline" onClick={() => { setChallengeId(''); setEmailCode(''); setSentTo(null); }}>
                Change details
              </button>
              <button type="button" className="font-medium text-brand hover:underline" disabled={busy} onClick={() => void sendCode()}>
                Send new code
              </button>
            </div>
          </>
        )}
        {!challengeId && <div className="space-y-2">
          <label className="flex items-start gap-2.5 rounded-lg border border-line bg-panel2 p-3 text-xs leading-relaxed text-muted">
            <input
              type="checkbox"
              required
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 rounded border-line2 accent-brand"
            />
            <span>
              I confirm I am 18+ years old and agree to the{' '}
              <Link to="/privacy" className="font-medium text-brand hover:underline">Privacy Policy</Link>,{' '}
              <Link to="/cookies" className="font-medium text-brand hover:underline">Cookies Policy</Link>, and{' '}
              <Link to="/terms" className="font-medium text-brand hover:underline">Terms</Link>{' '}
              (<Link to="/consent" className="font-medium text-brand hover:underline">DPDP &amp; GDPR Notice</Link>).
            </span>
          </label>
          <label className="flex items-start gap-2.5 rounded-lg border border-line/70 px-3 py-2 text-xs leading-relaxed text-muted">
            <input
              type="checkbox"
              checked={prefAnalyticsOptIn}
              onChange={(e) => setPrefAnalyticsOptIn(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 rounded border-line2 accent-brand"
            />
            <span>Optional: remember UI theme, currency &amp; diagnostics settings (manage anytime).</span>
          </label>
          <label className="flex items-start gap-2.5 rounded-lg border border-line/70 px-3 py-2 text-xs leading-relaxed text-muted">
            <input
              type="checkbox"
              checked={commsOptIn}
              onChange={(e) => setCommsOptIn(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 rounded border-line2 accent-brand"
            />
            <span>Optional: receive product updates &amp; service notifications.</span>
          </label>
        </div>}
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          {!challengeId ? 'Send verification code' : first ? 'Verify and create admin account' : 'Verify and create account'}
        </Button>
      </form>
    </AuthFrame>
  );
}
