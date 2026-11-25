import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { Bot, CheckCircle2, Code2, Compass, FlaskConical, MessageSquareText, SearchCode, Wrench } from 'lucide-react';
import { activeRole, type EngStage, type EngStatus } from '../../lib/engineer';
import { ROLE_COLOR } from './Blocks';

interface Props {
  stage: EngStage;
  status: EngStatus;
  activity?: string | null;
  activityBy?: string | null;
  stepName?: string | null;
  filesCount?: number;
  plannedCount?: number;
}

function Typewriter({ text }: { text: string }) {
  const [shown, setShown] = useState('');
  useEffect(() => {
    setShown('');
    let i = 0;
    const step = Math.max(1, Math.ceil(text.length / 45));
    const timer = setInterval(() => {
      i = Math.min(text.length, i + step);
      setShown(text.slice(0, i));
      if (i >= text.length) clearInterval(timer);
    }, 22);
    return () => clearInterval(timer);
  }, [text]);
  return (
    <span className="inline-flex max-w-full items-center font-mono text-xs break-all">
      <span className="truncate">{shown}</span>
      <span className="eng-cursor ml-0.5 inline-block h-3.5 w-[2px] shrink-0 bg-current" aria-hidden />
    </span>
  );
}

function StageVisual({ stage, role, color }: { stage: EngStage; role: string; color: string }) {
  if (stage === 'manager' || role === 'Manager') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white" style={{ background: color }} aria-hidden>
        <span className="eng-ring absolute inset-0 rounded-xl border-2" style={{ borderColor: color }} />
        <MessageSquareText size={18} />
      </div>
    );
  }
  if (stage === 'clarify') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white" style={{ background: color }} aria-hidden>
        <span className="eng-ring absolute inset-0 rounded-xl border-2" style={{ borderColor: color }} />
        <SearchCode size={18} />
      </div>
    );
  }
  if (stage === 'plan') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white overflow-hidden" style={{ background: color }} aria-hidden>
        <svg viewBox="0 0 36 36" className="absolute inset-0 size-full opacity-40">
          <rect x="4" y="4" width="28" height="28" rx="4" fill="none" stroke="white" strokeWidth="1.5" className="eng-blueprint" />
          <line x1="4" y1="14" x2="32" y2="14" stroke="white" strokeWidth="1.2" className="eng-blueprint" />
        </svg>
        <Compass size={18} className="relative z-10" />
      </div>
    );
  }
  if (role === 'Tester') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white" style={{ background: color }} aria-hidden>
        <span className="eng-ring absolute inset-0 rounded-xl border-2" style={{ borderColor: color }} />
        <FlaskConical size={18} />
      </div>
    );
  }
  if (stage === 'fix') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white" style={{ background: color }} aria-hidden>
        <Wrench size={18} className="animate-spin [animation-duration:2.6s]" />
      </div>
    );
  }
  if (stage === 'review') {
    return (
      <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white overflow-hidden" style={{ background: color }} aria-hidden>
        <span className="eng-scan absolute inset-x-1 top-1 h-0.5 rounded-full bg-white/90 shadow-[0_0_8px_#fff]" />
        <SearchCode size={18} />
      </div>
    );
  }
  return (
    <div className="relative grid size-10 shrink-0 place-items-center rounded-xl text-white" style={{ background: color }} aria-hidden>
      <Code2 size={18} />
    </div>
  );
}

function ActivityBars({ color }: { color: string }) {
  return (
    <div className="flex h-4 items-end gap-0.5" aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <span
          key={i}
          className="eng-bar w-1 rounded-full"
          style={{
            height: `${8 + (i % 2) * 5}px`,
            background: color,
            animationDelay: `${i * 0.16}s`,
          }}
        />
      ))}
    </div>
  );
}

interface StageMeta {
  title: string;
  subtitle: string;
  color: string;
  role: string;
}

