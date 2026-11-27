import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, errorText } from '../lib/api';
import { useSession } from '../lib/session';
import { Button, Field, Input, Notice } from '../ui/kit';
import { AuthFrame } from './Auth';

export default function VerifyPhone() {
  const { user, refresh } = useSession();
  const navigate = useNavigate();
  const [phone, setPhone] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    try {
      const receipt = await api.post<{ challengeId: string; maskedEmail: string }>('/auth/phone/send-otp', { phone: phone.trim() || undefined });
      setChallengeId(receipt.challengeId);
      setSentTo(receipt.maskedEmail);
      setEmailCode('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/phone/verify', { challengeId, phone: phone.trim() || undefined, emailCode });
      await refresh();
      navigate('/welcome', { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!user) return null;

  return (
    <AuthFrame title="Verify your email" subtitle="One last security step before you start using AgentHive.">
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      {!challengeId ? (
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-muted">
            We will send a 6-digit verification code to your account email. It expires after 10 minutes.
          </p>
          <Field label="Optional phone number" hint="Include + and the country code, for example +919876543210.">
            <Input type="tel" inputMode="tel" autoComplete="tel" pattern="[+][1-9][0-9]{7,14}" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+919876543210" />
          </Field>
          <Button type="button" variant="primary" className="w-full" loading={busy} onClick={() => void sendCode()}>
            Send verification code
          </Button>
        </div>
      ) : (
        <form onSubmit={verify} className="space-y-4">
          <Notice tone="ok">Verification code sent to {sentTo}.</Notice>
          <Field label="Email verification code">
            <Input inputMode="numeric" autoComplete="one-time-code" required maxLength={6} pattern="[0-9]{6}" value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={emailCode.length !== 6}>
            Verify and continue
          </Button>
          <div className="flex justify-between text-sm">
            <button type="button" className="font-medium text-brand hover:underline" onClick={() => { setChallengeId(''); setSentTo(null); }}>
              Back
            </button>
            <button type="button" className="font-medium text-brand hover:underline" disabled={busy} onClick={() => void sendCode()}>
              Resend code
            </button>
          </div>
        </form>
      )}
    </AuthFrame>
  );
}
