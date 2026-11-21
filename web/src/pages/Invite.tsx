import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, errorText } from '../lib/api';
import { useSession } from '../lib/session';
import { Button, Loading, Notice } from '../ui/kit';
import { AuthFrame } from './Auth';

export function InvitePage() {
  const { token = '' } = useParams();
  const { user, loading, refresh } = useSession();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['invite', token], queryFn: () => api.get<{ workspaceName: string; email: string; role: string }>(`/auth/invites/${token}`), retry: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (loading || q.isLoading) return <Loading />;
  if (q.isError)
    return (
      <AuthFrame title="This invite does not work" subtitle={errorText(q.error)} footer={<Link className="font-medium text-brand hover:underline" to="/">Go to AgentHive</Link>}>
        <p className="text-sm text-muted">Ask the person who invited you to send a new link.</p>
      </AuthFrame>
    );
  const inv = q.data!;
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await api.post<{ workspaceId?: string; workspace?: { id: string } }>(`/auth/invites/${token}/accept`);
      await refresh();
      const id = out.workspaceId ?? out.workspace?.id;
      nav(id ? `/w/${id}` : '/', { replace: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const roleText = inv.role === 'admin' ? 'an admin' : inv.role === 'viewer' ? 'a viewer' : 'a member';
  return (
    <AuthFrame title={`Join ${inv.workspaceName}`} subtitle={`You were invited as ${roleText} using ${inv.email}.`}>
      {error && <Notice tone="danger" className="mb-4">{error}</Notice>}
      {user ? (
        <div className="space-y-3">
          <p className="text-sm text-muted">
            Signed in as <strong className="text-text">{user.email}</strong>.
          </p>
          <Button variant="primary" className="w-full" loading={busy} onClick={accept}>
            Join workspace
          </Button>
          {user.email.toLowerCase() !== inv.email.toLowerCase() && <Notice tone="signal">This invite is for {inv.email}. Sign out and sign in with that address to accept it.</Notice>}
        </div>
      ) : (
        <div className="space-y-3">
          <Link to={`/signup?invite=${encodeURIComponent(token)}&email=${encodeURIComponent(inv.email)}`} className="flex h-[var(--ctl-h)] items-center justify-center rounded-md bg-brand text-sm font-medium text-brand-ink hover:bg-brand-hover">
            Create an account to join
          </Link>
          <Link to={`/login?next=${encodeURIComponent(`/invite/${token}`)}`} className="flex h-[var(--ctl-h)] items-center justify-center rounded-md border border-line2 bg-panel text-sm font-medium hover:bg-panel2">
            I already have an account
          </Link>
        </div>
      )}
    </AuthFrame>
  );
}
