import { useState } from 'react';
import clsx from 'clsx';
import { useWs } from '../../lib/session';
import { errorText } from '../../lib/api';
import { useToast } from '../../ui/toast';
import { StaffBadge } from '../../ui/badge';
import type { Agent, AppDef, Connection } from '../../lib/types';

export interface AppsResponse {
  catalog: AppDef[];
  connections: Connection[];
}
export interface AccessRow {
  agentId: string;
  allowedActions: string[] | null;
  approvalMode: 'inherit' | 'always' | 'never' | string;
}

export const RISK_LABEL: Record<string, string> = {
  read: 'Looks things up',
  external: 'Sends something to people',
  write: 'Changes data',
  destructive: 'Deletes data',
};
export const RISK_ORDER = ['read', 'write', 'external', 'destructive'];
export const APPROVAL_LABEL: Record<string, string> = {
  inherit: "Follow the employee's setting",
  always: 'Always ask me',
  never: 'Never ask',
};

export const connectionName = (c: Connection) => c.accountName || c.label;
export const oauthLabel = (def: AppDef) => `Connect with ${def.connect.oauth?.familyLabel ?? def.name}`;

/** Starts the one-click authorise flow: asks the server for the provider's sign-in URL and sends the browser there. */
export function useOAuthStart() {
  const { wid, api } = useWs();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const start = async (provider: string) => {
    setBusy(provider);
    try {
      const out = await api.post<{ url: string }>(`/apps/${provider}/oauth`, { returnTo: `/w/${wid}/apps` });
      window.location.assign(out.url);
    } catch (e) {
      toast.show(errorText(e), 'error');
      setBusy(null);
    }
  };
  return { busy, start };
}

/** A small overlapping row of staff badges: who can use something. */
export function BadgeStack({ agents, max = 4 }: { agents: Agent[]; max?: number }) {
  const shown = agents.slice(0, max);
  const rest = agents.length - shown.length;
  return (
    <span className="flex items-center" title={agents.map((a) => a.name).join(', ')}>
      {shown.map((a, i) => (
        <span key={a.id} className={clsx(i > 0 && '-ml-1.5')}>
          <StaffBadge name={a.name} color={a.avatarColor} size={24} ring />
        </span>
      ))}
      {rest > 0 && <span className="-ml-1.5 grid size-6 place-items-center rounded-full bg-line text-[11px] font-semibold text-muted ring-2 ring-panel">+{rest}</span>}
    </span>
  );
}
