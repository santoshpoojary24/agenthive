import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { CheckCircle2, ChevronDown, CircleHelp, FileCode2, Lightbulb, ListChecks, TriangleAlert } from 'lucide-react';
import { buildBlocks, sizeLabel, type Block, type EngEvent } from '../../lib/engineer';
import { StaffBadge } from '../../ui/badge';
import { Notice, Pill } from '../../ui/kit';

/** Every role has its own colour so it is easy to see who is speaking. */
export const ROLE_COLOR: Record<string, string> = {
  Manager: '#1A7F64',
  Analyst: '#2F6FED',
  Architect: '#7A4FD0',
  Developer: '#0E8A6B',
  Tester: '#C26A00',
  Reviewer: '#B83A5B',
  System: '#6B7280',
};

const Text = ({ children, className }: { children: ReactNode; className?: string }) => <p className={clsx('whitespace-pre-wrap break-words', className)}>{children}</p>;
const List = ({ items, ordered }: { items: unknown; ordered?: boolean }) => {
  const rows = Array.isArray(items) ? items.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  if (!rows.length) return null;
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag className={clsx('mt-1.5 space-y-1 pl-5 text-sm', ordered ? 'list-decimal' : 'list-disc')}>
      {rows.map((r, i) => (
        <li key={i} className="break-words">
          {r}
        </li>
      ))}
    </Tag>
  );
};

/** The role's short note on what it decided and why. Said plainly: it is an explanation, not the model's hidden reasoning. */
function Thinking({ e }: { e: EngEvent }) {
  if (!e.text.trim()) return null;
  return (
    <div className="flex gap-2 text-[13.5px] text-muted">
      <Lightbulb size={15} className="mt-0.5 shrink-0 text-faint" aria-hidden />
      <Text>{e.text}</Text>
    </div>
  );
}

