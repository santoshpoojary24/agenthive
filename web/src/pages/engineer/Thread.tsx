import { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Square } from 'lucide-react';
import { useWs } from '../../lib/session';
import { errorText } from '../../lib/api';
import { useInvalidate, useWQuery } from '../../lib/query';
import { filesTouched, isLive, liveActivity, statusLabel, type EngFile, type EngSession } from '../../lib/engineer';
import { Button, ErrorState, Loading, Notice, Pill } from '../../ui/kit';
import { useToast } from '../../ui/toast';
import { Composer } from '../assistant/Chat';
import { Transcript } from './Blocks';
import { FilesPanel, QuestionsForm, RoleStrip } from './Panels';
import { StageAnimation } from './Animations';
import { useThread } from './useThread';

const TONE = { running: 'brand', awaiting_answer: 'signal', done: 'ok', failed: 'danger', cancelled: 'neutral' } as const;

/** One chat with the AI Engineer: what each role said and decided, questions to answer, the files, and a box for what to do next. */
export function Thread({ sid }: { sid: string }) {
  const { wid, api, can } = useWs();
  const toast = useToast();
  const t = useThread(sid);
  const invalidate = useInvalidate();
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const s = t.session;
  const wantCode = t.files.length > 0 && (openFile !== null || s?.status === 'done');
  const versions = t.files.map((f) => `${f.path}@${f.version}`).join(',');
  const filesQ = useWQuery<{ files: EngFile[] }>(`/engineer/sessions/${sid}/files`, { enabled: wantCode, staleTime: 0 });
  useEffect(() => {
    if (wantCode) void filesQ.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versions, wantCode]);

  // The chat list on the left should show the new state straight away, not at its next refresh.
  const status = s?.status;
  useEffect(() => {
    if (status) void invalidate('/engineer/sessions');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // Keep the newest thing in view while the team works, unless the person has scrolled up to read.
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastId = t.events[t.events.length - 1]?.id ?? 0;
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lastId, s?.status]);

  const howToRun = useMemo(() => {
    for (let i = t.events.length - 1; i >= 0; i--) {
      const d = t.events[i]!.data;
      const h = d?.howToRun ?? d?.plan?.howToRun;
      if (typeof h === 'string' && h.trim()) return h;
    }
    return undefined;
  }, [t.events]);

  const plannedCount = useMemo(() => {
    for (let i = t.events.length - 1; i >= 0; i--) {
      const files = t.events[i]!.data?.plan?.files;
      if (Array.isArray(files)) return files.length;
    }
    return 0;
  }, [t.events]);

  if (t.error) return <div className="p-6"><ErrorState error={t.error} /></div>;
  if (!s) return <Loading />;
  const steer = s.mine || can('admin');
  const live = isLive(s.status);
  const activity = liveActivity(t.events, s.status);
  const activityBy = t.events[t.events.length - 1]?.agent;

  const run = async (fn: () => Promise<{ session: EngSession }>) => {
    setBusy(true);
    try {
      const r = await fn();
      stick.current = true;
      t.adopt(r.session);
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-3 border-b border-line px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate font-display text-[17px] font-semibold" title={s.title}>
            {s.title}
          </h2>
          <span data-testid="eng-status" data-status={s.status}>
            <Pill tone={TONE[s.status]} dot>
              {statusLabel(s)}
            </Pill>
          </span>
          {s.profileName && <Pill tone="brand">{s.profileName}</Pill>}
          {s.source === 'vscode' && <Pill tone="neutral">From VS Code</Pill>}
        </div>
        <RoleStrip stage={s.stage} status={s.status} activityBy={activityBy} steps={s.workflowSteps} activeStepIndex={s.activeStepIndex} />
      </div>

      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
        data-testid="eng-scroll"
      >
        <div className="mx-auto max-w-3xl space-y-5">
          <Transcript events={t.events} onOpenFile={(p) => setOpenFile(p)} />
          <StageAnimation
            stage={s.stage}
            status={s.status}
            activity={activity}
            activityBy={activityBy}
            stepName={s.activeStepName}
            filesCount={t.files.length}
            plannedCount={plannedCount}
          />

          {s.status === 'awaiting_answer' &&
            (steer ? (
              <QuestionsForm
                key={`${s.turn}-${s.questions?.map((q) => q.id).join(',')}`}
                questions={s.questions ?? []}
                busy={busy}
                onSubmit={(answers) => void run(() => api.post(`/engineer/sessions/${sid}/answers`, { answers }))}
              />
            ) : (
              <Notice tone="signal" title="Waiting for answers">
                The person who started this chat has to answer the team’s questions.
              </Notice>
            ))}

          {s.status === 'failed' && (
            <Notice
              tone="danger"
              title="The build stopped"
              action={
                steer ? (
                  <Button size="sm" icon={<RotateCcw size={14} />} loading={busy} onClick={() => void run(() => api.post(`/engineer/sessions/${sid}/retry`))}>
                    Try again from here
                  </Button>
                ) : undefined
              }
            >
              {s.error ?? 'Something went wrong.'} Files written so far are kept.
            </Notice>
          )}
          {s.status === 'cancelled' && <Notice tone="info">You stopped this build. Files written so far are kept. You can ask for the next step below.</Notice>}

          <FilesPanel
            meta={t.files}
            files={filesQ.data?.files}
            loading={filesQ.isFetching}
            open={openFile}
            onOpen={setOpenFile}
            howToRun={s.status === 'done' ? howToRun : undefined}
            zipUrl={`/api/w/${wid}/engineer/sessions/${sid}/zip`}
          />
          {filesTouched(t.events).length > t.files.length && <p className="text-xs text-faint">Some files were replaced by newer versions.</p>}
        </div>
      </div>

      <div className="border-t border-line bg-bg/80 px-4 py-3 sm:px-6">
        <div className="mx-auto max-w-3xl">
          {s.status === 'running' ? (
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-muted">The team is working. This can take a minute or two.</p>
              {steer && (
                <Button size="sm" icon={<Square size={13} />} loading={busy} onClick={() => void run(() => api.post(`/engineer/sessions/${sid}/cancel`))}>
                  Stop
                </Button>
              )}
            </div>
          ) : s.status === 'awaiting_answer' ? (
            <p className="text-sm text-muted">Answer the questions above to continue.</p>
          ) : steer ? (
            <Composer
              key={sid}
              label="Ask the AI Engineer for a change or the next step"
              placeholder={s.status === 'done' ? 'Ask for a change, add a feature, or ask it to fix something…' : 'Tell it what to do next…'}
              minLength={2}
              maxLength={8000}
              busy={busy}
              onSend={(text) => void run(() => api.post(`/engineer/sessions/${sid}/messages`, { text }))}
            />
          ) : (
            <p className="text-sm text-muted">Only the person who started this chat, or an admin, can continue it.</p>
          )}
        </div>
      </div>
    </div>
  );
}
