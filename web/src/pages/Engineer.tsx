import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { CircleHelp, Code2, Eye, History, ListChecks, MessageSquarePlus, Pencil, Plus, Sparkles, Terminal, Trash2, UserPlus, Workflow } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { errorText } from '../lib/api';
import { useWQuery } from '../lib/query';
import { timeAgo } from '../lib/format';
import { isLive, statusLabel, WORKFLOW_ROLE_DETAILS, type EngProfile, type EngProfileTemplate, type EngSession, type EngWorkflow, type EngWorkflowStep } from '../lib/engineer';
import { Button, ErrorState, Field, IconButton, Input, Loading, Notice, Textarea } from '../ui/kit';
import { Sheet, useConfirm } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { Composer } from './assistant/Chat';
import { EditorsPanel } from './engineer/Editors';
import { Thread } from './engineer/Thread';
import { WorkflowEditor } from './engineer/WorkflowEditor';
import { StaffBadge } from '../ui/badge';
import { AiModelPicker } from '../ui/AiModelPicker';
import { GuidedTour, type GuidedTourStep, useGuidedTour } from '../ui/GuidedTour';

const PROFILE_COLORS = ['#0E8A6B', '#2F6FED', '#7A4FD0', '#C26A00', '#B83A5B', '#0F766E'];
const ENGINEER_TOUR: GuidedTourStep[] = [
  {
    title: 'Tell the Engineer what to build',
    description: 'Describe a website, app, API, or code change in plain language. You can also chat with the Engineering Manager.',
    details: ['Include your goal, audience, and any must-have features.', 'You can start broad and clarify details as the team asks.'],
    icon: MessageSquarePlus,
  },
  {
    title: 'The team plans the work',
    description: 'The Analyst clarifies requirements and the Architect turns them into a practical implementation plan.',
    details: ['Answer follow-up questions right in the conversation.', 'The plan and progress stay attached to this chat.'],
    icon: ListChecks,
  },
  {
    title: 'Build, test, and review',
    description: 'The Developer creates the code, then the Tester and Reviewer check the result and send issues back to be fixed.',
    details: ['Follow each step as it happens.', 'Ask for adjustments whenever you want.'],
    icon: Code2,
  },
  {
    title: 'Preview and take your work with you',
    description: 'Inspect the finished files and choose what to do next; the Engineer does not publish or deploy your work for you.',
    details: ['Static websites can be previewed in a sandbox in the chat.', 'Download the project or continue in VS Code when you are ready.'],
    icon: Eye,
  },
];

