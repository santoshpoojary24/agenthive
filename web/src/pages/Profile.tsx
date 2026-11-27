import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Download, LogOut, ShieldCheck, Trash2 } from 'lucide-react';
import { useSession } from '../lib/session';
import { usePrefs } from '../lib/prefs';
import { api, errorText } from '../lib/api';
import { applyConsentToBrowser, downloadJsonFile } from '../lib/consent';
import { useAction } from '../lib/query';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Field, Input, Notice, Page, PageHeader, Segmented } from '../ui/kit';
import { Modal } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { Card } from './settings/shared';
import { PhoneAlertsCard } from './settings/PhoneAlertsCard';
import { ActivityCard, DevicesCard, TwoFactorCard } from './settings/SecurityCards';

export default function Profile() {
  return (
    <Page narrow>
      <PageHeader title="Profile" subtitle="Manage your personal information, preferences, security, and account data." />
      <ProfileContent />
    </Page>
  );
}

function ProfileContent() {
  const { user, refresh, logout, setMe } = useSession();
  const prefs = usePrefs();
  const qc = useQueryClient();
  const nav = useNavigate();
  const toast = useToast();
  const [name, setName] = useState(user?.name ?? '');
  useEffect(() => {
    void setName(user?.name ?? '');
  }, [user?.name]);
  useEffect(() => {
    setPhone(user?.phone ?? '');
  }, [user?.phone]);
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [phoneCurrentPassword, setPhoneCurrentPassword] = useState('');
  const [phoneChallenge, setPhoneChallenge] = useState('');
  const [phoneEmailCode, setPhoneEmailCode] = useState('');
  const [phoneSentTo, setPhoneSentTo] = useState<string | null>(null);
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [passwordChallenge, setPasswordChallenge] = useState('');
  const [passwordEmailCode, setPasswordEmailCode] = useState('');
  const [passwordSentTo, setPasswordSentTo] = useState<string | null>(null);
  const [passwordOtpBusy, setPasswordOtpBusy] = useState(false);
  const [passwordOtpError, setPasswordOtpError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [delPassword, setDelPassword] = useState('');
  const [delCode, setDelCode] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [delError, setDelError] = useState<string | null>(null);

  const saveName = useAction(() => api.patch('/auth/profile', { name: name.trim() }), { success: 'Profile saved.', onSuccess: () => void refresh() });
  const changePw = useAction(() => api.post('/auth/password', {
    currentPassword: user?.hasPassword ? cur : undefined,
    newPassword: next,
    challengeId: passwordChallenge,
    emailCode: passwordEmailCode,
  }), {
    success: user?.hasPassword ? 'Password changed. Other devices were signed out.' : 'Password set.',
    onSuccess: () => {
      setCur('');
      setNext('');
      setPasswordChallenge('');
      setPasswordEmailCode('');
      setPasswordSentTo(null);
      void refresh();
      void qc.invalidateQueries({ queryKey: ['security'] });
    },
  });
  if (!user) return null;

  const requestContactCode = async () => {
    setPhoneBusy(true);
    setPhoneError(null);
    try {
      const receipt = await api.post<{ challengeId: string; maskedEmail: string }>('/auth/phone/send-otp', {
        phone: phone.trim() || undefined,
        currentPassword: user.hasPassword ? phoneCurrentPassword : undefined,
      });
      setPhoneChallenge(receipt.challengeId);
      setPhoneSentTo(receipt.maskedEmail);
      setPhoneEmailCode('');
    } catch (e) {
      setPhoneError(errorText(e));
    } finally {
      setPhoneBusy(false);
    }
  };

  const verifyContact = async () => {
    setPhoneBusy(true);
    setPhoneError(null);
    try {
      await api.post('/auth/phone/verify', {
        challengeId: phoneChallenge,
        phone: phone.trim() || undefined,
        emailCode: phoneEmailCode,
      });
      await refresh();
      setPhoneChallenge('');
      setPhoneCurrentPassword('');
      setPhoneEmailCode('');
      setPhoneSentTo(null);
      toast.show('Email verified and contact details updated.');
    } catch (e) {
      setPhoneError(errorText(e));
    } finally {
      setPhoneBusy(false);
    }
  };

  const requestPasswordCode = async () => {
    setPasswordOtpBusy(true);
    setPasswordOtpError(null);
    try {
      const receipt = await api.post<{ challengeId: string; maskedEmail: string }>('/auth/password/send-otp', {
        currentPassword: user.hasPassword ? cur : undefined,
      });
      setPasswordChallenge(receipt.challengeId);
      setPasswordSentTo(receipt.maskedEmail);
      setPasswordEmailCode('');
    } catch (e) {
      setPasswordOtpError(errorText(e));
    } finally {
      setPasswordOtpBusy(false);
    }
  };

  const downloadMyData = async () => {
    setExporting(true);
    try {
      const payload = await api.get<Record<string, unknown>>('/consent/my-data');
      downloadJsonFile(`agenthive-personal-data-${new Date().toISOString().slice(0, 10)}.json`, payload);
      toast.show('Personal data & consent ledger exported.');
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setExporting(false);
    }
  };

  const confirmDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setDeleting(true);
    setDelError(null);
    try {
      const receipt = await api.post<Record<string, unknown>>('/auth/account/delete', {
        confirmEmail: confirmEmail.trim(),
        password: user.hasPassword ? delPassword : '',
        code: user.twoFactor ? delCode.trim() : '',
      });
      if (receipt.receiptId) {
        downloadJsonFile(`agenthive-deletion-receipt-${String(receipt.receiptId)}.json`, receipt);
      }
      applyConsentToBrowser({ essential: true, preferences: false, analytics: false, ai_processing: false, communications: false });
      setDeleteOpen(false);
      await qc.cancelQueries();
      nav('/login?deleted=1', { replace: true });
      setMe({ user: null, workspaces: [] });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      toast.show('Your account and personal data have been permanently deleted.');
    } catch (err) {
      setDelError(errorText(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && name.trim() !== user.name) saveName.mutate();
        }}
      >
        <Card
          title="Your profile"
          footer={
            <Button type="submit" variant="primary" loading={saveName.isPending} disabled={!name.trim() || name.trim() === user.name}>
              Save
            </Button>
          }
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Your name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoComplete="name" />
            </Field>
            <Field label="Email" hint="Used to sign in.">
              <Input value={user.email} readOnly disabled />
            </Field>
          </div>
        </Card>
      </form>

      <PhoneAlertsCard />

      <Card
        title="Email verification & contact"
        hint={user.emailVerified ? 'Your email is verified and protects password changes.' : 'Verify your email before changing your password.'}
      >
        <div className="space-y-4">
          <p className="text-sm text-muted">
            Email: {user.emailVerified ? 'Verified' : 'Not verified'}{user.phone ? ` · Phone: ${user.phone}` : ''}
          </p>
          {phoneError && <Notice tone="danger">{phoneError}</Notice>}
          {!phoneChallenge ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Optional phone number" hint="Use + and the country code, for example +919876543210.">
                <Input type="tel" inputMode="tel" autoComplete="tel" pattern="[+][1-9][0-9]{7,14}" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+919876543210" />
              </Field>
              {user.hasPassword && (
                <Field label="Current password" hint="Required to update contact details.">
                  <Input type="password" autoComplete="current-password" value={phoneCurrentPassword} onChange={(e) => setPhoneCurrentPassword(e.target.value)} />
                </Field>
              )}
              <div className="sm:col-span-2">
                <Button variant="secondary" loading={phoneBusy} disabled={user.hasPassword && !phoneCurrentPassword} onClick={() => void requestContactCode()}>
                  Send email verification code
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted">Verification code sent to {phoneSentTo}.</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Email verification code">
                  <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={phoneEmailCode} onChange={(e) => setPhoneEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
                </Field>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" loading={phoneBusy} disabled={phoneEmailCode.length !== 6} onClick={() => void verifyContact()}>
                  Verify code
                </Button>
                <Button variant="ghost" disabled={phoneBusy} onClick={() => { setPhoneChallenge(''); setPhoneSentTo(null); }}>
                  Cancel
                </Button>
                <Button variant="ghost" disabled={phoneBusy} onClick={() => void requestContactCode()}>
                  Resend code
                </Button>
              </div>
            </div>
          )}
        </div>
      </Card>

      <Card title="Look and feel" hint="Saved on this device only.">
        <div className="flex flex-wrap gap-x-10 gap-y-4">
          <div>
            <div className="mb-1.5 text-[13px] font-medium">Theme</div>
            <Segmented
              label="Theme"
              value={prefs.theme}
              onChange={prefs.setTheme}
              options={[
                { value: 'system', label: 'Match my device' },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ]}
            />
          </div>
          <div>
            <div className="mb-1.5 text-[13px] font-medium">Spacing</div>
            <Segmented
              label="Spacing"
              value={prefs.density}
              onChange={prefs.setDensity}
              options={[
                { value: 'comfortable', label: 'Comfortable' },
                { value: 'compact', label: 'Compact' },
              ]}
            />
          </div>
        </div>
      </Card>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (passwordChallenge && next.length >= 10 && passwordEmailCode.length === 6) changePw.mutate();
        }}
      >
        <Card
          title={user.hasPassword ? 'Change password' : 'Set a password'}
          hint={!user.emailVerified
            ? 'Verify your email above before changing your password.'
            : user.hasPassword
              ? 'Changing it signs you out everywhere else.'
              : 'You signed in with Google. A password lets you also sign in with your email.'}
          footer={
            passwordChallenge ? (
              <Button type="submit" variant="primary" loading={changePw.isPending} disabled={next.length < 10 || passwordEmailCode.length !== 6 || (user.hasPassword && !cur)}>
                {user.hasPassword ? 'Verify and change password' : 'Verify and set password'}
              </Button>
            ) : (
              <Button type="button" variant="primary" loading={passwordOtpBusy} disabled={!user.emailVerified || (user.hasPassword && (!cur || !next)) || (!user.hasPassword && !next)} onClick={() => void requestPasswordCode()}>
                Send verification code
              </Button>
            )
          }
        >
          {passwordOtpError && <Notice tone="danger" className="mb-4">{passwordOtpError}</Notice>}
          {passwordSentTo && passwordChallenge && <Notice tone="ok" className="mb-4">Code sent to {passwordSentTo}.</Notice>}
          <div className="grid gap-4 sm:grid-cols-2">
            {user.hasPassword && (
              <Field label="Current password">
                <Input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
              </Field>
            )}
            <Field label="New password" hint="At least 10 characters. A few random words work well.">
              <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} minLength={10} maxLength={200} />
            </Field>
          </div>
          {passwordChallenge && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Email verification code">
                <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={passwordEmailCode} onChange={(e) => setPasswordEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
              </Field>
              <div className="flex gap-2 sm:col-span-2">
                <Button type="button" variant="ghost" disabled={passwordOtpBusy} onClick={() => { setPasswordChallenge(''); setPasswordSentTo(null); }}>
                  Cancel
                </Button>
                <Button type="button" variant="ghost" loading={passwordOtpBusy} onClick={() => void requestPasswordCode()}>
                  Resend code
                </Button>
              </div>
            </div>
          )}
        </Card>
      </form>

      <TwoFactorCard />

      <DevicesCard />

      <ActivityCard />

      <Card
        title="Privacy, Cookies, Data Export & Deletion"
        hint="Download a full archive of your personal data, manage consent choices, view timestamped receipts, or permanently delete your account."
      >
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2.5">
            <Button variant="secondary" icon={<Download size={15} />} loading={exporting} onClick={() => void downloadMyData()} data-testid="account-download-data">
              Download my data
            </Button>
            <Link to="/consent">
              <Button variant="secondary" icon={<ShieldCheck size={15} />}>
                Consent &amp; Privacy Rights Center
              </Button>
            </Link>
            <Link to="/cookies">
              <Button variant="ghost">Cookies &amp; Storage Choices</Button>
            </Link>
            <Link to="/privacy">
              <Button variant="ghost">Privacy Policy</Button>
            </Link>
          </div>
          <p className="text-xs leading-relaxed text-muted">
            Export includes your profile, memberships, active sessions, consent history, DPDP/GDPR requests, grievances, Assistant chats, AI Engineer sessions &amp; files, agent chat history, phone links, editor tokens, notifications, and security activity.
          </p>
        </div>
      </Card>

      <Card
        title="Delete my account"
        hint="Permanently removes your account and personal records from AgentHive."
      >
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-muted">
            Deleting your account removes your user profile, sessions, two-step secrets, consent ledger, Assistant &amp; AI Engineer chats, personal agent chat history, phone links, and any workspaces where you are the only member (including disconnecting connected apps/OAuth tokens and purging workspace files). Confirmation emails are sent automatically when an outbound email key is configured, and a downloadable Deletion Receipt JSON is saved immediately.
          </p>
          <Button
            variant="danger"
            icon={<Trash2 size={15} />}
            data-testid="account-delete-open"
            onClick={() => {
              setConfirmEmail('');
              setDelPassword('');
              setDelCode('');
              setDelError(null);
              setDeleteOpen(true);
            }}
          >
            Delete my account
          </Button>
        </div>
      </Card>

      <Modal
        open={deleteOpen}
        onClose={() => !deleting && setDeleteOpen(false)}
        title="Confirm permanent account deletion"
        description="This action cannot be undone. Every personal table row and sole-owner workspace will be erased."
      >
        <form onSubmit={(e) => void confirmDeleteAccount(e)} className="space-y-4">
          {delError && <Notice tone="danger">{delError}</Notice>}
          <Notice tone="signal" title="Shared workspaces check">
            If you are the sole owner of a shared workspace with other team members, transfer ownership or remove members first. Solo workspaces owned only by you will be deleted automatically along with external app connections.
          </Notice>
          <Field label="Type your email to confirm" hint={user.email}>
            <Input
              required
              autoFocus
              type="email"
              value={confirmEmail}
              onChange={(e) => setConfirmEmail(e.target.value)}
              placeholder={user.email}
            />
          </Field>
          {user.hasPassword ? (
            <Field label="Current password">
              <Input
                required
                type="password"
                autoComplete="current-password"
                value={delPassword}
                onChange={(e) => setDelPassword(e.target.value)}
              />
            </Field>
          ) : (
            <Notice tone="info">
              Google-linked account: requires a fresh sign-in from the last 15 minutes for safety.
            </Notice>
          )}
          {user.twoFactor && (
            <Field label="Two-step authenticator or recovery code">
              <Input
                required
                value={delCode}
                onChange={(e) => setDelCode(e.target.value)}
                placeholder="123456"
              />
            </Field>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" disabled={deleting} onClick={() => setDeleteOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              loading={deleting}
              disabled={confirmEmail.trim().toLowerCase() !== user.email.toLowerCase() || (user.hasPassword && !delPassword)}
              data-testid="account-delete-confirm"
            >
              Permanently delete my account
            </Button>
          </div>
        </form>
      </Modal>

      <div>
        <Button
          icon={<LogOut size={15} />}
          onClick={async () => {
            await logout();
            nav('/login', { replace: true });
          }}
        >
          Sign out
        </Button>
      </div>
    </div>
  );
}
