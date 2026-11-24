import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { LogOut, ShieldCheck } from 'lucide-react';
import { useSession } from '../../lib/session';
import { usePrefs } from '../../lib/prefs';
import { api } from '../../lib/api';
import { useAction } from '../../lib/query';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Field, Input, Segmented } from '../../ui/kit';
import { Card } from './shared';
import { PhoneAlertsCard } from './PhoneAlertsCard';
import { ActivityCard, DevicesCard, TwoFactorCard } from './SecurityCards';

export function AccountTab() {
  const { user, refresh, logout } = useSession();
  const prefs = usePrefs();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [name, setName] = useState(user?.name ?? '');
  useEffect(() => {
    void setName(user?.name ?? '');
  }, [user?.name]);
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');

  const saveName = useAction(() => api.patch('/auth/profile', { name: name.trim() }), { success: 'Profile saved.', onSuccess: () => void refresh() });
  const changePw = useAction(() => api.post('/auth/password', { currentPassword: user?.hasPassword ? cur : undefined, newPassword: next }), {
    success: user?.hasPassword ? 'Password changed. Other devices were signed out.' : 'Password set.',
    onSuccess: () => {
      setCur('');
      setNext('');
      void refresh();
      void qc.invalidateQueries({ queryKey: ['security'] });
    },
  });
  if (!user) return null;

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
          if (next.length >= 10) changePw.mutate();
        }}
      >
        <Card
          title={user.hasPassword ? 'Change password' : 'Set a password'}
          hint={user.hasPassword ? 'Changing it signs you out everywhere else.' : 'You signed in with Google. A password lets you also sign in with your email.'}
          footer={
            <Button type="submit" variant="primary" loading={changePw.isPending} disabled={next.length < 10 || (user.hasPassword && !cur)}>
              {user.hasPassword ? 'Change password' : 'Set password'}
            </Button>
          }
        >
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
        </Card>
      </form>

      <TwoFactorCard />

      <DevicesCard />

      <ActivityCard />

      <Card title="Privacy, Cookies & DPDP Consent (India)" hint="Manage cookie & AI processing consent, view timestamped consent receipts, export your personal data (Sec 11), or contact the Grievance Officer.">
        <div className="flex flex-wrap gap-2.5">
          <Link to="/consent">
            <Button variant="secondary" icon={<ShieldCheck size={15} />}>
              Consent & DPDP Rights Center
            </Button>
          </Link>
          <Link to="/cookies">
            <Button variant="ghost">Cookies Policy & Inventory</Button>
          </Link>
        </div>
      </Card>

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
