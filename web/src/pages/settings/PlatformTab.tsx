import { useState } from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dateTime, timeAgo } from '../../lib/format';
import { Button, CopyButton, ErrorState, Field, Input, Loading, Notice, Pill } from '../../ui/kit';
import { useToast } from '../../ui/toast';
import { Card } from './shared';

interface Health {
  lastOkAt: string | null;
  lastError: { at: string; detail: string | null } | null;
}
interface Platform {
  settings: Record<string, { configured: boolean; source: string; preview?: string }>;
  webhooks: { publicUrl: string; https: boolean; metaVerifyToken: string; metaAppSecretConfigured: boolean; instagramCallbackUrl: string; whatsappCallbackUrl: string; instagram: Health; whatsapp: Health; telegram: Health };
  recentWebhookEvents: { provider: string; kind: string; ok: boolean; detail: string | null; at: string }[];
  queue: { status: string; c: number }[];
  users: number;
  serverAiKey: boolean;
  publicUrlConfigured: boolean;
  env: string;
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

function RazorpayPlatformCard({ p }: { p: Platform }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [keyId, setKeyId] = useState('');
  const [keySecret, setKeySecret] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const keySetting = p.settings?.['razorpay.key_id'];
  const secretSetting = p.settings?.['razorpay.key_secret'];
  const webhookSetting = p.settings?.['razorpay.webhook_secret'];
  const webhookUrl = `${p.webhooks.publicUrl.replace(/\/$/, '')}/webhooks/razorpay`;

  const save = useMutation({
    mutationFn: async (values: Record<string, string | null>) => api.put('/admin/platform', { values }),
    onSuccess: () => {
      toast.show('Razorpay test credentials saved.', 'ok');
      setKeyId('');
      setKeySecret('');
      setWebhookSecret('');
      qc.invalidateQueries({ queryKey: ['platform'] });
    },
    onError: (e: Error) => toast.show(e.message, 'error'),
  });

  return (
    <Card
      title="Razorpay Test Mode Gateway"
      hint="Configure Razorpay Test Mode credentials (rzp_test_...). Live keys (rzp_live_) are blocked. Without API keys, workspaces use the built-in Razorpay Test Simulator."
    >
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={keySetting?.configured && secretSetting?.configured ? 'ok' : 'signal'}>
            {keySetting?.configured && secretSetting?.configured ? `Test API active (${keySetting.preview ?? 'rzp_test'})` : 'Built-in Test Simulator active'}
          </Pill>
          {webhookSetting?.configured && <Pill tone="ok">Webhook secret set</Pill>}
        </div>
        <Field label="Razorpay webhook URL">
          <div className="flex gap-1.5">
            <Input readOnly value={webhookUrl} className="font-mono text-[12.5px]" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={webhookUrl} size="md" />
          </div>
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Test Key ID" hint={keySetting?.preview ? `Current: ${keySetting.preview}` : 'Starts with rzp_test_'}>
            <Input value={keyId} onChange={(e) => setKeyId(e.target.value)} placeholder="rzp_test_..." />
          </Field>
          <Field label="Test Key Secret" hint={secretSetting?.configured ? `Saved (${secretSetting.preview})` : 'From Razorpay Test Dashboard'}>
            <Input type="password" value={keySecret} onChange={(e) => setKeySecret(e.target.value)} placeholder="Enter key secret" />
          </Field>
          <Field label="Webhook Secret (optional)" hint={webhookSetting?.configured ? `Saved (${webhookSetting.preview})` : 'For /webhooks/razorpay'}>
            <Input type="password" value={webhookSecret} onChange={(e) => setWebhookSecret(e.target.value)} placeholder="Webhook secret" />
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            loading={save.isPending}
            disabled={!keyId.trim() && !keySecret.trim() && !webhookSecret.trim()}
            onClick={() => {
              const values: Record<string, string | null> = {};
              if (keyId.trim()) values['razorpay.key_id'] = keyId.trim();
              if (keySecret.trim()) values['razorpay.key_secret'] = keySecret.trim();
              if (webhookSecret.trim()) values['razorpay.webhook_secret'] = webhookSecret.trim();
              save.mutate(values);
            }}
          >
            Save Razorpay test keys
          </Button>
          {(keySetting?.configured || secretSetting?.configured) && (
            <Button
              size="sm"
              variant="ghost"
              loading={save.isPending}
              onClick={() => save.mutate({ 'razorpay.key_id': null, 'razorpay.key_secret': null, 'razorpay.webhook_secret': null })}
            >
              Clear keys (use simulator)
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

export function PlatformTab() {
  const q = useQuery({ queryKey: ['platform'], queryFn: () => api.get<Platform>('/admin/platform'), refetchInterval: 15_000 });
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

      <RazorpayPlatformCard p={p} />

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
