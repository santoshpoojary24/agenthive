import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Clock, Cookie, Download, ShieldCheck } from 'lucide-react';
import { downloadJsonFile, useConsentState, useLegalInfo, useRecordConsent, type ConsentPurposes } from '../lib/consent';
import { errorText } from '../lib/api';
import { Button, ErrorState, Loading, Notice, Pill, Switch } from '../ui/kit';
import { useToast } from '../ui/toast';
import { LegalFrame } from './legal/LegalFrame';

const DEFAULT_PURPOSES: ConsentPurposes = {
  essential: true,
  preferences: false,
  analytics: false,
  ai_processing: false,
  communications: false,
};

export default function CookiesPage() {
  const toast = useToast();
  const legal = useLegalInfo();
  const consent = useConsentState();
  const save = useRecordConsent();
  const [purposes, setPurposes] = useState<ConsentPurposes>(DEFAULT_PURPOSES);

  useEffect(() => {
    if (consent.data?.purposes) {
      setPurposes(consent.data.purposes);
    }
  }, [consent.data]);

  const submit = async (action: 'accept_all' | 'reject_non_essential' | 'update') => {
    try {
      const res = await save.mutateAsync({
        action,
        purposes,
        source: 'cookies_page',
        language: 'en',
      });
      setPurposes(res.purposes);
      toast.show(`Cookie preferences recorded (${res.receipt.timestampIst}).`);
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  if (legal.isLoading || consent.isLoading) return <Loading />;
  if (legal.isError) return <ErrorState error={legal.error} retry={() => legal.refetch()} />;

  const info = legal.data!;
  const state = consent.data;
  const receipt = state?.latestReceipt;

  return (
    <LegalFrame
      badge="India DPDP Act, 2023 & IT Act, 2000 Compliant"
      title="Cookies & Local Storage Policy"
      subtitle="Full transparency on every cookie and browser storage key used by AgentHive, why it is used, how long it is kept, and server-timestamped controls over your preferences."
    >
      {receipt ? (
        <Notice
          tone="ok"
          title="Timestamped Server Consent Receipt Active"
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<Download size={14} />}
              onClick={() => downloadJsonFile(`agenthive-consent-receipt-${receipt.receiptId}.json`, receipt)}
            >
              Download Receipt
            </Button>
          }
        >
          <div className="mt-1 grid gap-1 text-xs sm:grid-cols-2">
            <span>Receipt ID: <code className="font-mono">{receipt.receiptId}</code></span>
            <span>Action: <strong className="uppercase">{receipt.action.replace(/_/g, ' ')}</strong></span>
            <span>IST Timestamp: <strong>{receipt.timestampIst}</strong></span>
            <span>UTC Timestamp: <code className="font-mono">{receipt.timestampUtc}</code></span>
            <span>Notice Version: <code className="font-mono">{receipt.noticeVersion}</code></span>
            <span>Policy SHA-256: <code className="font-mono">{receipt.policyHash.slice(0, 20)}…</code></span>
          </div>
        </Notice>
      ) : (
        <Notice tone="signal" title="No cookie preference saved yet">
          Choose your preferences below. Until you consent to optional categories, only strictly necessary security cookies are active.
        </Notice>
      )}

      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <Cookie size={18} className="text-brand" aria-hidden />
              Manage Cookie & Processing Preferences
            </h2>
            <p className="mt-1 text-sm text-muted">
              Each change creates an immutable, timestamped record in our backend ledger tied to notice version <code>{info.noticeVersion}</code>.
            </p>
          </div>
          <Link to="/consent" className="text-xs font-medium text-brand hover:underline">
            View full consent ledger & DPDP rights →
          </Link>
        </div>

        <div className="divide-y divide-line">
          {info.purposes.map((p) => {
            const checked = p.required ? true : Boolean(purposes[p.key]);
            return (
              <div key={p.key} className="flex flex-col gap-3 py-4 first:pt-1 last:pb-1 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{p.titleEn}</span>
                    {p.required ? <Pill tone="brand">Always active</Pill> : <Pill tone={checked ? 'ok' : 'neutral'}>{checked ? 'Allowed' : 'Off'}</Pill>}
                  </div>
                  <p className="text-sm text-muted">{p.descriptionEn}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-faint">
                    <span>Legal basis: {p.legalBasis}</span>
                    <span>Retention: {p.retention}</span>
                  </div>
                </div>
                <div className="shrink-0 pt-0.5">
                  <Switch
                    checked={checked}
                    disabled={p.required || save.isPending}
                    label={p.titleEn}
                    onChange={(v) => setPurposes((prev) => ({ ...prev, [p.key]: v, essential: true }))}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2.5 border-t border-line pt-4">
          <Button variant="primary" loading={save.isPending} onClick={() => void submit('update')}>
            Save preferences
          </Button>
          <Button variant="secondary" loading={save.isPending} onClick={() => void submit('accept_all')}>
            Accept all
          </Button>
          <Button variant="secondary" loading={save.isPending} onClick={() => void submit('reject_non_essential')}>
            Reject non-essential
          </Button>
        </div>
      </section>

      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <h2 className="mb-1 flex items-center gap-2 font-display text-lg font-semibold">
          <ShieldCheck size={18} className="text-brand" aria-hidden />
          Exact Cookie & Browser Storage Inventory
        </h2>
        <p className="mb-4 text-sm text-muted">
          AgentHive does not place third-party advertising trackers or cross-site tracking pixels. Below is every cookie and local storage entry used by the platform.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wide text-faint">
                <th className="py-2.5 pr-4">Name</th>
                <th className="py-2.5 pr-4">Type</th>
                <th className="py-2.5 pr-4">Category</th>
                <th className="py-2.5 pr-4">Retention</th>
                <th className="py-2.5 pr-4">Security Flags</th>
                <th className="py-2.5">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {info.cookies.map((c) => (
                <tr key={c.name} className="align-top">
                  <td className="py-3 pr-4 font-mono text-xs font-medium">{c.name}</td>
                  <td className="py-3 pr-4 text-xs text-muted">{c.storageType}</td>
                  <td className="py-3 pr-4">
                    <Pill tone={c.category === 'essential' ? 'brand' : 'neutral'}>{c.category}</Pill>
                  </td>
                  <td className="py-3 pr-4 text-xs text-muted">{c.retention}</td>
                  <td className="py-3 pr-4 font-mono text-xs text-muted">{c.securityFlags}</td>
                  <td className="py-3 text-xs text-muted">{c.purpose}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-line bg-panel p-5 text-sm text-muted">
        <div className="flex items-center gap-2 font-semibold text-ink">
          <Clock size={16} className="text-brand" aria-hidden />
          Browser Controls & Consent Withdrawal
        </div>
        <p className="mt-1.5">
          In addition to clearing cookies in your browser settings, you can withdraw non-essential consent at any time on the{' '}
          <Link to="/consent" className="font-medium text-brand hover:underline">
            Consent & DPDP Rights Center
          </Link>
          . Withdrawing Preferences consent immediately stops optional UI preference persistence on this device and records a timestamped withdrawal in the server ledger.
        </p>
      </section>
    </LegalFrame>
  );
}
