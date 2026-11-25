import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import clsx from 'clsx';
import { api, errorText } from '../lib/api';
import { useSession } from '../lib/session';
import { store } from '../lib/storage';
import { workspaceOnboardingKey } from '../lib/onboarding';
import type { PackInfo, Workspace } from '../lib/types';
import { useQuery } from '@tanstack/react-query';
import { Button, Check2, Field, Input, Notice, Select, Textarea } from '../ui/kit';
import { AuthFrame } from './Auth';

export const TYPES = ['Online store', 'Restaurant or café', 'Salon or spa', 'Clinic or dental', 'Coaching or education', 'Agency or freelancer', 'Local services', 'Something else'];

export function Welcome() {
  const { workspaces, refresh, user } = useSession();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [type, setType] = useState(TYPES[0]!);
  const [custom, setCustom] = useState('');
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [tz, setTz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usePack, setUsePack] = useState(true);
  const packs = useQuery({ queryKey: ['packs'], queryFn: () => api.get<{ packs: PackInfo[] }>('/agency/packs'), staleTime: 600_000, retry: false });
  const pack = packs.data?.packs.find((p) => p.businessTypes.includes(type));
  const timezones = (() => {
    try {
      return (Intl as any).supportedValuesOf('timeZone') as string[];
    } catch {
      return [tz];
    }
  })();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const businessType = type === 'Something else' ? custom.trim() || 'Business' : type;
      // Leaving "pack" out lets AgentHive pick the starter pack that fits the business; null means none.
      const out = await api.post<{ workspace: Workspace }>('/agency/clients', { name, businessType, description: description || undefined, website: website || undefined, timezone: tz, ...(pack && usePack ? {} : { pack: null }) });
      if (workspaces.length === 0) store.set(workspaceOnboardingKey(out.workspace.id), 'active');
      await refresh();
      nav(`/w/${out.workspace.id}`, { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const adding = sp.get('new') === '1' && workspaces.length > 0;
  return (
    <AuthFrame title={adding ? 'Create another workspace' : `Welcome${user ? `, ${user.name.split(' ')[0]}` : ''}`} subtitle="A workspace holds one business: its team of AI employees, apps and knowledge.">
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      <form onSubmit={submit} className="space-y-4">
        <Field label="Business name">
          <Input required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Candles" maxLength={80} />
        </Field>
        <div>
          <span className="mb-1.5 block text-[13px] font-medium">What kind of business is it?</span>
          <div className="flex flex-wrap gap-1.5">
            {TYPES.map((t) => (
              <button key={t} type="button" onClick={() => setType(t)} aria-pressed={type === t} className={clsx('rounded-full border px-3 py-1 text-[13px] transition-colors', type === t ? 'border-brand bg-brand-tint font-medium text-brand' : 'border-line2 bg-panel text-muted hover:text-text')}>
                {t}
              </button>
            ))}
          </div>
          {type === 'Something else' && <Input className="mt-2" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Describe it in a few words" />}
        </div>
        {pack && (
          <div className="rounded-lg border border-line bg-panel2 p-3.5">
            <Check2
              checked={usePack}
              onChange={setUsePack}
              label={
                <span>
                  <span className="font-medium">Start with {pack.employee.name} ({pack.employee.title.toLowerCase()})</span>
                  <span className="mt-0.5 block text-[13px] text-muted">
                    {pack.tagline} Comes with {pack.docs.length} notes for you to fill in ({pack.docs.join(', ').toLowerCase()}). Nothing is switched on until you say so.
                  </span>
                </span>
              }
            />
          </div>
        )}
        <Field label="What do you sell or do?" hint="Your AI employees read this to understand your business." optional>
          <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="We make hand-poured soy candles and ship across India." />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Website" optional>
            <Input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="acmecandles.in" />
          </Field>
          <Field label="Time zone">
            <Select value={tz} onChange={(e) => setTz(e.target.value)}>
              {timezones.includes(tz) ? null : <option value={tz}>{tz}</option>}
              {timezones.map((z) => (
                <option key={z}>{z}</option>
              ))}
            </Select>
          </Field>
        </div>
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          Create workspace
        </Button>
      </form>
    </AuthFrame>
  );
}
