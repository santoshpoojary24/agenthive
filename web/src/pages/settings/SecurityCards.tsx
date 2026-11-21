import { useMemo, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Download, KeyRound, Monitor, ShieldCheck } from 'lucide-react';
import { api, errorText } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { useSession } from '../../lib/session';
import { Button, CopyButton, Field, Input, Loading, Notice, Pill } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import { useToast } from '../../ui/toast';
import { Card } from './shared';

export interface SecurityOverview {
  hasPassword: boolean;
  passwordChangedAt: string | null;
  twoFactor: { enabled: boolean; since: string | null; recoveryCodesLeft: number };
  sessions: { ref: string; createdAt: string; lastSeenAt: string | null; ip: string | null; device: string; current: boolean }[];
  activity: { label: string; bad: boolean; at: string; ip: string | null }[];
}

export const useSecurity = () => useQuery({ queryKey: ['security'], queryFn: () => api.get<SecurityOverview>('/auth/security') });

/** A QR code drawn as plain SVG shapes (no images, nothing injected into the page). */
function Qr({ text }: { text: string }) {
  const qr = useMemo(() => QRCode.create(text, { errorCorrectionLevel: 'M' }), [text]);
  const n = qr.modules.size;
  const cells: string[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.modules.get(x, y)) cells.push(`M${x + 2} ${y + 2}h1v1h-1z`);
  return (
    <svg viewBox={`0 0 ${n + 4} ${n + 4}`} role="img" aria-label="QR code to scan with your authenticator app" className="size-44 shrink-0 rounded-md border border-line bg-white" shapeRendering="crispEdges">
      <path d={cells.join('')} fill="#111" />
    </svg>
  );
}

const grouped = (secret: string) => secret.replace(/(.{4})/g, '$1 ').trim();

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = `AgentHive recovery codes\nEach code works once. Keep them somewhere safe, not on the phone that has your authenticator app.\n\n${codes.join('\n')}\n`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'agenthive-recovery-codes.txt' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="space-y-4">
      <Notice tone="signal" title="Save these recovery codes now">
        If you lose your phone, each code lets you in once. They are shown only this one time.
      </Notice>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border border-line bg-panel2 p-4 font-mono text-[15px] tracking-wide sm:grid-cols-2" aria-label="Recovery codes">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={codes.join('\n')} label="Copy all" size="md" />
        <Button icon={<Download size={14} />} onClick={download}>
          Download
        </Button>
      </div>
      <label className="flex items-start gap-2.5 text-[14.5px]">
        <input type="checkbox" className="mt-1 size-4 accent-[var(--brand)]" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I have saved these codes somewhere safe.
      </label>
      <Button variant="primary" disabled={!saved} onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

