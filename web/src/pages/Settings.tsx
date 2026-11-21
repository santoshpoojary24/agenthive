import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { useSession, useWs } from '../lib/session';
import { Page, PageHeader, Tabs } from '../ui/kit';
import { WorkspaceTab } from './settings/WorkspaceTab';
import { AiTab } from './settings/AiTab';
import { FeaturesTab } from './settings/FeaturesTab';
import { BudgetTab } from './settings/BudgetTab';
import { TeamTab } from './settings/TeamTab';
import { PlatformTab } from './settings/PlatformTab';
import { AccountTab } from './settings/AccountTab';

type TabKey = 'workspace' | 'features' | 'ai' | 'budget' | 'team' | 'platform' | 'account';

export default function Settings() {
  const { tab } = useParams();
  const nav = useNavigate();
  const { user } = useSession();
  const { to, ws } = useWs();
  const tabs: { value: TabKey; label: string }[] = [
    { value: 'workspace', label: 'Workspace' },
    { value: 'features', label: 'Features' },
    { value: 'ai', label: 'AI' },
    { value: 'budget', label: 'Budget' },
    { value: 'team', label: 'People' },
    ...(user?.isPlatformAdmin ? [{ value: 'platform' as const, label: 'Server' }] : []),
    { value: 'account', label: 'Your account' },
  ];
  const current = tabs.find((t) => t.value === tab);
  if (!current) return <Navigate to={to('settings/workspace')} replace />;
  return (
    <Page narrow>
      <PageHeader title="Settings" subtitle={ws.name} />
      <div className="mb-6">
        <Tabs label="Settings sections" value={current.value} onChange={(t) => nav(to(`settings/${t}`))} tabs={tabs} />
      </div>
      <div role="tabpanel" aria-label={current.label}>
        {current.value === 'workspace' && <WorkspaceTab />}
        {current.value === 'features' && <FeaturesTab />}
        {current.value === 'ai' && <AiTab />}
        {current.value === 'budget' && <BudgetTab />}
        {current.value === 'team' && <TeamTab />}
        {current.value === 'platform' && <PlatformTab />}
        {current.value === 'account' && <AccountTab />}
      </div>
    </Page>
  );
}
