import { useState } from 'react';
import { Link } from 'react-router-dom';
import { MessagesSquare } from 'lucide-react';
import { ApiError, errorText } from '../../lib/api';
import { useWs } from '../../lib/session';
import { useInvalidate, useWQuery } from '../../lib/query';
import type { Agent, AutomationSummary, Connection } from '../../lib/types';
import { Button, Check2, Field, Notice, Select } from '../../ui/kit';
import { connectionName } from './shared';

/** One click: an AI employee answers every new message on this channel. Builds the "AI replies" automation and switches it on. */
export function AutoReplyCard({ connection, agents }: { connection: Connection; agents: Agent[] }) {
  const { api, to } = useWs();
  const invalidate = useInvalidate();
  const list = useWQuery<{ automations: AutomationSummary[] }>('/automations');
  const name = connectionName(connection);
  const existing = (list.data?.automations ?? []).find((a) => a.templateKey === 'channel_auto_reply' && a.status === 'active' && a.triggerSummary.includes(name));

  const choices = agents.filter((a) => a.status === 'active');
  const [agentId, setAgentId] = useState(() => (choices.find((a) => !a.isManager) ?? choices[0])?.id ?? '');
  const [approval, setApproval] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string[] | null>(null);
  const [done, setDone] = useState(false);

  if (existing || done)
    return (
      <Notice tone="ok" title="Automatic replies are on" action={<Link to={to('automations')} className="text-sm font-medium underline">See in Automations</Link>}>
        New messages on {name} are answered by an AI employee. Anything tricky is handed to your team.
      </Notice>
    );
  if (!choices.length)
    return (
      <Notice tone="info" title="Hire an AI employee first" action={<Link to={to('team?hire=1')} className="text-sm font-medium underline">Hire someone</Link>}>
        Then you can let them answer customer messages here automatically.
      </Notice>
    );

  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.post<{ automation: { id: string } }>('/automations', { template: { key: 'channel_auto_reply', params: { connectionId: connection.id, agentId, requireApproval: approval } } });
      await api.post(`/automations/${created.automation.id}/status`, { status: 'active' });
      await invalidate('/automations', '');
      setDone(true);
    } catch (e) {
      const issues = e instanceof ApiError ? (e.details?.issues as { message: string }[] | undefined) : undefined;
      setError(issues?.length ? issues.map((i) => i.message) : [errorText(e)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-line bg-panel2 p-4">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-full bg-brand-tint text-brand">
          <MessagesSquare size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold">Let an AI employee answer messages automatically</h3>
          <p className="mt-0.5 text-sm text-muted">They read each new message, check your knowledge base and reply. Anything they are unsure about is handed to you.</p>
          <div className="mt-3 space-y-3">
            <Field label="Who should answer?">
              <Select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}, {a.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Check2 checked={approval} onChange={setApproval} label="Ask me to approve each reply before it is sent" />
            {error && (
              <Notice tone="danger" title="This could not be turned on">
                <ul className="list-disc pl-4">
                  {error.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              </Notice>
            )}
            <Button variant="primary" loading={busy} onClick={turnOn} disabled={!agentId}>
              Turn on automatic replies
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