/** Two-step sign-in with an authenticator app, plus single-use recovery codes. */
export function TwoFactorCard() {
  const { user, refresh } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const sec = useSecurity();
  const [mode, setMode] = useState<'idle' | 'password' | 'setup' | 'codes' | 'disable' | 'regen'>('idle');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  if (sec.isLoading || !sec.data || !user) return <Card title="Two-step sign-in"><Loading /></Card>;
  const s = sec.data;
  const on = s.twoFactor.enabled;

  const reset = () => {
    setMode('idle');
    setPassword('');
    setCode('');
    setError(null);
    setKey(null);
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['security'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    void refresh();
  };

  const begin = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setKey(await api.post('/auth/2fa/setup', { password: s.hasPassword ? password : undefined }));
      setPassword('');
      setMode('setup');
    });
  };
  const verify = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api.post<{ recoveryCodes: string[] }>('/auth/2fa/enable', { code });
      setCodes(r.recoveryCodes);
      reset();
      setMode('codes');
      refreshAll();
    });
  };
  const turnOff = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post('/auth/2fa/disable', { password: s.hasPassword ? password : undefined, code });
      reset();
      refreshAll();
      toast.show('Two-step sign-in is off. Your other devices were signed out.', 'ok');
    });
  };
  const regen = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api.post<{ recoveryCodes: string[] }>('/auth/2fa/recovery-codes', { password: s.hasPassword ? password : undefined, code });
      setCodes(r.recoveryCodes);
      reset();
      setMode('codes');
      refreshAll();
    });
  };

  const codeField = (
    <Field label="Code from your app" hint="Six digits. Or one of your recovery codes.">
      <Input inputMode="text" autoComplete="one-time-code" autoFocus required maxLength={24} value={code} onChange={(e) => setCode(e.target.value)} className="max-w-[14rem] font-mono tracking-widest" />
    </Field>
  );
  const passwordField = s.hasPassword && (
    <Field label="Your password">
      <Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="max-w-xs" />
    </Field>
  );
  const err = error && <Notice tone="danger">{error}</Notice>;
  const actions = (primary: string, danger = false) => (
    <div className="flex flex-wrap gap-2">
      <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy} disabled={!code.trim() || (s.hasPassword && mode !== 'setup' && !password)}>
        {primary}
      </Button>
      <Button type="button" onClick={reset}>
        Cancel
      </Button>
    </div>
  );

  return (
    <Card
      id="two-step"
      title="Two-step sign-in"
      hint="Even if someone learns your password, they cannot sign in without a code from your phone. It works with Google Authenticator, Microsoft Authenticator, Authy and 1Password."
    >
      {mode === 'codes' && codes ? (
        <RecoveryCodes
          codes={codes}
          onDone={() => {
            setCodes(null);
            setMode('idle');
          }}
        />
      ) : mode === 'password' ? (
        <form onSubmit={begin} className="space-y-4">
          {err}
          {passwordField}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" loading={busy} disabled={s.hasPassword && !password}>
              Continue
            </Button>
            <Button type="button" onClick={reset}>
              Cancel
            </Button>
          </div>
        </form>
      ) : mode === 'setup' && key ? (
        <form onSubmit={verify} className="space-y-4">
          {err}
          <ol className="list-decimal space-y-1 pl-5 text-[14.5px]">
            <li>Open your authenticator app and add an account.</li>
            <li>Scan this picture, or type the key under it.</li>
            <li>Enter the 6-digit code the app shows.</li>
          </ol>
          <div className="flex flex-wrap items-start gap-5">
            <Qr text={key.otpauthUrl} />
            <div className="min-w-0 space-y-1.5 text-[13.5px]">
              <div className="text-muted">Can’t scan? Type this key instead:</div>
              <div className="break-all rounded-md border border-line bg-panel2 px-3 py-2 font-mono text-[14px] tracking-wider" data-testid="totp-secret">
                {grouped(key.secret)}
              </div>
              <CopyButton text={key.secret} label="Copy key" />
            </div>
          </div>
          {codeField}
          {actions('Turn on')}
        </form>
      ) : mode === 'disable' ? (
        <form onSubmit={turnOff} className="space-y-4">
          <Notice tone="signal">Turning this off makes your account easier to break into. Other devices will be signed out.</Notice>
          {err}
          {passwordField}
          {codeField}
          {actions('Turn off', true)}
        </form>
      ) : mode === 'regen' ? (
        <form onSubmit={regen} className="space-y-4">
          <Notice tone="info">New codes replace the old ones, which stop working.</Notice>
          {err}
          {passwordField}
          {codeField}
          {actions('Make new codes')}
        </form>
      ) : on ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-lg border border-line bg-panel2 p-3.5">
            <ShieldCheck size={18} className="mt-0.5 shrink-0 text-ok" aria-hidden />
            <div className="min-w-0 text-[14.5px]">
              <div className="flex items-center gap-2 font-medium">
                On <Pill tone="ok">Protected</Pill>
              </div>
              <div className="text-[13px] text-muted">
                {s.twoFactor.since ? `Since ${new Date(s.twoFactor.since).toLocaleDateString()}. ` : ''}
                {s.twoFactor.recoveryCodesLeft} recovery {s.twoFactor.recoveryCodesLeft === 1 ? 'code' : 'codes'} left.
              </div>
            </div>
          </div>
          {s.twoFactor.recoveryCodesLeft <= 3 && (
            <Notice tone="signal" title="You are running low on recovery codes">
              Make a fresh set so you cannot get locked out.
            </Notice>
          )}
          <div className="flex flex-wrap gap-2">
            <Button icon={<KeyRound size={14} />} onClick={() => setMode('regen')}>
              New recovery codes
            </Button>
            <Button variant="danger" onClick={() => setMode('disable')}>
              Turn off
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="flex items-start gap-2 text-[14.5px] text-muted">
            <AlertTriangle size={16} className="mt-0.5 shrink-0 text-signal-ink" aria-hidden />
            Not turned on. Anyone with your password can sign in.
          </p>
          <Button variant="primary" icon={<ShieldCheck size={16} />} onClick={() => (s.hasPassword ? setMode('password') : void begin({ preventDefault() {} } as FormEvent))}>
            Turn on two-step sign-in
          </Button>
          {!s.hasPassword && error && <Notice tone="danger">{error}</Notice>}
        </div>
      )}
    </Card>
  );
}

