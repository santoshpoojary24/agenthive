import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import type { Approval } from '../lib/types';
import { Empty, ErrorState, Loading, Notice, Page, PageHeader, Tabs } from '../ui/kit';
import { usePhoneAlerts } from './settings/PhoneAlertsCard';
import { ApprovalItem } from './shared';
import { ArtShield } from '../ui/art';

export default function Approvals() {
  const { can, to } = useWs();
  const phone = usePhoneAlerts();
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const q = useWQuery<{ approvals: Approval[]; pending: number }>('/approvals', { poll: 6000 });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const all = q.data!.approvals;
  const pending = all.filter((a) => a.status === 'pending');
  const history = all.filter((a) => a.status !== 'pending');
  const list = tab === 'pending' ? pending : history;
  return (
    <Page narrow>
      <PageHeader title="Approvals" subtitle="Your AI employees ask here before doing something important. Nothing is sent or changed until you say so." />
      {!can('member') && <Notice tone="info" className="mb-4">You can see requests but only members and admins can decide them.</Notice>}
      {phone.data && !phone.data.link && phone.data.bots.length > 0 && (
        <Notice tone="info" title="Not at your desk?" className="mb-4">
          Get these requests on your phone and approve with one tap.{' '}
          <Link className="underline" to={to('settings/account#phone')}>
            Set it up
          </Link>
        </Notice>
      )}
      <Tabs<'pending' | 'history'>
        label="Approvals"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: 'Waiting for you', badge: pending.length },
          { value: 'history', label: 'Decided' },
        ]}
      />
      <div className="stagger space-y-3 pt-5">
        {list.length === 0 ? (
          tab === 'pending' ? (
            <Empty art={<ArtShield />} title="Nothing to approve">
              When an employee wants to send a message or change something in one of your apps, and you have asked to be consulted, the request appears here.
            </Empty>
          ) : (
            <Empty art={<ArtShield />} title="No decisions yet">Approved and declined requests are kept here so you can look back.</Empty>
          )
        ) : (
          list.map((a) => <ApprovalItem key={a.id} approval={a} />)
        )}
      </div>
    </Page>
  );
}