function resolveStageMeta(stage: EngStage, status: EngStatus, activityBy?: string | null): StageMeta {
  const role = activeRole(stage, status, activityBy) ?? (activityBy || 'Manager');
  if (status === 'awaiting_answer') {
    return { role: 'Analyst', color: ROLE_COLOR.Analyst!, title: 'Waiting for your answers', subtitle: 'Pick options or type details below so the Architect can plan' };
  }
  if (stage === 'manager') {
    return { role: 'Manager', color: ROLE_COLOR.Manager!, title: 'Manager is thinking…', subtitle: 'Checking whether to answer directly or hand off to the engineering team' };
  }
  if (stage === 'clarify') {
    return { role: 'Analyst', color: ROLE_COLOR.Analyst!, title: 'Analyst is analyzing requirements…', subtitle: 'Breaking down requirements, assumptions, and open questions' };
  }
  if (stage === 'plan') {
    return { role: 'Architect', color: ROLE_COLOR.Architect!, title: 'Architect is designing architecture…', subtitle: 'Designing folder structure, modules, and build steps' };
  }
  if (stage === 'code' && role === 'Tester') {
    return { role: 'Tester', color: ROLE_COLOR.Tester!, title: 'Tester is writing automated tests…', subtitle: 'Generating test coverage to verify core logic' };
  }
  if (stage === 'code') {
    return { role: 'Developer', color: ROLE_COLOR.Developer!, title: 'Developer is writing code…', subtitle: 'Implementing files cleanly step by step' };
  }
  if (stage === 'review') {
    return { role: 'Reviewer', color: ROLE_COLOR.Reviewer!, title: 'Reviewer is auditing every file…', subtitle: 'Checking imports, security, edge cases, and completeness' };
  }
  if (stage === 'fix') {
    return { role: 'Developer', color: ROLE_COLOR.Developer!, title: 'Developer is fixing review findings…', subtitle: 'Patching flagged issues cleanly before final sign-off' };
  }
  return { role: 'Developer', color: ROLE_COLOR.Developer!, title: 'Team is working…', subtitle: 'Running next engineering step' };
}

/** Animated status card matched to what the AI Engineer is actually doing behind the scenes. */
export function StageAnimation({ stage, status, activity, activityBy, stepName, filesCount = 0, plannedCount = 0 }: Props) {
  const isDoneBuild = status === 'done' && stage === 'done' && filesCount > 0;
  const isRunning = status === 'running';
  const isWaiting = status === 'awaiting_answer';

  if (!isRunning && !isWaiting && !isDoneBuild) return null;

  if (isDoneBuild) {
    return (
      <div
        data-testid="eng-stage-animation"
        data-stage="done"
        data-role="Architect"
        className="pop-in flex items-center gap-3 rounded-xl border border-ok/35 bg-ok-tint/50 px-4 py-3"
        role="status"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-ok text-white">
          <CheckCircle2 size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">
            Build complete — {filesCount} file{filesCount === 1 ? '' : 's'} ready
          </p>
          <p className="text-xs text-muted">Inspect code, test the live website preview, or download the ZIP bundle below.</p>
        </div>
      </div>
    );
  }

  const meta = resolveStageMeta(stage, status, activityBy);
  const progressPct =
    plannedCount > 0 && (stage === 'code' || stage === 'review' || stage === 'fix')
      ? Math.min(100, Math.max(8, Math.round((filesCount / plannedCount) * 100)))
      : null;

  return (
    <div
      data-testid={isRunning ? 'eng-live' : 'eng-stage-waiting'}
      data-stage={stage}
      data-role={meta.role}
      className={clsx('pop-in rounded-xl border bg-panel px-4 py-3 shadow-sm overflow-hidden')}
      style={{
        borderColor: `color-mix(in srgb, ${meta.color} 40%, var(--line))`,
        background: `color-mix(in srgb, ${meta.color} 7%, var(--panel))`,
      }}
      role="status"
      aria-live="polite"
    >
      <div data-testid="eng-stage-animation" className="flex items-center gap-3 min-w-0">
        <StageVisual stage={stage} role={meta.role} color={meta.color} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold" style={{ color: meta.color }}>
              {meta.title}
            </span>
            <span className="rounded-full bg-panel2 px-2 py-0.5 text-[11px] font-medium text-muted">
              {stepName && stepName !== meta.role ? `${stepName} (${meta.role})` : meta.role}
            </span>
          </div>
          {isRunning && activity ? (
            <div className="mt-1 min-w-0 text-ink/90" style={{ color: meta.color }}>
              <Typewriter text={activity} />
            </div>
          ) : (
            <p className="mt-0.5 text-xs text-muted">{meta.subtitle}</p>
          )}
          {stage === 'code' && (
            <div className="mt-2 flex items-center gap-2">
              <div className="flex flex-1 items-center gap-1.5 overflow-hidden">
                <span className="eng-code-line h-1.5 w-16 rounded-full opacity-80" style={{ background: meta.color }} />
                <span className="eng-code-line h-1.5 w-10 rounded-full opacity-50 [animation-delay:0.25s]" style={{ background: meta.color }} />
                {progressPct !== null && (
                  <div className="ml-1 h-1.5 flex-1 overflow-hidden rounded-full bg-panel2">
                    <div className="h-full transition-all duration-300" style={{ width: `${progressPct}%`, background: meta.color }} />
                  </div>
                )}
              </div>
              {plannedCount > 0 && (
                <span className="shrink-0 text-[11px] font-medium tabular-nums text-muted">
                  {filesCount}/{plannedCount} files
                </span>
              )}
            </div>
          )}
        </div>
        {isRunning ? <ActivityBars color={meta.color} /> : <Bot size={18} className="shrink-0 text-signal" aria-hidden />}
      </div>
    </div>
  );
}
