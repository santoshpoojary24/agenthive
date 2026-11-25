import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { Download, Eye, EyeOff, FileCode2, Monitor, Send, Smartphone } from 'lucide-react';
import { activeRole, answersToSend, buildWebsitePreviewHtml, downloadName, ROLES, sizeLabel, type EngFile, type EngFileMeta, type EngQuestion, type EngSessionStepRef, type EngStage, type EngStatus } from '../../lib/engineer';
import { Button, CopyButton, Input, Notice, Spinner } from '../../ui/kit';
import { useToast } from '../../ui/toast';
import { ROLE_COLOR } from './Blocks';

/** The roles/steps in the AI Engineer workflow, with the one that is working lit up. */
export function RoleStrip({
  stage,
  status,
  activityBy,
  steps,
  activeStepIndex,
}: {
  stage: EngStage;
  status: EngStatus;
  activityBy?: string | null;
  steps?: EngSessionStepRef[];
  activeStepIndex?: number | null;
}) {
  const active = activeRole(stage, status, activityBy);
  const doneAll = status === 'done';
  const items: { key: string; label: string; role: string; on: boolean }[] =
    steps && steps.length > 0
      ? steps.map((st, idx) => ({
          key: st.id,
          label: st.name,
          role: st.role,
          on: status === 'running' && (activeStepIndex !== null && activeStepIndex !== undefined ? idx === activeStepIndex : st.role === active),
        }))
      : ROLES.map((r) => ({ key: r, label: r, role: r, on: r === active }));

  return (
    <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs" aria-label="The team" data-testid="eng-roles">
      {items.map((item, i) => {
        const on = item.on;
        return (
          <li key={item.key} className="flex items-center gap-1.5" aria-current={on ? 'step' : undefined}>
            <span
              data-testid="eng-role-pill"
              data-role-name={item.role}
              data-active={on ? 'true' : 'false'}
              className={clsx('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium transition-colors', on ? 'border-transparent text-white shadow-sm' : doneAll ? 'border-line bg-panel2 text-ink' : 'border-line bg-panel text-muted')}
              style={on ? { background: ROLE_COLOR[item.role] ?? ROLE_COLOR.Developer } : undefined}
            >
              {on && <Spinner className="size-3" />}
              {item.label}
            </span>
            {i < items.length - 1 && (
              <span className="text-faint" aria-hidden>
                ›
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** The team asked something. Pick a suggestion or type your own; anything left blank is left for the team to decide. */
export function QuestionsForm({ questions, onSubmit, busy }: { questions: EngQuestion[]; onSubmit: (answers: { id: string; answer: string }[]) => void; busy: boolean }) {
  const [picked, setPicked] = useState<Record<string, string>>({});
  const set = (id: string, v: string) => setPicked((p) => ({ ...p, [id]: v }));
  const first = useRef<HTMLDivElement>(null);
  useEffect(() => {
    first.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, []);
  const answered = answersToSend(questions, picked).length;
  return (
    <form
      className="rounded-xl border-2 border-brand/40 bg-brand-tint/30 p-4"
      aria-label="Questions from your team"
      data-testid="eng-questions"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(answersToSend(questions, picked));
      }}
    >
      <div ref={first} />
      <p className="text-sm font-semibold">Your team needs a few answers before it starts</p>
      <p className="mt-0.5 text-[13.5px] text-muted">Answer what you know. Anything you skip, the team decides and tells you what it chose.</p>
      <div className="mt-4 space-y-5">
        {questions.map((q, n) => (
          <fieldset key={q.id} className="min-w-0">
            <legend className="text-sm font-medium">
              {n + 1}. {q.question}
            </legend>
            {q.why && <p className="mt-0.5 text-xs text-faint">Why it matters: {q.why}</p>}
            {q.options && q.options.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Suggestions">
                {q.options.map((o) => (
                  <button key={o} type="button" aria-pressed={picked[q.id] === o} onClick={() => set(q.id, picked[q.id] === o ? '' : o)} className={clsx('rounded-full border px-3 py-1 text-[13px] transition-colors', picked[q.id] === o ? 'border-brand bg-brand text-brand-ink' : 'border-line2 bg-panel text-muted hover:border-brand hover:text-ink')}>
                    {o}
                  </button>
                ))}
              </div>
            )}
            <Input className="mt-2" aria-label={`Your own answer to: ${q.question}`} placeholder="Or type your own answer" maxLength={1000} value={picked[q.id] ?? ''} onChange={(e) => set(q.id, e.target.value)} />
          </fieldset>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <Button type="submit" variant="primary" loading={busy} icon={<Send size={15} />}>
          {answered ? 'Send answers' : 'Let the team decide'}
        </Button>
        {answered > 0 && answered < questions.length && <span className="text-xs text-muted">{questions.length - answered} left for the team to decide</span>}
      </div>
    </form>
  );
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** The files the team wrote. Open one to read the code; copy, download ZIP, or preview websites safely. */
export function FilesPanel({
  meta,
  files,
  loading,
  open,
  onOpen,
  howToRun,
  zipUrl,
}: {
  meta: EngFileMeta[];
  files: EngFile[] | undefined;
  loading: boolean;
  open: string | null;
  onOpen: (path: string | null) => void;
  howToRun?: string;
  zipUrl?: string;
}) {
  const toast = useToast();
  const byPath = new Map((files ?? []).map((f) => [f.path, f]));
  const list = meta.length ? meta : (files ?? []);
  const [previewEntry, setPreviewEntry] = useState<string | undefined>(undefined);
  const preview = useMemo(() => buildWebsitePreviewHtml(files ?? [], previewEntry), [files, previewEntry]);
  const [showPreview, setShowPreview] = useState(true);
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [zipping, setZipping] = useState(false);
  if (!list.length) return null;
  const all = (files ?? []).map((f) => `// ===== ${f.path} =====\n${f.content}`).join('\n\n');

  async function downloadZip() {
    if (!zipUrl || zipping) return;
    setZipping(true);
    try {
      const res = await fetch(zipUrl, { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = `Could not create ZIP archive (${res.status}).`;
        try {
          const j = await res.json();
          if (j?.error?.message) msg = j.error.message;
        } catch {
          /* ignore non-JSON body */
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') ?? '';
      const match = /filename="([^"]+)"/i.exec(disp);
      const filename = match?.[1] || 'agenthive-project.zip';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      toast.show(e instanceof Error ? e.message : 'Failed to download ZIP archive.', 'error');
    } finally {
      setZipping(false);
    }
  }

  return (
    <section className="rounded-xl border border-line bg-panel" aria-label="Files" data-testid="eng-files">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <FileCode2 size={16} className="text-brand" aria-hidden />
        <h3 className="text-sm font-semibold">Files ({list.length})</h3>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {zipUrl && (
            <Button size="sm" variant="primary" icon={<Download size={14} />} loading={zipping} onClick={() => void downloadZip()} data-testid="eng-download-zip">
              Download ZIP
            </Button>
          )}
          {preview && (
            <>
              <Button size="sm" variant={showPreview ? 'secondary' : 'secondary'} icon={showPreview ? <EyeOff size={14} /> : <Eye size={14} />} onClick={() => setShowPreview((v) => !v)}>
                {showPreview ? 'Hide preview' : 'Preview website'}
              </Button>
              <Button size="sm" icon={<Download size={14} />} onClick={() => download('website-bundle.html', preview.html)}>
                Download site
              </Button>
            </>
          )}
          {all && <CopyButton text={all} label="Copy all" />}
        </div>
      </div>
      {preview && showPreview && (
        <div className="border-b border-line bg-panel2/50 p-3" data-testid="eng-website-preview">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                Live Website Preview (<code className="font-mono">{preview.entryPath}</code>) · Sandbox isolated
              </span>
              {preview.htmlPaths.length > 1 && (
                <select
                  aria-label="Preview HTML page"
                  value={preview.entryPath}
                  onChange={(e) => setPreviewEntry(e.target.value)}
                  className="rounded border border-line bg-panel px-2 py-0.5 text-xs text-ink"
                >
                  {preview.htmlPaths.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                className={clsx('inline-flex items-center gap-1 rounded border px-2 py-1', viewport === 'desktop' ? 'border-brand bg-brand-tint text-brand' : 'border-line bg-panel text-muted')}
              >
                <Monitor size={12} /> Desktop
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                className={clsx('inline-flex items-center gap-1 rounded border px-2 py-1', viewport === 'mobile' ? 'border-brand bg-brand-tint text-brand' : 'border-line bg-panel text-muted')}
              >
                <Smartphone size={12} /> Mobile
              </button>
            </div>
          </div>
          <div className={clsx('mx-auto overflow-hidden rounded-lg border border-line bg-white', viewport === 'mobile' ? 'max-w-[390px]' : 'w-full')}>
            <iframe
              title={`Website preview for ${preview.entryPath}`}
              srcDoc={preview.html}
              sandbox="allow-scripts allow-forms"
              className="h-[460px] w-full border-0 bg-white"
            />
          </div>
        </div>
      )}
      <ul className="divide-y divide-line">
        {list.map((f) => {
          const full = byPath.get(f.path);
          const isOpen = open === f.path;
          return (
            <li key={f.path}>
              <button type="button" aria-expanded={isOpen} onClick={() => onOpen(isOpen ? null : f.path)} className="row-hover flex w-full items-center gap-3 px-4 py-2.5 text-left">
                <code className="min-w-0 flex-1 truncate text-[13px] font-medium">{f.path}</code>
                <span className="hidden truncate text-xs text-muted sm:block sm:max-w-[40%]">{f.purpose}</span>
                <span className="shrink-0 text-xs text-faint">{sizeLabel(f.bytes)}</span>
              </button>
              {isOpen && (
                <div className="border-t border-line bg-panel2/60 px-4 py-3">
                  {!full ? (
                    <p className="text-sm text-muted">{loading ? 'Loading the code…' : 'The code is not available yet.'}</p>
                  ) : (
                    <>
                      <div className="mb-2 flex items-center gap-1.5">
                        <CopyButton text={full.content} label="Copy" />
                        <Button size="sm" icon={<Download size={14} />} onClick={() => download(downloadName(full.path), full.content)}>
                          Download
                        </Button>
                        <span className="ml-auto text-xs text-faint">version {full.version}</span>
                      </div>
                      <pre className="max-h-[28rem] overflow-auto rounded-lg border border-line bg-panel p-3 text-[12.5px] leading-relaxed" tabIndex={0} aria-label={`Code of ${full.path}`}>
                        <code>{full.content}</code>
                      </pre>
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {howToRun && (
        <div className="border-t border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-faint">How to run it</p>
            <CopyButton text={howToRun} label="Copy" />
          </div>
          <pre className="mt-1.5 overflow-auto rounded-lg bg-panel2 p-3 text-[12.5px]">{howToRun}</pre>
        </div>
      )}
      <div className="border-t border-line px-4 py-3">
        <Notice tone="info">The AI Engineer only writes code. Nothing here has been run or tested on a real machine, so read it and run the tests yourself before you rely on it.</Notice>
      </div>
    </section>
  );
}
