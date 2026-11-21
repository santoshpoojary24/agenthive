import { memo, useEffect } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import clsx from 'clsx';
import { CheckCircle2, CircleDashed, Clock3, TriangleAlert, XCircle } from 'lucide-react';
import { useFlowContext } from './context';
import { handlesFor, iconFor, summarize, type StepInfo } from './shared';

const RUN_RING: Record<string, string> = { succeeded: 'ring-2 ring-ok', failed: 'ring-2 ring-danger', waiting: 'ring-2 ring-signal', running: 'ring-2 ring-info' };

function FlowNodeImpl({ id, data, selected }: NodeProps) {
  const step = (data as { step: StepInfo }).step;
  const { env, issuesByNode, runStatus } = useFlowContext();
  const update = useUpdateNodeInternals();
  const def = env.defs.get(step.type);
  const Icon = iconFor(def?.icon);
  const color = def?.color ?? '#64748b';
  const isTrigger = step.type.startsWith('trigger.');
  const handles = handlesFor(step.type, step.config, def);
  const key = handles.map((h) => h.id).join('|');
  useEffect(() => {
    void update(id);
  }, [id, key, update]);
  const issues = issuesByNode.get(id) ?? [];
  const summary = summarize(step, env);
  const run = runStatus?.[id];
  const multi = handles.length > 1;
  return (
    <div className={clsx('relative w-[256px] rounded-[10px] border bg-panel shadow-sm transition-shadow', selected ? 'border-brand ring-2 ring-brand/40' : issues.length ? 'border-signal' : 'border-line2', run && RUN_RING[run])} data-testid={`node-${id}`}>
      {!isTrigger && <Handle type="target" position={Position.Top} id="in" />}
      <div className="flex items-start gap-2.5 p-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg" style={{ background: `${color}24`, color }}>
          <Icon size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold leading-tight">{step.name || def?.title || step.type}</div>
          <div className="truncate text-xs text-faint">{def?.title ?? step.type}</div>
          <div className={clsx('mt-1.5 line-clamp-2 text-[13px] leading-snug', summary ? 'text-muted' : 'italic text-faint')}>{summary || 'Not set up yet'}</div>
        </div>
        {run ? (
          <span className="mt-0.5" title={`Step ${run}`}>
            {run === 'succeeded' ? <CheckCircle2 size={16} className="text-ok" /> : run === 'failed' ? <XCircle size={16} className="text-danger" /> : run === 'waiting' ? <Clock3 size={16} className="text-signal" /> : <CircleDashed size={16} className="text-info" />}
          </span>
        ) : issues.length ? (
          <span className="mt-0.5 text-signal" title={issues.map((i) => i.message).join('\n')} aria-label={`${issues.length} problem${issues.length === 1 ? '' : 's'} with this step`}>
            <TriangleAlert size={16} />
          </span>
        ) : null}
      </div>
      {handles.length > 0 && (
        <div className={clsx('flex border-t border-line', multi ? 'pb-4' : 'pb-1.5')} aria-hidden>
          {multi ? (
            handles.map((h, i) => (
              <div key={h.id} className="min-w-0 flex-1 px-1 pt-1.5 text-center text-[11.5px] font-medium text-muted">
                <span className="block truncate">{h.label}</span>
                <Handle type="source" position={Position.Bottom} id={h.id} style={{ left: `${((i + 0.5) / handles.length) * 100}%` }} />
              </div>
            ))
          ) : (
            <Handle type="source" position={Position.Bottom} id={handles[0]!.id} />
          )}
        </div>
      )}
    </div>
  );
}
export const FlowNode = memo(FlowNodeImpl);