function Plan({ e }: { e: EngEvent }) {
  const p = e.data?.plan ?? {};
  const files: { path: string; purpose?: string; kind?: string }[] = Array.isArray(p.files) ? p.files : [];
  return (
    <div className="rounded-xl border border-line bg-panel p-4" data-testid="eng-plan">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <ListChecks size={16} className="text-brand" aria-hidden /> The plan
      </div>
      {e.text && <Text className="mt-1.5 text-sm">{e.text}</Text>}
      {p.stack && (
        <p className="mt-1 text-sm text-muted">
          <span className="font-medium text-ink">Built with:</span> {String(p.stack)}
        </p>
      )}
      <List items={p.steps} ordered />
      {files.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-faint">Files it will write</p>
          <ul className="mt-1 space-y-1 text-sm">
            {files.map((f) => (
              <li key={String(f.path)} className="flex flex-wrap items-baseline gap-x-2">
                <code className="rounded bg-panel2 px-1.5 py-px text-[12.5px]">{String(f.path)}</code>
                <span className="text-muted">{f.purpose ? String(f.purpose) : ''}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {Array.isArray(p.risks) && p.risks.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-faint">Things to watch</p>
          <List items={p.risks} />
        </div>
      )}
      {Array.isArray(e.data?.droppedFiles) && e.data.droppedFiles.length > 0 && <p className="mt-2 text-xs text-faint">{e.data.droppedFiles.length} file(s) were left out of the plan to keep this build small.</p>}
    </div>
  );
}

function FileRow({ e, onOpen }: { e: EngEvent; onOpen?: (path: string) => void }) {
  const path = typeof e.data?.path === 'string' ? e.data.path : '';
  const action = e.data?.action === 'fix' ? 'Fixed' : e.data?.action === 'update' ? 'Updated' : 'Wrote';
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-line bg-panel px-3 py-2 text-sm" data-testid="eng-file-event">
      <FileCode2 size={16} className="mt-0.5 shrink-0 text-brand" aria-hidden />
      <div className="min-w-0 flex-1">
        <p>
          {action}{' '}
          {onOpen && path ? (
            <button type="button" onClick={() => onOpen(path)} className="font-mono text-[12.5px] font-medium text-brand underline-offset-2 hover:underline">
              {path}
            </button>
          ) : (
            <code className="text-[12.5px]">{path || e.text}</code>
          )}
        </p>
        <p className="text-xs text-muted">
          {e.data?.purpose ? `${String(e.data.purpose)} · ` : ''}
          {typeof e.data?.lines === 'number' ? `${e.data.lines} lines` : ''}
          {typeof e.data?.bytes === 'number' ? ` · ${sizeLabel(e.data.bytes)}` : ''}
        </p>
        {e.data?.notes && <Text className="mt-1 text-xs text-muted">{String(e.data.notes)}</Text>}
      </div>
    </div>
  );
}

const SEV: Record<string, 'danger' | 'signal' | 'neutral'> = { blocker: 'danger', major: 'signal', minor: 'neutral' };

function Review({ e }: { e: EngEvent }) {
  const pass = e.data?.verdict === 'pass';
  const issues: { path?: string; severity?: string; problem?: string; suggestion?: string }[] = Array.isArray(e.data?.issues) ? e.data.issues : [];
  return (
    <div className={clsx('rounded-xl border p-4', pass ? 'border-ok/40 bg-ok-tint/50' : 'border-signal/40 bg-signal-tint/50')} data-testid="eng-review">
      <div className="flex items-center gap-2 text-sm font-semibold">
        {pass ? <CheckCircle2 size={16} className="text-ok" aria-hidden /> : <TriangleAlert size={16} className="text-signal" aria-hidden />}
        {pass ? 'Review passed' : 'Review found things to fix'}
      </div>
      {e.text && <Text className="mt-1 text-sm">{e.text}</Text>}
      {issues.length > 0 && (
        <ul className="mt-2 space-y-2 text-sm">
          {issues.map((i, n) => (
            <li key={n} className="rounded-lg bg-panel/70 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={SEV[String(i.severity)] ?? 'neutral'}>{String(i.severity ?? 'issue')}</Pill>
                {i.path && <code className="text-[12.5px]">{String(i.path)}</code>}
              </div>
              <Text className="mt-1">{String(i.problem ?? '')}</Text>
              {i.suggestion && <Text className="mt-0.5 text-muted">Suggestion: {String(i.suggestion)}</Text>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Done({ e }: { e: EngEvent }) {
  // The server's closing message already says what was built, how to run it, what it assumed and what the reviewer still sees.
  return (
    <div className="rounded-xl border border-line bg-panel p-4" data-testid="eng-done">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <CheckCircle2 size={16} className="text-ok" aria-hidden /> Finished
      </div>
      {e.text && <Text className="mt-1.5 text-sm">{e.text}</Text>}
    </div>
  );
}

function Understanding({ e }: { e: EngEvent }) {
  return (
    <div className="rounded-xl border border-line bg-panel p-4">
      <p className="text-sm font-semibold">What I understood</p>
      <Text className="mt-1 text-sm">{String(e.data?.understanding ?? e.text)}</Text>
      {Array.isArray(e.data?.assumptions) && e.data.assumptions.length > 0 && (
        <>
          <p className="mt-2 text-xs font-semibold uppercase tracking-wide text-faint">Assuming</p>
          <List items={e.data.assumptions} />
        </>
      )}
    </div>
  );
}

function AskedQuestions({ e }: { e: EngEvent }) {
  const qs: { question?: string }[] = Array.isArray(e.data?.questions) ? e.data.questions : [];
  return (
    <div className="rounded-xl border border-line bg-panel p-4 text-sm">
      <div className="flex items-center gap-2 font-semibold">
        <CircleHelp size={16} className="text-brand" aria-hidden /> I need a few answers
      </div>
      {e.text && <Text className="mt-1 text-muted">{e.text}</Text>}
      <List items={qs.map((q) => q.question)} ordered />
    </div>
  );
}

function Item({ e, onOpenFile }: { e: EngEvent; onOpenFile?: (path: string) => void }) {
  switch (e.kind) {
    case 'thinking':
      return <Thinking e={e} />;
    case 'message':
      if (e.data?.conversational || (e.agent === 'Manager' && !e.data?.understanding)) {
        return e.text ? <Text className="text-[15px] leading-relaxed">{e.text}</Text> : null;
      }
      return <Understanding e={e} />;
    case 'question':
      return <AskedQuestions e={e} />;
    case 'plan':
      return <Plan e={e} />;
    case 'file':
      return <FileRow e={e} onOpen={onOpenFile} />;
    case 'review':
      return <Review e={e} />;
    case 'done':
      return <Done e={e} />;
    default:
      return e.text ? <Text className="text-sm">{e.text}</Text> : null;
  }
}

function YouBubble({ b }: { b: Block }) {
  return (
    <div className="flex justify-end" data-testid="eng-you">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-brand-tint/70 px-4 py-2.5 text-[15px]">
        {b.events.map((e) => (
          <Text key={e.id}>{e.text}</Text>
        ))}
      </div>
    </div>
  );
}

/** The conversation so far, one block per speaker. Every piece of text is shown as plain text, never as HTML. */
export function Transcript({ events, onOpenFile }: { events: EngEvent[]; onOpenFile?: (path: string) => void }) {
  const blocks = buildBlocks(events);
  return (
    <div className="space-y-5" data-testid="eng-transcript">
      {blocks.map((b) =>
        b.who === 'you' ? (
          <YouBubble key={b.key} b={b} />
        ) : b.who === 'system' ? (
          <Notice key={b.key} tone="danger" title="The build stopped" className="!items-start">
            {b.events.map((e) => (
              <Text key={e.id}>{e.text}</Text>
            ))}
          </Notice>
        ) : (
          (() => {
            const stepName = b.events.find((ev) => typeof ev.data?.stepName === 'string' && ev.data.stepName.trim() && ev.data.stepName !== b.agent)?.data?.stepName as string | undefined;
            return (
              <div key={b.key} className="flex gap-3" data-testid="eng-role" data-role={b.agent}>
                <StaffBadge name={stepName || b.agent} color={ROLE_COLOR[b.agent] ?? ROLE_COLOR.System} size={32} />
                <div className="min-w-0 flex-1 space-y-2.5">
                  <p className="text-sm font-semibold leading-8">
                    {stepName ? (
                      <>
                        {stepName} <span className="text-xs font-normal text-muted">· {b.agent}</span>
                      </>
                    ) : (
                      b.agent
                    )}
                  </p>
                  {b.events.map((e) => (
                    <Item key={e.id} e={e} onOpenFile={onOpenFile} />
                  ))}
                </div>
              </div>
            );
          })()
        ),
      )}
    </div>
  );
}

/** A section that opens and closes, for long text. */
export function Fold({ title, children, defaultOpen }: { title: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <div className="rounded-xl border border-line bg-panel">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-semibold">
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown size={16} className={clsx('shrink-0 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && <div className="border-t border-line px-4 py-3">{children}</div>}
    </div>
  );
}
