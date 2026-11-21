import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, ExternalLink } from 'lucide-react';
import { useAction } from '../../lib/query';
import { api } from '../../lib/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dateTime, timeAgo } from '../../lib/format';
import { Button, CopyButton, ErrorState, Field, Input, Loading, Notice, Pill } from '../../ui/kit';
import { Card } from './shared';

interface KeyInfo {
  configured: boolean;
  source: 'env' | 'admin' | 'unset';
  preview?: string;
}
interface Health {
  lastOkAt: string | null;
  lastError: { at: string; detail: string | null } | null;
}
interface Platform {
  settings: Record<string, KeyInfo>;
  oauthSetup: { family: string; label: string; consoleUrl: string; steps: string[]; redirectUri: string }[];
  webhooks: { publicUrl: string; https: boolean; metaVerifyToken: string; metaAppSecretConfigured: boolean; instagramCallbackUrl: string; whatsappCallbackUrl: string; instagram: Health; whatsapp: Health; telegram: Health };
  recentWebhookEvents: { provider: string; kind: string; ok: boolean; detail: string | null; at: string }[];
  queue: { status: string; c: number }[];
  users: number;
  serverAiKey: boolean;
  publicUrlConfigured: boolean;
  env: string;
}

const KEYS: Record<string, { id: string; secret: string; idLabel: string; secretLabel: string }> = {
  google: { id: 'google.client_id', secret: 'google.client_secret', idLabel: 'Client ID', secretLabel: 'Client secret' },
  meta: { id: 'meta.app_id', secret: 'meta.app_secret', idLabel: 'Instagram app ID', secretLabel: 'Instagram app secret' },
  slack: { id: 'slack.client_id', secret: 'slack.client_secret', idLabel: 'Client ID', secretLabel: 'Client secret' },
  github: { id: 'github.client_id', secret: 'github.client_secret', idLabel: 'Client ID', secretLabel: 'Client secret' },
  notion: { id: 'notion.client_id', secret: 'notion.client_secret', idLabel: 'Client ID', secretLabel: 'Client secret' },
};

/** The usual copy-and-paste mistakes, caught while typing. The server checks again on save. */
function localProblem(key: string, raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/\s/.test(v)) return 'This has a space or line break in it. Copy it again without extra characters.';
  if (v.includes('@')) return 'That looks like an email address. This box needs the ID or secret from the provider’s developer page, not an email or password.';
  if (key === 'meta.app_id' && !/^\d{8,20}$/.test(v)) return 'The Instagram app ID is a number of about 16 digits, for example 1234567890123456.';
  if (key === 'meta.app_secret' && !/^[0-9a-f]{24,64}$/i.test(v)) return 'The app secret is a code of 32 letters and numbers. Use the Show button next to it in Meta for Developers.';
  if (key === 'google.client_id' && !/\.apps\.googleusercontent\.com$/.test(v)) return 'A Google client ID ends with .apps.googleusercontent.com.';
  return null;
}

const KEY_HELP: Record<string, string> = {
  'meta.app_id': 'A number, about 16 digits. Meta for Developers → your app → Instagram → API setup with Instagram login.',
  'meta.app_secret': '32 letters and numbers. Next to the app ID, press Show.',
};

function KeyField({ k, label, info, value, onChange }: { k: string; label: string; info?: KeyInfo; value: string; onChange: (v: string) => void }) {
  const env = info?.source === 'env';
  const problem = localProblem(k, value);
  return (
    <Field label={label} error={problem} hint={env ? 'Set by the server environment. Change it there.' : info?.configured ? 'Saved. Type to replace it.' : KEY_HELP[k]}>
      <Input
        name={k}
        type={k.endsWith('id') ? 'text' : 'password'}
        autoComplete="off"
        spellCheck={false}
        disabled={env}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={info?.configured ? (info.preview ?? '••••••••') : ''}
        aria-invalid={problem ? true : undefined}
      />
    </Field>
  );
}