/** Every device that is signed in, each with its own Sign out. */
export function DevicesCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const sec = useSecurity();
  const [busy, setBusy] = useState<string | null>(null);
  const sessions = sec.data?.sessions ?? [];
  const refetch = () => {
    void qc.invalidateQueries({ queryKey: ['security'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
  };
  const signOut = async (ref: string) => {
    setBusy(ref);
    try {
      await api.del(`/auth/sessions/${ref}`);
      toast.show('That device was signed out.', 'ok');
      refetch();
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const signOutAll = async () => {
    if (!(await confirm({ title: 'Sign out everywhere else?', body: 'Every other phone and computer will need to sign in again. This device stays signed in.', confirm: 'Sign out others', danger: true }))) return;
    setBusy('all');
    try {
      const r = await api.post<{ revoked: number }>('/auth/sessions/revoke-others');
      toast.show(r.revoked ? `Signed out of ${r.revoked} other ${r.revoked === 1 ? 'device' : 'devices'}.` : 'No other devices were signed in.', 'ok');
      refetch();
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card
      id="devices"
      title="Where you are signed in"
      hint="Don’t recognise one? Sign it out, then change your password."
      footer={
        <Button loading={busy === 'all'} disabled={sessions.length < 2} onClick={signOutAll}>
          Sign out of all other devices
        </Button>
      }
    >
      {sec.isLoading ? (
        <Loading />
      ) : (
        <ul className="-mx-4 -my-4 divide-y divide-line sm:-mx-5">
          {sessions.map((s) => (
            <li key={s.ref} className="flex items-center gap-3 px-4 py-3 sm:px-5">
              <Monitor size={18} className="shrink-0 text-faint" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">
                  {s.device} {s.current && <span className="ml-1 text-[13px] font-normal text-ok">This device</span>}
                </div>
                <div className="text-[13px] text-muted">
                  {s.ip ?? 'Unknown location'} · active {timeAgo(s.lastSeenAt ?? s.createdAt)}
                </div>
              </div>
              {!s.current && (
                <Button size="sm" loading={busy === s.ref} onClick={() => signOut(s.ref)} aria-label={`Sign out ${s.device}`}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** The last things that happened to this account: sign-ins, wrong passwords, changes to its protection. */
export function ActivityCard() {
  const sec = useSecurity();
  const items = (sec.data?.activity ?? []).slice(0, 12);
  return (
    <Card id="activity" title="Recent security activity" hint="Only you can see this. Anything you do not recognise is a reason to change your password.">
      {sec.isLoading ? (
        <Loading />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">Nothing yet.</p>
      ) : (
        <ul className="-mx-4 -my-4 divide-y divide-line sm:-mx-5">
          {items.map((a, i) => (
            <li key={`${a.at}-${i}`} className="flex items-center gap-3 px-4 py-2.5 sm:px-5">
              <span className={`size-2 shrink-0 rounded-full ${a.bad ? 'bg-signal' : 'bg-ok'}`} aria-hidden />
              <span className="min-w-0 flex-1 truncate text-[14.5px]">{a.label}</span>
              <span className="shrink-0 text-[13px] text-muted">
                {a.ip ? `${a.ip} · ` : ''}
                {timeAgo(a.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
