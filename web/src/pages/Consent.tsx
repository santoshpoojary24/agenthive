import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Download, FileCheck2, Languages, Scale, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { api, errorText } from '../lib/api';
import { downloadJsonFile, useConsentState, useLegalInfo, useRecordConsent, useWithdrawConsent, type ConsentPurposes } from '../lib/consent';
import { useSession } from '../lib/session';
import { Button, ErrorState, Field, Input, Loading, Notice, Pill, Segmented, Select, Switch, Textarea } from '../ui/kit';
import { useToast } from '../ui/toast';
import { LegalFrame } from './legal/LegalFrame';

interface RightsRequest {
  id: string;
  requestType: 'access' | 'correction' | 'erasure' | 'nomination' | string;
  details: string;
  status: string;
  resolutionNote: string | null;
  dueAt: string;
  createdAt: string;
  createdAtIst: string;
}

interface GrievanceTicket {
  id: string;
  name: string;
  email: string;
  category: string;
  description: string;
  status: string;
  dueAt: string;
  dueAtIst: string;
  createdAt: string;
  createdAtIst: string;
}

const DEFAULT_PURPOSES: ConsentPurposes = {
  essential: true,
  preferences: false,
  analytics: false,
  ai_processing: false,
  communications: false,
};

export default function ConsentPage() {
  const { user } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const legal = useLegalInfo();
  const consent = useConsentState();
  const save = useRecordConsent();
  const withdraw = useWithdrawConsent();

  const [lang, setLang] = useState<'en' | 'hi'>('en');
  const [purposes, setPurposes] = useState<ConsentPurposes>(DEFAULT_PURPOSES);
  const [reqType, setReqType] = useState<'access' | 'correction' | 'erasure' | 'nomination'>('erasure');
  const [reqDetails, setReqDetails] = useState('');
  const [gName, setGName] = useState(user?.name ?? '');
  const [gEmail, setGEmail] = useState(user?.email ?? '');
  const [gCat, setGCat] = useState<'consent_withdrawal' | 'data_breach' | 'inaccurate_data' | 'unauthorized_processing' | 'erasure_delay' | 'other'>('consent_withdrawal');
  const [gDesc, setGDesc] = useState('');
  const [lastTicket, setLastTicket] = useState<GrievanceTicket | null>(null);

  useEffect(() => {
    if (consent.data?.purposes) setPurposes(consent.data.purposes);
  }, [consent.data]);
  useEffect(() => {
    if (user?.name && !gName) setGName(user.name);
    if (user?.email && !gEmail) setGEmail(user.email);
  }, [user, gName, gEmail]);

  const myRequests = useQuery({
    queryKey: ['consent', 'requests'],
    queryFn: () => api.get<{ requests: RightsRequest[] }>('/consent/requests'),
    enabled: Boolean(user),
  });
  const myGrievances = useQuery({
    queryKey: ['consent', 'grievances'],
    queryFn: () => api.get<{ grievances: GrievanceTicket[] }>('/consent/grievances'),
    enabled: Boolean(user),
  });

  const submitRights = useMutation({
    mutationFn: () => api.post<{ request: RightsRequest }>('/consent/requests', { requestType: reqType, details: reqDetails }),
    onSuccess: (res) => {
      setReqDetails('');
      void qc.invalidateQueries({ queryKey: ['consent', 'requests'] });
      toast.show(`DPDP request ${res.request.id} logged (${res.request.createdAtIst}).`);
    },
    onError: (e) => toast.show(errorText(e), 'error'),
  });

  const submitGrievance = useMutation({
    mutationFn: () => api.post<{ ticket: GrievanceTicket }>('/legal/grievances', { name: gName, email: gEmail, category: gCat, description: gDesc }),
    onSuccess: (res) => {
      setLastTicket(res.ticket);
      setGDesc('');
      if (user) void qc.invalidateQueries({ queryKey: ['consent', 'grievances'] });
      toast.show(`Grievance acknowledged: ${res.ticket.id}`);
    },
    onError: (e) => toast.show(errorText(e), 'error'),
  });

  const exportData = async () => {
    try {
      const payload = await api.get<Record<string, unknown>>('/consent/my-data');
      downloadJsonFile(`agenthive-dpdp-personal-data-${new Date().toISOString().slice(0, 10)}.json`, payload);
      toast.show('Personal data & consent ledger exported.');
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  if (legal.isLoading || consent.isLoading) return <Loading />;
  if (legal.isError) return <ErrorState error={legal.error} retry={() => legal.refetch()} />;

  const info = legal.data!;
  const history = consent.data?.history ?? [];

  return (
    <LegalFrame
      badge="Digital Personal Data Protection Act, 2023 (India)"
      title="Consent Manager & DPDP Rights Center"
      subtitle="Review the itemised notice under Section 5 of India's DPDP Act, manage or withdraw consent with cryptographic timestamps, exercise Data Principal rights, or contact the Grievance Officer."
    >
      {/* Language toggle (DPDP Section 5(3)) */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel px-4 py-3">
        <div className="flex items-center gap-2 text-sm">
          <Languages size={17} className="text-brand" aria-hidden />
          <span className="font-medium">
            {lang === 'hi' ? 'सहमति सूचना भाषा (DPDP अधिनियम धारा 5(3))' : 'Notice Language (DPDP Act Section 5(3))'}
          </span>
        </div>
        <Segmented
          label="Notice language"
          value={lang}
          onChange={setLang}
          options={[
            { value: 'en', label: 'English' },
            { value: 'hi', label: 'हिन्दी (Hindi)' },
          ]}
        />
      </div>

      {/* Itemised Consent Toggles & Withdrawal */}
      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <ShieldCheck size={18} className="text-brand" aria-hidden />
              {lang === 'hi' ? 'आइटमयुक्त सहमति और उद्देश्य (धारा 5 और 6)' : 'Itemised Consent & Processing Purposes (Sec 5 & 6)'}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {lang === 'hi'
                ? 'आप किसी भी समय सहमति दे सकते हैं, बदल सकते हैं या वापस ले सकते हैं। हर कार्रवाई सर्वर समय (IST/UTC) और नीति हैश के साथ दर्ज की जाती है।'
                : 'Consent must be free, specific, informed, and unambiguous. You may update or withdraw non-essential consent at any time; every action is server-timestamped with policy hash verification.'}
            </p>
          </div>
          <div className="text-right text-xs text-faint">
            <div>Version: <code className="font-mono">{info.noticeVersion}</code></div>
            <div>Hash: <code className="font-mono">{info.policyHash.slice(0, 16)}…</code></div>
          </div>
        </div>

        <div className="divide-y divide-line">
          {info.purposes.map((p) => {
            const checked = p.required ? true : Boolean(purposes[p.key]);
            return (
              <div key={p.key} className="flex flex-col gap-3 py-4 first:pt-1 last:pb-1 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{lang === 'hi' ? p.titleHi : p.titleEn}</span>
                    {p.required ? <Pill tone="brand">Required</Pill> : <Pill tone={checked ? 'ok' : 'neutral'}>{checked ? 'Consented' : 'Withdrawn / Off'}</Pill>}
                  </div>
                  <p className="text-sm text-muted">{lang === 'hi' ? p.descriptionHi : p.descriptionEn}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-faint">
                    <span>Data used: {p.personalDataUsed.join(', ')}</span>
                    <span>Basis: {p.legalBasis}</span>
                    <span>Retention: {p.retention}</span>
                  </div>
                </div>
                <div className="shrink-0 pt-0.5">
                  <Switch
                    checked={checked}
                    disabled={p.required || save.isPending || withdraw.isPending}
                    label={lang === 'hi' ? p.titleHi : p.titleEn}
                    onChange={(v) => setPurposes((prev) => ({ ...prev, [p.key]: v, essential: true }))}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2.5 border-t border-line pt-4">
          <Button
            variant="primary"
            loading={save.isPending}
            onClick={async () => {
              try {
                const res = await save.mutateAsync({ action: 'update', purposes, source: 'consent_page', language: lang });
                toast.show(`Consent recorded (${res.receipt.timestampIst}).`);
              } catch (e) {
                toast.show(errorText(e), 'error');
              }
            }}
          >
            Save consent choices
          </Button>
          <Button
            variant="secondary"
            loading={save.isPending}
            onClick={async () => {
              try {
                const res = await save.mutateAsync({ action: 'accept_all', source: 'consent_page', language: lang });
                setPurposes(res.purposes);
                toast.show(`All purposes accepted (${res.receipt.timestampIst}).`);
              } catch (e) {
                toast.show(errorText(e), 'error');
              }
            }}
          >
            Accept all
          </Button>
          <Button
            variant="ghost"
            className="text-danger hover:text-danger"
            icon={<Trash2 size={15} />}
            loading={withdraw.isPending}
            onClick={async () => {
              try {
                const res = await withdraw.mutateAsync({ source: 'consent_page', language: lang });
                setPurposes(res.purposes);
                toast.show(`Non-essential consent withdrawn (${res.receipt.timestampIst}).`);
              } catch (e) {
                toast.show(errorText(e), 'error');
              }
            }}
          >
            Withdraw non-essential consent
          </Button>
        </div>
      </section>

      {/* Timestamped Consent Audit Ledger */}
      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <Clock size={18} className="text-brand" aria-hidden />
              Timestamped Consent Ledger (Verifiable Proof)
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              Immutable server-side timestamp log recording every grant, update, and withdrawal with notice version, salted IP hash, and SHA-256 policy digest.
            </p>
          </div>
          {history.length > 0 && (
            <Button size="sm" variant="secondary" icon={<Download size={14} />} onClick={() => downloadJsonFile('agenthive-consent-ledger.json', history)}>
              Export Ledger JSON
            </Button>
          )}
        </div>
        {history.length === 0 ? (
          <p className="text-sm text-muted">No consent records yet for this browser/account. Save or reject above to generate your first timestamped receipt.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line uppercase tracking-wide text-faint">
                  <th className="py-2 pr-3">Timestamp (IST / UTC)</th>
                  <th className="py-2 pr-3">Action</th>
                  <th className="py-2 pr-3">Source</th>
                  <th className="py-2 pr-3">Version & Policy Hash</th>
                  <th className="py-2 pr-3">Receipt ID</th>
                  <th className="py-2">Proof</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {history.map((r) => (
                  <tr key={r.receiptId} className="align-top">
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-ink">{r.timestampIst}</div>
                      <div className="font-mono text-[11px] text-faint">{r.timestampUtc}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Pill tone={r.action === 'withdraw' || r.action === 'reject_non_essential' ? 'signal' : 'ok'}>
                        {r.action}
                      </Pill>
                    </td>
                    <td className="py-2.5 pr-3 text-muted">{r.source} ({r.language})</td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-muted">
                      <div>{r.noticeVersion}</div>
                      <div>{r.policyHash.slice(0, 16)}…</div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-muted">{r.receiptId}</td>
                    <td className="py-2.5">
                      <button
                        type="button"
                        onClick={() => downloadJsonFile(`receipt-${r.receiptId}.json`, r)}
                        className="font-medium text-brand hover:underline"
                      >
                        JSON
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* DPDP Data Principal Rights (Sec 11-14) */}
      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <FileCheck2 size={18} className="text-brand" aria-hidden />
              Your Rights as a Data Principal (DPDP Act Sections 11–14)
            </h2>
            <p className="mt-1 text-sm text-muted">
              Right to access personal data summary (Sec 11), correction & erasure (Sec 12), grievance redressal (Sec 13), and nomination (Sec 14).
            </p>
          </div>
          {user && (
            <Button variant="secondary" icon={<Download size={15} />} onClick={() => void exportData()}>
              Download my data (Sec 11)
            </Button>
          )}
        </div>

        {!user ? (
          <Notice tone="info" title="Sign in to access personal data exports & rights requests" action={<Link to="/login?next=/consent"><Button size="sm">Sign in</Button></Link>}>
            Signing in lets you download your complete personal data & consent ledger bundle and track formal correction, erasure, or nomination requests.
          </Notice>
        ) : (
          <div className="grid gap-6 lg:grid-cols-2">
            <form
              className="space-y-4 rounded-lg border border-line bg-panel2 p-4"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                submitRights.mutate();
              }}
            >
              <h3 className="text-sm font-semibold">Submit a DPDP Rights Request</h3>
              <Field label="Request type">
                <Select value={reqType} onChange={(e) => setReqType(e.target.value as typeof reqType)}>
                  <option value="access">Access personal data summary (Sec 11)</option>
                  <option value="correction">Correction / completion / update (Sec 12)</option>
                  <option value="erasure">Erasure / deletion of personal data (Sec 12)</option>
                  <option value="nomination">Nominate another person (Sec 14)</option>
                </Select>
              </Field>
              <Field label="Request details" hint="Include workspace/account details or nominee name if nominating under Section 14.">
                <Textarea rows={3} required minLength={5} value={reqDetails} onChange={(e) => setReqDetails(e.target.value)} placeholder="Describe what data you want corrected, erased, exported, or who you are nominating..." />
              </Field>
              <Button type="submit" variant="primary" loading={submitRights.isPending} disabled={reqDetails.trim().length < 5}>
                Submit DPDP Request
              </Button>
            </form>

            <div className="space-y-2.5">
              <h3 className="text-sm font-semibold">Your Submitted Rights Requests</h3>
              {myRequests.isLoading ? (
                <Loading inline />
              ) : (myRequests.data?.requests ?? []).length === 0 ? (
                <p className="text-sm text-muted">No DPDP rights requests submitted yet.</p>
              ) : (
                <ul className="space-y-2">
                  {myRequests.data!.requests.map((r) => (
                    <li key={r.id} className="rounded-lg border border-line bg-panel2 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold">{r.id}</span>
                        <Pill tone={r.status === 'resolved' ? 'ok' : 'brand'}>{r.requestType} · {r.status}</Pill>
                      </div>
                      <p className="mt-1 text-muted">{r.details}</p>
                      <div className="mt-1 text-faint">Logged: {r.createdAtIst}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Grievance Redressal Officer (DPDP Sec 13 & IT Rules 2021) */}
      <section className="rounded-xl border border-line bg-panel p-5 sm:p-6">
        <div className="mb-4 grid gap-4 md:grid-cols-2">
          <div>
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <ShieldAlert size={18} className="text-brand" aria-hidden />
              Grievance Officer & Redressal (DPDP Sec 13 / IT Rules 2021)
            </h2>
            <p className="mt-1 text-sm text-muted">
              Under Section 13 of the DPDP Act, 2023 and Rule 3(2) of the IT (Intermediary Guidelines) Rules, 2021, you have the right to accessible grievance redressal before approaching the Data Protection Board of India.
            </p>
            <div className="mt-3 space-y-1 rounded-lg border border-line bg-panel2 p-3.5 text-xs">
              <div><strong>Data Fiduciary:</strong> {info.entity.entityName} ({info.entity.entityAddress})</div>
              <div><strong>Grievance Officer:</strong> {info.entity.grievanceOfficerName}</div>
              <div><strong>Contact Email:</strong> <code className="font-mono">{info.entity.grievanceOfficerEmail}</code></div>
              <div><strong>Resolution SLA:</strong> Within {info.entity.grievanceResponseDays} days of acknowledgement</div>
            </div>
          </div>

          <form
            className="space-y-3 rounded-lg border border-line bg-panel2 p-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              submitGrievance.mutate();
            }}
          >
            <h3 className="text-sm font-semibold">File a Privacy or Compliance Grievance</h3>
            {lastTicket && (
              <Notice tone="ok" title={`Ticket ${lastTicket.id} acknowledged`}>
                Timestamp: {lastTicket.createdAtIst}. Expected resolution by {lastTicket.dueAtIst}.
              </Notice>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Your name">
                <Input required value={gName} onChange={(e) => setGName(e.target.value)} placeholder="Asha Rao" />
              </Field>
              <Field label="Email">
                <Input type="email" required value={gEmail} onChange={(e) => setGEmail(e.target.value)} placeholder="you@business.com" />
              </Field>
            </div>
            <Field label="Category">
              <Select value={gCat} onChange={(e) => setGCat(e.target.value as typeof gCat)}>
                <option value="consent_withdrawal">Consent withdrawal issue</option>
                <option value="erasure_delay">Data erasure / correction delay</option>
                <option value="unauthorized_processing">Unauthorized data processing</option>
                <option value="data_breach">Security or breach concern</option>
                <option value="inaccurate_data">Inaccurate personal data</option>
                <option value="other">Other DPDP / IT Act grievance</option>
              </Select>
            </Field>
            <Field label="Description">
              <Textarea rows={3} required minLength={10} value={gDesc} onChange={(e) => setGDesc(e.target.value)} placeholder="Explain the issue and any workspace/receipt IDs..." />
            </Field>
            <Button type="submit" variant="primary" loading={submitGrievance.isPending} disabled={gDesc.trim().length < 10}>
              Submit Grievance
            </Button>
          </form>
        </div>

        {user && (myGrievances.data?.grievances ?? []).length > 0 && (
          <div className="mt-4 border-t border-line pt-4">
            <h3 className="mb-2 text-sm font-semibold">Your Grievance Tickets</h3>
            <ul className="grid gap-2 sm:grid-cols-2">
              {myGrievances.data!.grievances.map((g) => (
                <li key={g.id} className="rounded-lg border border-line bg-panel2 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold">{g.id}</span>
                    <Pill tone="brand">{g.status}</Pill>
                  </div>
                  <p className="mt-1 text-muted">{g.description}</p>
                  <div className="mt-1 text-faint">Submitted: {g.createdAtIst} · Due: {g.dueAtIst}</div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Mandatory India Legal Disclosures */}
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-line bg-panel p-5 text-sm">
          <h3 className="flex items-center gap-2 font-semibold">
            <Scale size={16} className="text-brand" aria-hidden />
            Mandatory India Compliance Disclosures
          </h3>
          <ul className="mt-2.5 space-y-2 text-xs leading-relaxed text-muted">
            <li><strong>Governing Law:</strong> {info.india.governingLaw}</li>
            <li><strong>Children&apos;s Data (Sec 9):</strong> AgentHive is intended strictly for individuals aged {info.india.childAgeThreshold}+. We do not knowingly track, profile, or target behavioural advertising at minors without verifiable parental consent.</li>
            <li><strong>Data Retention (Sec 8(7)):</strong> {info.india.dataRetentionDefault}</li>
          </ul>
        </div>
        <div className="rounded-xl border border-line bg-panel p-5 text-sm">
          <h3 className="flex items-center gap-2 font-semibold">
            <CheckCircle2 size={16} className="text-ok" aria-hidden />
            Security Safeguards & Escalation
          </h3>
          <ul className="mt-2.5 space-y-2 text-xs leading-relaxed text-muted">
            <li><strong>Reasonable Security (IT Rules 2011 / DPDP Sec 8(5)):</strong> {info.india.securityPractices}</li>
            <li><strong>Cross-Border Processing (Sec 16):</strong> {info.india.crossBorderNote}</li>
            <li><strong>Board Escalation (Sec 13 & 27):</strong> {info.india.boardEscalation}</li>
          </ul>
        </div>
      </section>
    </LegalFrame>
  );
}

export function PrivacyPage() {
  const legal = useLegalInfo();
  if (legal.isLoading) return <Loading />;
  if (legal.isError) return <ErrorState error={legal.error} retry={() => legal.refetch()} />;
  const info = legal.data!;

  return (
    <LegalFrame
      badge="India DPDP Act, 2023 & IT Rules, 2011"
      title="Privacy Notice (India)"
      subtitle={`Notice Version ${info.noticeVersion} · Policy SHA-256 ${info.policyHash.slice(0, 16)}…`}
    >
      <section className="space-y-4 rounded-xl border border-line bg-panel p-6 text-sm leading-relaxed text-muted">
        <h2 className="font-display text-lg font-semibold text-ink">1. Data Fiduciary Identity & Scope</h2>
        <p>
          {info.entity.entityName} ({info.entity.entityAddress}) acts as the Data Fiduciary for account, workspace configuration, security logs, and consent records processed on AgentHive. For business customer data you connect into your workspace, you act as the Data Fiduciary and AgentHive acts as a Data Processor on your instructions.
        </p>

        <h2 className="font-display text-lg font-semibold text-ink">2. Categories of Personal Data & Purposes (DPDP Sec 5)</h2>
        <ul className="list-disc space-y-1.5 pl-5">
          {info.purposes.map((p) => (
            <li key={p.key}>
              <strong className="text-ink">{p.titleEn}:</strong> {p.descriptionEn} <em>({p.legalBasis}; Retention: {p.retention})</em>
            </li>
          ))}
        </ul>

        <h2 className="font-display text-lg font-semibold text-ink">3. Reasonable Security Practices (IT Rules 2011 & DPDP Sec 8(5))</h2>
        <p>{info.india.securityPractices}</p>

        <h2 className="font-display text-lg font-semibold text-ink">4. Cross-Border Transfers & AI Providers (DPDP Sec 16)</h2>
        <p>{info.india.crossBorderNote}</p>

        <h2 className="font-display text-lg font-semibold text-ink">5. Data Principal Rights & Grievance Officer</h2>
        <p>
          Under Sections 11–14 of the DPDP Act, 2023, you may access, export, correct, erase, nominate, or withdraw consent via the{' '}
          <Link to="/consent" className="font-medium text-brand hover:underline">Consent & DPDP Rights Center</Link>, or contact{' '}
          <strong className="text-ink">{info.entity.grievanceOfficerName}</strong> at <code className="font-mono">{info.entity.grievanceOfficerEmail}</code>.
        </p>
      </section>
    </LegalFrame>
  );
}

export function TermsPage() {
  const legal = useLegalInfo();
  if (legal.isLoading) return <Loading />;
  if (legal.isError) return <ErrorState error={legal.error} retry={() => legal.refetch()} />;
  const info = legal.data!;

  return (
    <LegalFrame
      badge="Information Technology Act, 2000 & Indian Contract Act, 1872"
      title="Terms of Service (India)"
      subtitle="Terms governing access to AgentHive workspaces, AI employees, automations, and connected apps in India."
    >
      <section className="space-y-4 rounded-xl border border-line bg-panel p-6 text-sm leading-relaxed text-muted">
        <h2 className="font-display text-lg font-semibold text-ink">1. Acceptance & Capacity to Contract</h2>
        <p>
          By creating an account or accessing {info.entity.entityName}, you confirm that you are at least 18 years old and legally competent to enter into a binding agreement under the Indian Contract Act, 1872 and Section 9 of the DPDP Act, 2023.
        </p>

        <h2 className="font-display text-lg font-semibold text-ink">2. Acceptable Use & IT Rules, 2021 Due Diligence</h2>
        <p>
          In accordance with Rule 3(1)(b) of the Information Technology (Intermediary Guidelines and Digital Media Ethics Code) Rules, 2021, you must not use AI employees, automations, or voice/messaging connectors to transmit unlawful, fraudulent, defamatory, infringing, deceptive, impersonating, or malware-containing content, or send unsolicited spam.
        </p>

        <h2 className="font-display text-lg font-semibold text-ink">3. Customer Consents & Connected Apps</h2>
        <p>
          When connecting WhatsApp, Instagram, Gmail, Telegram, or voice calling lines, you are responsible as Data Fiduciary for obtaining valid prior consent from your end-customers before automating replies or outbound calls.
        </p>

        <h2 className="font-display text-lg font-semibold text-ink">4. AI Outputs & Spending Controls</h2>
        <p>
          AI models can make mistakes. Use AgentHive&apos;s approval gates, budgets, and fallback controls to review sensitive actions before execution.
        </p>

        <h2 className="font-display text-lg font-semibold text-ink">5. Governing Law & Jurisdiction</h2>
        <p>
          These Terms are governed by the laws of India ({info.india.governingLaw}). Grievances may be submitted via{' '}
          <Link to="/consent" className="font-medium text-brand hover:underline">the DPDP Grievance Portal</Link> or sent to{' '}
          <code className="font-mono">{info.entity.grievanceOfficerEmail}</code>.
        </p>
      </section>
    </LegalFrame>
  );
}