function HistoryList({ activeId, onPick, onNew }: { activeId?: string; onPick: (id: string) => void; onNew: () => void }) {
  const { api, can, to } = useWs();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', {
    poll: (query: any) => (query?.state?.data?.sessions?.some((s: EngSession) => isLive(s.status)) ? 2500 : 8000),
    refetchIntervalInBackground: true,
  } as any);
  const remove = async (s: EngSession) => {
    if (!(await confirm({ title: 'Delete this chat?', body: 'The chat and the files in it are removed. Anything you already copied into your own project stays there.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.del(`/engineer/sessions/${s.id}`);
      await qc.invalidateQueries({ queryKey: ['w'], predicate: (x) => String(x.queryKey[2]).startsWith('/engineer') });
      if (s.id === activeId) nav(to('engineer'), { replace: true });
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };
  return (
    <div className="flex h-full flex-col">
      <div className="p-3">
        <Button className="w-full" icon={<MessageSquarePlus size={16} />} onClick={onNew}>
          New chat
        </Button>
      </div>
      <p className="px-4 pb-1.5 text-xs font-semibold uppercase tracking-wide text-faint">Chats</p>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <ErrorState error={q.error} retry={() => q.refetch()} />
        ) : q.data!.sessions.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted">Your chats with the AI Engineer will appear here.</p>
        ) : (
          <ul className="space-y-0.5" data-testid="eng-history">
            {q.data!.sessions.map((s) => (
              <li key={s.id} className="group relative">
                <button onClick={() => onPick(s.id)} aria-current={s.id === activeId} className={clsx('row-hover block w-full rounded-lg px-3 py-2 pr-9 text-left', s.id === activeId && 'bg-brand-tint/60')}>
                  <span className="block truncate text-sm font-medium">{s.title}</span>
                  <span className="flex items-center gap-1.5 text-xs text-faint">
                    <span className={clsx(s.status === 'awaiting_answer' && 'font-medium text-signal-ink', s.status === 'failed' && 'text-danger')}>{statusLabel(s)}</span>
                    <span aria-hidden>·</span>
                    <span>{timeAgo(s.updatedAt)}</span>
                    {s.source === 'vscode' && <Terminal size={11} aria-label="Started from VS Code" />}
                  </span>
                </button>
                {(s.mine || can('admin')) && (
                  <IconButton label={`Delete “${s.title}”`} size="sm" className="absolute right-1 top-1.5 opacity-0 focus:opacity-100 group-hover:opacity-100" onClick={() => void remove(s)}>
                    <Trash2 size={14} />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Start({
  onSend,
  busy,
  aiReady,
  profiles,
  templates,
  selectedProfileId,
  onSelectProfile,
  onAddEngineer,
  onEditEngineer,
  onDeleteEngineer,
  liveSessions,
  onOpenSession,
  workflowSteps,
  workflowName,
  onOpenWorkflow,
}: {
  onSend: (t: string) => void;
  busy: boolean;
  aiReady: boolean;
  profiles: EngProfile[];
  templates: EngProfileTemplate[];
  selectedProfileId: string;
  onSelectProfile: (id: string) => void;
  onAddEngineer: () => void;
  onEditEngineer: (p: EngProfile) => void;
  onDeleteEngineer: (p: EngProfile) => void;
  liveSessions: EngSession[];
  onOpenSession: (id: string) => void;
  workflowSteps: EngWorkflowStep[];
  workflowName: string;
  onOpenWorkflow: () => void;
}) {
  const { to } = useWs();
  const activeProfile = profiles.find((p) => p.id === selectedProfileId) ?? templates.find((t) => t.id === selectedProfileId);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <h2 className="font-display text-2xl font-semibold tracking-tight sm:text-[28px]">What do you want built?</h2>
        <p className="mt-2 text-[15px] text-muted">
          Describe your idea or ask the Engineering Manager a question.
        </p>
        {liveSessions.length > 0 && (
          <div className="mt-4 space-y-2" data-testid="eng-bg-active">
            {liveSessions.map((ls) => (
              <div key={ls.id} className="pop-in flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand/35 bg-brand-tint/40 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="size-2.5 shrink-0 rounded-full bg-brand live-dot" aria-hidden />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-ink">{ls.title}</p>
                    <p className="text-xs text-muted">Still running in background · {statusLabel(ls)}</p>
                  </div>
                </div>
                <Button size="sm" variant="primary" onClick={() => onOpenSession(ls.id)}>
                  Open live view
                </Button>
              </div>
            ))}
          </div>
        )}
        {!aiReady && (
          <Notice
            tone="signal"
            title="The AI Engineer needs an AI key"
            className="mt-5"
            action={
              <Link to={to('settings/ai')}>
                <Button size="sm">Open AI settings</Button>
              </Link>
            }
          >
            Add an AI provider key in Settings → AI first.
          </Notice>
        )}

        <div className="mt-6 rounded-xl border border-line bg-panel p-4" data-testid="eng-profile-picker">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">Engineers for your work</h3>
              <p className="text-xs text-muted">
                {activeProfile ? `Selected: ${activeProfile.name} — ${activeProfile.specialty}` : 'Select an Engineer specialist or add your own based on your work.'}
              </p>
            </div>
            <Button size="sm" variant="secondary" icon={<UserPlus size={14} />} onClick={onAddEngineer}>
              Add Engineer
            </Button>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            <button
              type="button"
              onClick={() => onSelectProfile('')}
              className={clsx(
                'flex items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors',
                selectedProfileId === '' ? 'border-brand bg-brand-tint/40' : 'border-line bg-panel2/40 hover:border-line2',
              )}
            >
              <StaffBadge name="General" color="#0E8A6B" size={28} />
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold">Default AI Team</p>
                <p className="line-clamp-2 text-[11.5px] text-muted">Adapts automatically to websites, APIs, apps & scripts</p>
              </div>
            </button>
            {profiles.map((p) => {
              const on = selectedProfileId === p.id;
              return (
                <div
                  key={p.id}
                  className={clsx(
                    'group relative flex items-start gap-2.5 rounded-lg border p-2.5 transition-colors',
                    on ? 'border-brand bg-brand-tint/40' : 'border-line bg-panel2/40 hover:border-line2',
                  )}
                >
                  <button type="button" onClick={() => onSelectProfile(p.id)} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
                    <StaffBadge name={p.name} color={p.avatarColor} size={28} />
                    <div className="min-w-0 pr-8">
                      <p className="truncate text-xs font-semibold">
                        {p.name} <span className="font-normal text-brand">· Custom</span>
                      </p>
                      <p className="line-clamp-2 text-[11.5px] text-muted">{p.specialty}</p>
                    </div>
                  </button>
                  <div className="absolute right-1.5 top-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <IconButton label={`Edit ${p.name}`} size="sm" onClick={() => onEditEngineer(p)}>
                      <Pencil size={12} />
                    </IconButton>
                    <IconButton label={`Delete ${p.name}`} size="sm" onClick={() => onDeleteEngineer(p)}>
                      <Trash2 size={12} />
                    </IconButton>
                  </div>
                </div>
              );
            })}
            {templates.map((t) => {
              const on = selectedProfileId === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelectProfile(t.id)}
                  className={clsx(
                    'flex items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors',
                    on ? 'border-brand bg-brand-tint/40' : 'border-line bg-panel2/40 hover:border-line2',
                  )}
                >
                  <StaffBadge name={t.name} color={t.avatarColor} size={28} />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold">{t.name}</p>
                    <p className="line-clamp-2 text-[11.5px] text-muted">{t.specialty}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-5">
          <Composer
            big
            autoFocus
            minLength={2}
            maxLength={8000}
            busy={busy}
            disabled={!aiReady}
            label="Describe what you want built"
            onSend={onSend}
            placeholder={activeProfile ? `Chat with ${activeProfile.name} or ask to build…` : 'Say hi to the Manager, or describe a website/app to build…'}
          />
        </div>

        {workflowSteps.length > 0 && (
          <div className="mt-5 rounded-xl border border-line bg-panel p-4" data-testid="eng-start-workflow">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">{workflowName}</h3>
                <p className="text-xs text-muted">Active AI Engineers executing each build ({workflowSteps.length} step{workflowSteps.length === 1 ? '' : 's'}).</p>
              </div>
              <Button size="sm" variant="secondary" icon={<Workflow size={14} />} onClick={onOpenWorkflow}>
                Edit workflow
              </Button>
            </div>
            <ol className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
              {workflowSteps.map((st, idx) => (
                <li key={st.id} className="flex items-center gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel2 px-2.5 py-1 font-medium text-ink">
                    <span className="size-2 rounded-full" style={{ background: WORKFLOW_ROLE_DETAILS[st.role].color }} aria-hidden />
                    {st.name}
                  </span>
                  {idx < workflowSteps.length - 1 && <span className="text-faint" aria-hidden>→</span>}
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </div>
  );
}

/** The AI Engineer: say what to build, answer its questions, and get reviewed code. The same chats appear in VS Code. */
export default function Engineer() {
  const { sid } = useParams();
  const { api, can, ws, wid, to, refresh } = useWs();
  const { user } = useSession();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [search, setSearch] = useSearchParams();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [profileSheetOpen, setProfileSheetOpen] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profName, setProfName] = useState('');
  const [profSpecialty, setProfSpecialty] = useState('');
  const [profDescription, setProfDescription] = useState('');
  const [profStack, setProfStack] = useState('Semantic HTML5, Modern CSS, Vanilla JS');
  const [profInstructions, setProfInstructions] = useState('');
  const [profColor, setProfColor] = useState('#0E8A6B');
  const [profAiProvider, setProfAiProvider] = useState('');
  const [profAiModel, setProfAiModel] = useState('');
  const workflowOpen = search.get('view') === 'workflow';
  const tour = useGuidedTour(`agenthive:guided-tour:engineer:v1:${user?.id ?? wid}`, can('member') && !sid && !workflowOpen);
  const [draftAi, setDraftAi] = useState<{ provider: string; model: string }>({
    provider: ws.aiProvider ?? '',
    model: ws.aiModel ?? '',
  });
  useEffect(() => {
    setDraftAi({ provider: ws.aiProvider ?? '', model: ws.aiModel ?? '' });
  }, [ws.aiProvider, ws.aiModel]);
  const workflowQ = useWQuery<{ workflow: EngWorkflow }>('/engineer/workflow', { enabled: can('member') });
  const activeWorkflowSteps = (workflowQ.data?.workflow?.steps ?? []).filter((s) => s.enabled);
  const profilesQ = useWQuery<{ templates: EngProfileTemplate[]; profiles: EngProfile[] }>('/engineer/profiles', { enabled: can('member') });
  const sessionsQ = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', {
    enabled: can('member'),
    poll: (query: any) => (query?.state?.data?.sessions?.some((s: EngSession) => isLive(s.status)) ? 2500 : 12_000),
    refetchIntervalInBackground: true,
  } as any);
  const activeSession = sid ? sessionsQ.data?.sessions.find((s) => s.id === sid) : undefined;
  const activeProvider = activeSession ? (activeSession.aiProvider ?? '') : draftAi.provider;
  const activeModel = activeSession ? (activeSession.aiModel ?? '') : draftAi.model;

  const openAddEngineer = () => {
    setEditingProfileId(null);
    setProfName('');
    setProfSpecialty('');
    setProfDescription('');
    setProfStack('Semantic HTML5, Modern CSS, Vanilla JS');
    setProfInstructions('');
    setProfColor('#0E8A6B');
    setProfAiProvider('');
    setProfAiModel('');
    setProfileSheetOpen(true);
  };

  const openEditEngineer = (p: EngProfile) => {
    setEditingProfileId(p.id);
    setProfName(p.name);
    setProfSpecialty(p.specialty);
    setProfDescription(p.description);
    setProfStack(p.stack);
    setProfInstructions(p.instructions);
    setProfColor(p.avatarColor);
    setProfAiProvider(p.aiProvider ?? '');
    setProfAiModel(p.aiModel ?? '');
    setProfileSheetOpen(true);
  };

  const applyTemplateToForm = (t: EngProfileTemplate) => {
    setProfName(t.name);
    setProfSpecialty(t.specialty);
    setProfDescription(t.description);
    setProfStack(t.stack);
    setProfInstructions(t.instructions);
    setProfColor(t.avatarColor);
  };

  const saveEngineerProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profName.trim() || !profSpecialty.trim()) return;
    setSavingProfile(true);
    try {
      const payload = {
        name: profName.trim(),
        specialty: profSpecialty.trim(),
        description: profDescription.trim(),
        stack: profStack.trim(),
        instructions: profInstructions.trim(),
        avatarColor: profColor,
        aiProvider: profAiProvider || null,
        aiModel: profAiProvider ? profAiModel.trim() || null : null,
      };
      if (editingProfileId) {
        await api.patch(`/engineer/profiles/${editingProfileId}`, payload);
        toast.show('Engineer updated.', 'ok');
      } else {
        const res = await api.post<{ profile: EngProfile }>('/engineer/profiles', payload);
        setSelectedProfileId(res.profile.id);
        toast.show(`${res.profile.name} added to your engineers.`, 'ok');
      }
      await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/profiles'] });
      setProfileSheetOpen(false);
    } catch (err) {
      toast.show(errorText(err), 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const removeEngineerProfile = async (p: EngProfile) => {
    if (!(await confirm({ title: `Remove ${p.name}?`, body: 'Existing chats built with this engineer will remain intact.', confirm: 'Remove', danger: true }))) return;
    try {
      await api.del(`/engineer/profiles/${p.id}`);
      if (selectedProfileId === p.id) setSelectedProfileId('');
      await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/profiles'] });
      toast.show('Engineer removed.', 'ok');
    } catch (err) {
      toast.show(errorText(err), 'error');
    }
  };

  const setWorkflowView = (on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set('view', 'workflow');
    else next.delete('view');
    setSearch(next, { replace: true });
  };
  const editorsOpen = search.get('editors') === '1';
  const setEditors = (on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set('editors', '1');
    else next.delete('editors');
    setSearch(next, { replace: true });
  };
  const aiReady = ws.aiKeySource !== 'none';

  const updateAiChoice = async (next: { provider: string; model: string }) => {
    try {
      if (sid && activeSession && (activeSession.mine || can('admin'))) {
        await api.patch(`/engineer/sessions/${sid}`, {
          aiProvider: next.provider || null,
          aiModel: next.provider ? next.model.trim() || null : null,
        });
        await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/sessions'] });
      } else {
        setDraftAi(next);
        if (can('admin')) {
          await api.put('/ai/provider', { provider: next.provider || null, model: next.provider ? next.model.trim() || null : null });
          void qc.invalidateQueries({ queryKey: ['w', wid, '/ai/providers'] });
          void qc.invalidateQueries({ queryKey: ['w', wid, '/ai/models'] });
          refresh();
        }
      }
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  const create = async (prompt: string) => {
    setCreating(true);
    try {
      const out = await api.post<{ session: EngSession }>('/engineer/sessions', {
        prompt,
        source: 'web',
        aiProvider: draftAi.provider || null,
        aiModel: draftAi.provider ? draftAi.model.trim() || null : null,
        profileId: selectedProfileId || null,
      });
      await qc.invalidateQueries({ queryKey: ['w'], predicate: (x) => String(x.queryKey[2]).startsWith('/engineer') });
      nav(to(`engineer/${out.session.id}`));
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setCreating(false);
    }
  };
  const pick = (id: string) => {
    setHistoryOpen(false);
    nav(to(`engineer/${id}`));
  };
  const newChat = () => {
    setHistoryOpen(false);
    nav(to('engineer'));
  };

  if (!can('member')) {
    return (
      <div className="p-6">
        <Notice tone="info" title="The AI Engineer is for members">
          Viewers can look around but cannot start builds. Ask an owner or admin to change your role.
        </Notice>
      </div>
    );
  }
  return (
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem]">
      <aside className="hidden w-64 shrink-0 border-r border-line bg-panel/60 lg:block" aria-label="Chats">
        <HistoryList activeId={sid} onPick={pick} onNew={newChat} />
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="AI Engineer">
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 sm:px-6">
          <Code2 size={18} className="text-brand" aria-hidden />
          <h1 className="whitespace-nowrap font-display text-base font-semibold">AI Engineer</h1>
          <Button size="sm" icon={<CircleHelp size={15} />} onClick={tour.replay}>
            How it works
          </Button>
          <div className="ml-1">
            <AiModelPicker
              compact
              provider={activeProvider}
              model={activeModel}
              disabled={Boolean(activeSession && !activeSession.mine && !can('admin'))}
              autoLabel="Auto (fallback)"
              onChange={(next) => void updateAiChoice(next)}
            />
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              size="sm"
              variant={workflowOpen ? 'primary' : 'secondary'}
              icon={<Workflow size={15} />}
              onClick={() => setWorkflowView(!workflowOpen)}
              data-testid="eng-workflow-btn"
            >
              Workflow{activeWorkflowSteps.length ? ` (${activeWorkflowSteps.length})` : ''}
            </Button>
            <Button size="sm" icon={<UserPlus size={15} />} onClick={openAddEngineer}>
              Add Engineer
            </Button>
            <Button size="sm" icon={<Terminal size={15} />} onClick={() => setEditors(true)}>
              VS Code
            </Button>
            <Button size="sm" className="lg:hidden" icon={<History size={15} />} onClick={() => setHistoryOpen(true)}>
              Chats
            </Button>
            <IconButton label="New chat" size="sm" className="lg:hidden" onClick={newChat}>
              <Plus size={16} />
            </IconButton>
          </div>
        </header>
        {workflowOpen ? (
          <WorkflowEditor
            profiles={profilesQ.data?.profiles ?? []}
            templates={profilesQ.data?.templates ?? []}
            onClose={() => setWorkflowView(false)}
          />
        ) : sid ? (
          <Thread key={sid} sid={sid} />
        ) : (
          <Start
            onSend={(t) => void create(t)}
            busy={creating}
            aiReady={aiReady}
            profiles={profilesQ.data?.profiles ?? []}
            templates={profilesQ.data?.templates ?? []}
            selectedProfileId={selectedProfileId}
            onSelectProfile={(id) => {
              setSelectedProfileId(id);
              const prof = (profilesQ.data?.profiles ?? []).find((p) => p.id === id);
              if (prof?.aiProvider) setDraftAi({ provider: prof.aiProvider, model: prof.aiModel ?? '' });
            }}
            onAddEngineer={openAddEngineer}
            onEditEngineer={openEditEngineer}
            onDeleteEngineer={(p) => void removeEngineerProfile(p)}
            liveSessions={(sessionsQ.data?.sessions ?? []).filter((s) => isLive(s.status))}
            onOpenSession={pick}
            workflowSteps={activeWorkflowSteps}
            workflowName={workflowQ.data?.workflow?.name ?? 'AI Engineering Workflow'}
            onOpenWorkflow={() => setWorkflowView(true)}
          />
        )}
      </section>
      <Sheet open={historyOpen} onClose={() => setHistoryOpen(false)} title="Chats" width="max-w-sm">
        <div className="-m-5 h-[70vh]">
          <HistoryList activeId={sid} onPick={pick} onNew={newChat} />
        </div>
      </Sheet>
      <Sheet open={editorsOpen} onClose={() => setEditors(false)} title="Editors" width="max-w-lg">
        <EditorsPanel />
      </Sheet>
      <Sheet open={profileSheetOpen} onClose={() => setProfileSheetOpen(false)} title={editingProfileId ? 'Edit AI Engineer' : 'Add AI Engineer for your work'} width="max-w-xl">
        <form onSubmit={(e) => void saveEngineerProfile(e)} className="space-y-4">
          {!editingProfileId && (profilesQ.data?.templates?.length ?? 0) > 0 && (
            <div>
              <p className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted">
                <Sparkles size={13} className="text-brand" /> Start from a work template (optional)
              </p>
              <div className="flex flex-wrap gap-1.5">
                {profilesQ.data!.templates.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => applyTemplateToForm(t)}
                    className="rounded-full border border-line bg-panel2 px-2.5 py-1 text-xs text-muted hover:border-brand hover:text-ink"
                  >
                    {t.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Engineer name">
              <Input value={profName} onChange={(e) => setProfName(e.target.value)} placeholder="e.g. Clinic Website Builder" required maxLength={60} />
            </Field>
            <Field label="Work specialty">
              <Input value={profSpecialty} onChange={(e) => setProfSpecialty(e.target.value)} placeholder="e.g. Dental & medical websites" required maxLength={100} />
            </Field>
          </div>
          <Field label="Preferred tech stack" optional hint="Tell the Architect which stack this Engineer should choose by default.">
            <Input value={profStack} onChange={(e) => setProfStack(e.target.value)} placeholder="e.g. HTML5, CSS3, Vanilla JS (or React, Tailwind, Express)" maxLength={200} />
          </Field>
          <Field label="Short description" optional>
            <Input value={profDescription} onChange={(e) => setProfDescription(e.target.value)} placeholder="What kind of websites or software does this engineer build?" maxLength={500} />
          </Field>
          <Field label="Work instructions & standards" optional hint="Injected into Analyst, Architect, Developer, Tester, and Reviewer whenever you use this Engineer.">
            <Textarea
              rows={4}
              value={profInstructions}
              onChange={(e) => setProfInstructions(e.target.value)}
              placeholder="e.g. Always design responsive pages for Indian SMB clients, include appointment booking form, WhatsApp CTA, pricing table, FAQ section, and clean mobile navigation."
              maxLength={3000}
            />
          </Field>
          <div>
            <p className="mb-1.5 text-[13px] font-medium">Badge colour</p>
            <div className="flex flex-wrap gap-2">
              {PROFILE_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Color ${c}`}
                  onClick={() => setProfColor(c)}
                  className={clsx('size-7 rounded-full border-2 transition-transform', profColor === c ? 'scale-110 border-ink' : 'border-transparent')}
                  style={{ background: c }}
                />
              ))}
            </div>
          </div>
          <AiModelPicker
            provider={profAiProvider}
            model={profAiModel}
            autoLabel="Follow workspace setting"
            providerLabel="Default AI provider for this Engineer"
            modelLabel="Default AI model for this Engineer"
            onChange={({ provider, model }) => {
              setProfAiProvider(provider);
              setProfAiModel(model);
            }}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setProfileSheetOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingProfile} disabled={!profName.trim() || !profSpecialty.trim()}>
              {editingProfileId ? 'Save changes' : 'Create Engineer'}
            </Button>
          </div>
        </form>
      </Sheet>
      <GuidedTour
        open={tour.open}
        onClose={tour.dismiss}
        title="Your AI Engineer, step by step"
        description="A quick guide to turning an idea into reviewed code."
        steps={ENGINEER_TOUR}
      />
    </div>
  );
}
