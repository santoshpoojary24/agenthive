import { Link } from 'react-router-dom';
import { TriangleAlert } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useWQuery } from '../../lib/query';
import type { Automation, Issue } from '../../lib/types';
import { Button } from '../../ui/kit';
import { Modal } from '../../ui/overlay';

/** Lists what is wrong with a workflow, by step name, with a way to go and fix it. */
export function IssuesModal({ open, onClose, automationId, issues, title = 'This automation needs a few fixes', onFix }: { open: boolean; onClose: () => void; automationId?: string; issues: Issue[]; title?: string; onFix?: (nodeId?: string) => void }) {
  const { to } = useWs();
  const detail = useWQuery<{ automation: Automation }>(`/automations/${automationId}`, { enabled: open && !!automationId && !onFix });
  const names = new Map((detail.data?.automation.graph.nodes ?? []).map((n) => [n.id, n.name]));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description="It cannot be turned on until these are fixed."
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {automationId && !onFix && (
            <Link to={to(`automations/${automationId}`)} className="inline-flex min-h-[var(--ctl-h)] items-center rounded-md bg-brand px-3.5 text-sm font-medium text-brand-ink hover:bg-brand-hover">
              Open the editor
            </Link>
          )}
        </>
      }
    >
      <ul className="space-y-2.5">
        {issues.map((i, k) => (
          <li key={k} className="flex gap-2.5 text-sm">
            <TriangleAlert size={16} className="mt-0.5 shrink-0 text-signal" />
            <span>
              {i.nodeId && (names.get(i.nodeId) || onFix) ? (
                onFix ? (
                  <button className="font-semibold text-brand hover:underline" onClick={() => onFix(i.nodeId)}>
                    {names.get(i.nodeId) ?? 'Go to step'}
                  </button>
                ) : (
                  <strong>{names.get(i.nodeId)}</strong>
                )
              ) : null}
              {i.nodeId && names.get(i.nodeId) ? ': ' : ''}
              {i.message}
            </span>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