function FamilyCard({ fam, p, onSave, saving }: { fam: Platform['oauthSetup'][number]; p: Platform; onSave: (values: Record<string, string | null>) => void; saving: boolean }) {
  const keys = KEYS[fam.family];
  const [open, setOpen] = useState(false);
  const [vals, setVals] = useState<Record<string, string>>({});
  if (!keys) return null;
  const idInfo = p.settings[keys.id];
  const secretInfo = p.settings[keys.secret];
  const ready = !!idInfo?.configured && !!secretInfo?.configured;
  const dirty = Object.values(vals).some((v) => v.trim());
  const invalid = Object.entries(vals).some(([k, v]) => localProblem(k, v));
  return (
    <li className="rounded-lg border border-line">
      <button className="flex w-full items-center gap-3 px-4 py-3 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {ready ? <CheckCircle2 size={18} className="text-ok" /> : <CircleAlert size={18} className="text-faint" />}
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{fam.label}</span>
          <span className="block text-[13px] text-muted">{ready ? 'One-click sign-in is on' : 'Not set up. People paste a token instead.'}</span>
        </span>
        <Pill tone={ready ? 'ok' : 'neutral'}>{ready ? 'Ready' : 'Off'}</Pill>
        {open ? <ChevronDown size={16} className="text-faint" /> : <ChevronRight size={16} className="text-faint" />}
      </button>
      {open && (
        <div className="space-y-4 border-t border-line px-4 py-4">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            {fam.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <a className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline" href={fam.consoleUrl} target="_blank" rel="noreferrer">
            Open the {fam.label} developer console <ExternalLink size={13} />
          </a>
          <Field label="Redirect URI" hint="Paste this exactly into the provider’s settings.">
            <div className="flex gap-1.5">
              <Input readOnly value={fam.redirectUri} className="font-mono text-[12.5px]" onFocus={(e) => e.currentTarget.select()} />
              <CopyButton text={fam.redirectUri} size="md" />
            </div>
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <KeyField k={keys.id} label={keys.idLabel} info={idInfo} value={vals[keys.id] ?? ''} onChange={(v) => setVals((s) => ({ ...s, [keys.id]: v }))} />
            <KeyField k={keys.secret} label={keys.secretLabel} info={secretInfo} value={vals[keys.secret] ?? ''} onChange={(v) => setVals((s) => ({ ...s, [keys.secret]: v }))} />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {ready && idInfo?.source !== 'env' && (
              <Button variant="ghost" className="mr-auto text-danger hover:text-danger" onClick={() => onSave({ [keys.id]: null, [keys.secret]: null })}>
                Remove credentials
              </Button>
            )}
            <Button
              variant="primary"
              loading={saving}
              disabled={!dirty || invalid}
              onClick={() => {
                const out: Record<string, string> = {};
                for (const [k, v] of Object.entries(vals)) if (v.trim()) out[k] = v.trim();
                onSave(out);
                setVals({});
              }}
            >
              Save credentials
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

const HealthLine = ({ name, h }: { name: string; h: Health }) => (
  <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
    <span className="w-24 font-medium">{name}</span>
    {h.lastOkAt ? <span className="text-ok">Last message received {timeAgo(h.lastOkAt)}</span> : <span className="text-muted">Nothing received yet</span>}
    {h.lastError && (
      <span className="text-danger" title={h.lastError.detail ?? undefined}>
        Last problem {timeAgo(h.lastError.at)}: {h.lastError.detail ?? 'rejected'}
      </span>
    )}
  </li>
);

interface SafetyCheck {
  id: string;
  level: 'ok' | 'warn' | 'bad';
  title: string;
  detail: string;
  fix?: string;
}

/** Plain-language checks of how this server is set up, each with what to do about it. */
function SafetyCheckCard() {
  const q = useQuery({ queryKey: ['safety-check'], queryFn: () => api.get<{ checks: SafetyCheck[]; problems: number }>('/admin/security-check') });
  const d = q.data;
  const order = { bad: 0, warn: 1, ok: 2 } as const;
  const checks = [...(d?.checks ?? [])].sort((a, b) => order[a.level] - order[b.level]);
  return (
    <Card
      id="safety-check"
      title="Server safety check"
      hint="How this installation is set up, in plain words. Fix the red and amber items before you let real customers in."
      footer={
        <Button onClick={() => void q.refetch()} loading={q.isFetching}>
          Check again
        </Button>
      }
    >
      {q.isLoading ? (
        <Loading />
      ) : q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : (
        <>
          <Notice tone={d!.problems === 0 ? 'ok' : checks.some((c) => c.level === 'bad') ? 'danger' : 'signal'} title={d!.problems === 0 ? 'Everything looks good' : `${d!.problems} ${d!.problems === 1 ? 'thing needs' : 'things need'} your attention`}>
            {d!.problems === 0 ? 'This only checks settings. It cannot promise nothing can go wrong, so keep the server updated.' : 'Details below, with what to do about each.'}
          </Notice>
          <ul className="divide-y divide-line text-sm">
            {checks.map((c) => (
              <li key={c.id} className="flex items-start gap-3 py-3" data-level={c.level}>
                {c.level === 'ok' ? <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-ok" aria-label="Fine" /> : <CircleAlert size={18} className={`mt-0.5 shrink-0 ${c.level === 'bad' ? 'text-danger' : 'text-signal-ink'}`} aria-label={c.level === 'bad' ? 'Needs fixing' : 'Worth fixing'} />}
                <div className="min-w-0">
                  <div className="font-medium">{c.title}</div>
                  <div className="text-[13.5px] text-muted">{c.detail}</div>
                  {c.fix && c.level !== 'ok' && <div className="mt-1 text-[13.5px]">{c.fix}</div>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

export function PlatformTab() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['platform'], queryFn: () => api.get<Platform>('/admin/platform'), refetchInterval: 15_000 });
  const save = useAction((values: Record<string, string | null>) => api.put('/admin/platform', { values }), {
    success: 'Saved.',
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['platform'] }),
  });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const p = q.data!;
  const queued = p.queue.filter((j) => j.status === 'queued' || j.status === 'pending').reduce((a, j) => a + j.c, 0);
  const failed = p.queue.filter((j) => j.status === 'failed').reduce((a, j) => a + j.c, 0);
  return (
    <div className="space-y-5">
      <Notice tone="info" title="Server settings">
        Only you, the first person to sign up, can see this tab. These settings apply to every workspace on this server.
      </Notice>

      <SafetyCheckCard />

      <Card title="Health" hint="What this server needs to reach customers and sign people in.">
        <ul className="divide-y divide-line text-sm">
          <li className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>
              Public address <span className="font-mono text-[13px] text-muted">{p.webhooks.publicUrl}</span>
            </span>
            {p.publicUrlConfigured && p.webhooks.https ? <Pill tone="ok">HTTPS</Pill> : <Pill tone="signal">{p.publicUrlConfigured ? 'Not HTTPS' : 'APP_URL not set'}</Pill>}
          </li>
          <li className="flex items-center justify-between gap-2 py-2">
            <span>Shared Gemini key</span>
            {p.serverAiKey ? <Pill tone="ok">Set</Pill> : <Pill>Each workspace adds its own</Pill>}
          </li>
          <li className="flex items-center justify-between gap-2 py-2">
            <span>Background jobs</span>
            <span className="text-muted">
              {queued} waiting{failed ? `, ${failed} failed` : ''}
            </span>
          </li>
          <li className="flex items-center justify-between gap-2 py-2">
            <span>People with accounts</span>
            <span className="num text-muted">{p.users}</span>
          </li>
        </ul>
        {(!p.publicUrlConfigured || !p.webhooks.https) && (
          <Notice tone="signal" title="Set APP_URL to your public https address">
            Instagram, WhatsApp and Google only talk to a public https address. Set the APP_URL environment variable where you host this app, then restart it.
          </Notice>
        )}
      </Card>

      <Card title="One-click sign-in for apps" hint="Optional. Add each provider’s credentials once, and anyone can then connect that app with a single click.">
        <Notice tone="info" title="You can skip this whole section">
          Every app can be connected on the Apps page by pasting a token, and that is the easiest way to start. Instagram, for instance, only needs the token from Meta’s <em>Generate token</em> button. You only need these boxes if you want a “Connect with Instagram / Google / Slack” button that signs in other people’s accounts.
        </Notice>
        <ul className="mt-3 space-y-2.5">
          {p.oauthSetup.map((f) => (
            <FamilyCard key={f.family} fam={f} p={p} saving={save.isPending} onSave={(values) => save.mutate(values)} />
          ))}
        </ul>
      </Card>

      <Card title="Instagram and WhatsApp webhooks" hint="Needed for WhatsApp. Optional for Instagram, which AgentHive checks every few seconds without a webhook; add one only for instant delivery. Paste these into your Meta app under Webhooks.">
        <Field label="Instagram callback URL">
          <div className="flex gap-1.5">
            <Input readOnly value={p.webhooks.instagramCallbackUrl} className="font-mono text-[12.5px]" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={p.webhooks.instagramCallbackUrl} size="md" />
          </div>
        </Field>
        <Field label="WhatsApp callback URL">
          <div className="flex gap-1.5">
            <Input readOnly value={p.webhooks.whatsappCallbackUrl} className="font-mono text-[12.5px]" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={p.webhooks.whatsappCallbackUrl} size="md" />
          </div>
        </Field>
        <Field label="Verify token" hint={p.webhooks.metaAppSecretConfigured ? 'Messages are checked against your app secret.' : 'Add the Meta app secret above, or incoming messages are rejected.'}>
          <div className="flex gap-1.5">
            <Input readOnly value={p.webhooks.metaVerifyToken} className="font-mono text-[12.5px]" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={p.webhooks.metaVerifyToken} size="md" />
          </div>
        </Field>
        <ul className="divide-y divide-line border-t border-line">
          <HealthLine name="Instagram" h={p.webhooks.instagram} />
          <HealthLine name="WhatsApp" h={p.webhooks.whatsapp} />
          <HealthLine name="Telegram" h={p.webhooks.telegram} />
        </ul>
      </Card>

      <Card title="Recent webhook activity" hint="The last messages this server received from outside, and whether it accepted them.">
        {p.recentWebhookEvents.length === 0 ? (
          <p className="text-sm text-muted">Nothing yet.</p>
        ) : (
          <ul className="-mx-4 divide-y divide-line text-sm sm:-mx-5">
            {p.recentWebhookEvents.map((e, i) => (
              <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 sm:px-5">
                {e.ok ? <CheckCircle2 size={15} className="text-ok" /> : <CircleAlert size={15} className="text-danger" />}
                <span className="w-20 font-medium capitalize">{e.provider}</span>
                <span className="text-muted">{e.kind}</span>
                <span className="min-w-0 flex-1 truncate text-muted">{e.detail}</span>
                <time className="text-xs text-faint" dateTime={e.at} title={dateTime(e.at)}>
                  {timeAgo(e.at)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
