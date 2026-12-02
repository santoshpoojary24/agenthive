import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogOut, Mail, UserMinus, X } from 'lucide-react';
import { useSession, useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { dateTime } from '../../lib/format';
import type { Invite, Member, Role } from '../../lib/types';
import { Button, CopyButton, ErrorState, Field, IconButton, Input, Loading, Notice, Pill, Select } from '../../ui/kit';
import { PersonBadge } from '../../ui/badge';
import { useConfirm } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';

const ROLE_HINT: Record<Role, string> = {
  owner: 'Everything, including deleting the workspace',
  admin: 'Manages the team, apps and settings',
  member: 'Works in the inbox and with the AI team',
  viewer: 'Can look, but not change anything',
};

export function TeamTab() {
  const { api, can, role, refresh, wid } = useWs();
  const { user, refresh: refreshSession } = useSession();
  const nav = useNavigate();
  const confirm = useConfirm();
  const admin = can('admin');
  const q = useWQuery<{ members: Member[]; invites: Invite[] }>('/members');
  const [email, setEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member');
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);

  const invite = useAction((b: { email: string; role: string }) => api.post<{ invite: Invite; link: string }>('/invites', b), {
    invalidate: ['/members'],
    onSuccess: (r, v) => {
      setLink({ email: v.email, url: r.link });
      setEmail('');
    },
  });
  const revoke = useAction((id: string) => api.del(`/invites/${id}`), { invalidate: ['/members'], success: 'Invitation cancelled.' });
  const changeRole = useAction((v: { uid: string; role: Role }) => api.patch(`/members/${v.uid}`, { role: v.role }), { invalidate: ['/members'], success: 'Role updated.', onSuccess: () => refresh() });
  const remove = useAction((uid: string) => api.del(`/members/${uid}`), {
    invalidate: ['/members'],
    onSuccess: async (_r, uid) => {
      if (uid === user?.id) {
        await refreshSession();
        nav('/', { replace: true });
      }
    },
  });

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const { members, invites } = q.data!;
  const roles: Role[] = role === 'owner' ? ['owner', 'admin', 'member', 'viewer'] : ['admin', 'member', 'viewer'];

  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      <Card id="people" title="People" hint="Everyone who can sign in to this workspace. AI employees are managed on the Team page.">
        <ul className="-mx-4 divide-y divide-line sm:-mx-5">
          {members.map((m) => {
            const me = m.userId === user?.id;
            const locked = !admin || (m.role === 'owner' && role !== 'owner');
            return (
              <li key={m.userId} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5">
                <PersonBadge name={m.name || m.email} size={36} />
                <div className="min-w-0 flex-1 basis-44">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium">{m.name || m.email}</span>
                    {me && <Pill>You</Pill>}
                  </div>
                  <div className="truncate text-[13px] text-muted">{m.email}</div>
                </div>
                {locked ? (
                  <Pill tone={m.role === 'owner' ? 'brand' : 'neutral'}>{m.role[0]!.toUpperCase() + m.role.slice(1)}</Pill>
                ) : (
                  <Select aria-label={`Role for ${m.name || m.email}`} value={m.role} className="w-32" onChange={(e) => changeRole.mutate({ uid: m.userId, role: e.target.value as Role })} disabled={changeRole.isPending}>
                    {roles.map((r) => (
                      <option key={r} value={r}>
                        {r[0]!.toUpperCase() + r.slice(1)}
                      </option>
                    ))}
                  </Select>
                )}
                {(admin && !locked && !me) || (me && m.role !== 'owner') ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:text-danger"
                    icon={me ? <LogOut size={14} /> : <UserMinus size={14} />}
                    onClick={async () => {
                      const ok = await confirm(
                        me
                          ? { title: 'Leave this workspace?', body: 'You lose access immediately. An admin can invite you back.', confirm: 'Leave', danger: true }
                          : { title: `Remove ${m.name || m.email}?`, body: 'They lose access immediately. Their past work stays in the history.', confirm: 'Remove', danger: true },
                      );
                      if (ok) remove.mutate(m.userId);
                    }}
                  >
                    {me ? 'Leave' : 'Remove'}
                  </Button>
                ) : (
                  <span className="w-[72px]" aria-hidden />
                )}
              </li>
            );
          })}
        </ul>
        <p className="text-[13px] text-muted">{ROLE_HINT[role]}.</p>
      </Card>

      {admin && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (email.trim()) invite.mutate({ email: email.trim(), role: inviteRole });
          }}
        >
          <Card
            id="invite"
            title="Invite someone"
            hint="You get a private link to send them yourself. It works once and expires in 7 days."
            footer={
              <Button type="submit" variant="primary" icon={<Mail size={15} />} loading={invite.isPending} disabled={!email.trim()}>
                Create invite link
              </Button>
            }
          >
            <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
              <Field label="Email address">
                <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="priya@example.com" autoComplete="off" />
              </Field>
              <Field label="Can">
                <Select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as typeof inviteRole)}>
                  <option value="admin">Manage everything</option>
                  <option value="member">Work in the inbox</option>
                  <option value="viewer">Only look</option>
                </Select>
              </Field>
            </div>
            {link && (
              <Notice tone="ok" title={`Invite ready for ${link.email}`} action={<CopyButton text={link.url} label="Copy link" />}>
                <span className="break-all font-mono text-xs" data-testid="invite-link">
                  {link.url}
                </span>
                <span className="mt-1 block">Send it to them. Shown once: copy it now.</span>
              </Notice>
            )}
          </Card>
        </form>
      )}

      {invites.length > 0 && (
        <Card title="Waiting to join">
          <ul className="-mx-4 divide-y divide-line sm:-mx-5">
            {invites.map((i) => (
              <li key={i.id} className="flex items-center gap-3 px-4 py-2.5 sm:px-5">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{i.email}</div>
                  <div className="text-[13px] text-muted">
                    {i.role} · expires {dateTime(i.expiresAt)}
                  </div>
                </div>
                {admin && (
                  <IconButton label={`Cancel invitation for ${i.email}`} onClick={() => revoke.mutate(i.id)}>
                    <X size={16} />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <span className="sr-only">{wid}</span>
    </div>
  );
}
