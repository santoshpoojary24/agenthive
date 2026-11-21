import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Code2, ShieldCheck } from 'lucide-react';
import { api, errorText } from '../lib/api';
import { useSession } from '../lib/session';
import { normalizeCode } from '../lib/engineer';
import { Button, Field, Input, Loading, Notice, Select } from '../ui/kit';
import { AuthFrame } from './Auth';

interface Lookup {
  userCode: string;
  client: string;
  name: string;
  valid: boolean;
  reason?: string;
}

const CLIENT_LABEL: Record<string, string> = { vscode: 'VS Code' };

/**
 * Where "Sign in" in the VS Code extension lands. The person checks the code matches the one in the editor, picks which
 * workspace the editor may use, and approves (or declines). The editor then collects its own narrow token; nothing secret
 * passes through this page.
 */
export default function ConnectEditor() {
  const [sp, setSp] = useSearchParams();
  const { workspaces } = useSession();
  const code = normalizeCode(sp.get('code'));
  const [typed, setTyped] = useState('');
  const usable = workspaces.filter((w) => w.role !== 'viewer');
  const [wid, setWid] = useState(() => usable[0]?.id ?? '');
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<'approved' | 'declined' | null>(null);
  const info = useQuery({ queryKey: ['device', code], queryFn: () => api.get<Lookup>(`/device/lookup?code=${encodeURIComponent(code!)}`), enabled: !!code && !outcome, retry: false, staleTime: 0, gcTime: 0 });

  if (!code) {
    const typedCode = normalizeCode(typed);
    return (
      <AuthFrame title="Connect your editor" subtitle="Enter the code your editor is showing.">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (typedCode) setSp({ code: typedCode }, { replace: true });
          }}
        >
          <Field label="Code from your editor" hint="Looks like BCDF-2345.">
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="BCDF-2345" autoFocus autoComplete="off" spellCheck={false} maxLength={12} className="text-center font-mono text-lg tracking-widest" />
          </Field>
          <Button type="submit" variant="primary" className="w-full" disabled={!typedCode}>
            Continue
          </Button>
        </form>
      </AuthFrame>
    );
  }

  if (info.isLoading) return <Loading />;

  if (outcome === 'approved') {
    const w = workspaces.find((x) => x.id === wid);
    return (
      <AuthFrame title="You are connected" subtitle={`Your editor can now use ${w?.name ?? 'your workspace'}.`}>
        <div className="space-y-4">
          <Notice tone="ok" title={<span className="flex items-center gap-2"><CheckCircle2 size={17} aria-hidden /> Approved</span>}>
            Go back to VS Code. It signs in on its own within a few seconds. You can close this tab.
          </Notice>
          <p className="text-sm text-muted">You can see and disconnect your editors any time in the AI Engineer page, under “Editors”.</p>
          {w && (
            <Link to={`/w/${w.id}/engineer`} className="flex h-[var(--ctl-h)] items-center justify-center rounded-md border border-line2 bg-panel text-sm font-medium hover:bg-panel2">
              Open the AI Engineer
            </Link>
          )}
        </div>
      </AuthFrame>
    );
  }
  if (outcome === 'declined') {
    return (
      <AuthFrame title="Declined" subtitle="Nothing was connected.">
        <p className="text-sm text-muted">If you did not start this from your own editor, you can ignore it. The code stops working by itself.</p>
      </AuthFrame>
    );
  }

  const d = info.data;
  if (info.isError || !d || !d.valid) {
    return (
      <AuthFrame title="This code does not work" subtitle={info.isError ? errorText(info.error) : d?.reason}>
        <div className="space-y-3">
          <p className="text-sm text-muted">Go back to VS Code, choose “AgentHive: Sign In” again, and use the new page it opens.</p>
          <Button className="w-full" onClick={() => setSp({}, { replace: true })}>
            Enter a different code
          </Button>
        </div>
      </AuthFrame>
    );
  }

  const act = async (what: 'approve' | 'deny') => {
    setBusy(what);
    setError(null);
    try {
      if (what === 'approve') await api.post('/device/approve', { userCode: d.userCode, workspaceId: wid });
      else await api.post('/device/deny', { userCode: d.userCode });
      setOutcome(what === 'approve' ? 'approved' : 'declined');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const client = CLIENT_LABEL[d.client] ?? d.client;
  return (
    <AuthFrame title={`Connect ${client}`} subtitle={d.name ? `“${d.name}” is asking to sign in.` : `${client} is asking to sign in.`}>
      <div className="space-y-5">
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="rounded-xl border border-line2 bg-panel2 p-4 text-center">
          <p className="text-xs font-medium uppercase tracking-wide text-faint">Code</p>
          <p className="mt-1 font-mono text-3xl font-semibold tracking-[0.18em]" data-testid="device-code">
            {d.userCode}
          </p>
          <p className="mt-2 text-sm text-muted">Approve only if this is the same code your editor is showing right now.</p>
        </div>

        {usable.length === 0 ? (
          <Notice tone="signal" title="You need to be a member">
            Viewers cannot connect an editor. Ask an owner or admin to change your role.
          </Notice>
        ) : (
          <Field label="Which workspace may it use?">
            <Select value={wid} onChange={(e) => setWid(e.target.value)}>
              {usable.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
          </Field>
        )}

        <ul className="space-y-2.5 text-sm">
          <li className="flex gap-2.5">
            <Code2 size={17} className="mt-0.5 shrink-0 text-brand" aria-hidden />
            <span>It can chat with the AI Engineer for you (this uses your workspace’s AI budget) and list your workflows, runs and AI employees.</span>
          </li>
          <li className="flex gap-2.5">
            <ShieldCheck size={17} className="mt-0.5 shrink-0 text-brand" aria-hidden />
            <span>It cannot read your inbox, customers or connected apps, change settings, or act as an owner. It works for 90 days, and you can disconnect it any time.</span>
          </li>
        </ul>

        <div className="flex gap-2.5">
          <Button variant="primary" className="flex-1" loading={busy === 'approve'} disabled={!wid || busy !== null} onClick={() => void act('approve')}>
            Approve
          </Button>
          <Button className="flex-1" loading={busy === 'deny'} disabled={busy !== null} onClick={() => void act('deny')}>
            Decline
          </Button>
        </div>
      </div>
    </AuthFrame>
  );
}
