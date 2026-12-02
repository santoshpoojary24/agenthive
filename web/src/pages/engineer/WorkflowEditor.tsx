import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Copy,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Workflow,
} from 'lucide-react';
import {
  createWorkflowStep,
  insertWorkflowStep,
  moveWorkflowStep,
  removeWorkflowStep,
  toggleWorkflowStep,
  WORKFLOW_ROLE_DETAILS,
  WORKFLOW_ROLE_LIST,
  type EngProfile,
  type EngProfileTemplate,
  type EngWorkflow,
  type EngWorkflowPreset,
  type EngWorkflowStep,
  type WorkflowRole,
} from '../../lib/engineer';
import { errorText } from '../../lib/api';
import { useWQuery } from '../../lib/query';
import { useWs } from '../../lib/session';
import { AiModelPicker } from '../../ui/AiModelPicker';
import { StaffBadge } from '../../ui/badge';
import { Button, ErrorState, Field, IconButton, Input, Loading, Notice, Pill, Select, Textarea } from '../../ui/kit';
import { useToast } from '../../ui/toast';
import { ROLE_COLOR } from './Blocks';

interface WorkflowPayload {
  workflow: EngWorkflow;
  presets: EngWorkflowPreset[];
}

/**
 * Dedicated workflow builder strictly for AI Engineers inside the AI Engineer section.
 * Lets companies add, edit, disable, reorder, or remove AI Engineers according to their team needs —
 * without any general automation triggers, webhooks, or unrelated business apps.
 */
export function WorkflowEditor({
  profiles,
  templates,
  onClose,
}: {
  profiles: EngProfile[];
  templates: EngProfileTemplate[];
  onClose: () => void;
}) {
  const { api, wid } = useWs();
  const qc = useQueryClient();
  const toast = useToast();

  const q = useWQuery<WorkflowPayload>('/engineer/workflow');
  const [name, setName] = useState('Standard AI Engineering Workflow');
  const [steps, setSteps] = useState<EngWorkflowStep[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [insertAfterIdx, setInsertAfterIdx] = useState<number | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadedKey, setLoadedKey] = useState('');
  const [addSpecialistRole, setAddSpecialistRole] = useState<WorkflowRole>('Developer');

  useEffect(() => {
    const wf = q.data?.workflow;
    if (!wf) return;
    const key = `${wf.name}:${wf.updatedAt ?? 'default'}:${wf.steps.length}`;
    if (key === loadedKey || (dirty && loadedKey)) return;
    setName(wf.name);
    setSteps(wf.steps);
    setSelectedId((prev) => (wf.steps.some((s) => s.id === prev) ? prev : wf.steps[0]?.id ?? ''));
    setDirty(false);
    setLoadedKey(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data, loadedKey, dirty]);

  if (q.isLoading) return <Loading />;
  if (q.isError) return <div className="p-6"><ErrorState error={q.error} retry={() => q.refetch()} /></div>;

  const presets = q.data?.presets ?? [];
  const activeCount = steps.filter((s) => s.enabled).length;
  const selected = steps.find((s) => s.id === selectedId) ?? steps[0];

  const markDirty = (nextSteps: EngWorkflowStep[], nextSelected?: string) => {
    setSteps(nextSteps);
    setDirty(true);
    if (nextSelected) setSelectedId(nextSelected);
  };

  const applyPreset = (p: EngWorkflowPreset) => {
    const next = p.steps.map((s) =>
      createWorkflowStep(s.role, {
        id: s.id,
        name: s.name,
        enabled: s.enabled,
        specialty: s.specialty,
        instructions: s.instructions,
      }),
    );
    setName(p.name);
    markDirty(next, next[0]?.id);
    setInsertAfterIdx(undefined);
    toast.show(`Loaded preset “${p.name}”. Save to apply.`, 'info');
  };

  const handleAddRole = (role: WorkflowRole) => {
    if (steps.length >= 15) {
      toast.show('An AI Engineer workflow can have up to 15 engineers.', 'error');
      return;
    }
    const existingSameRole = steps.filter((s) => s.role === role).length;
    const label = existingSameRole > 0 ? `${role} ${existingSameRole + 1}` : role;
    const created = createWorkflowStep(role, { name: label });
    const next = insertWorkflowStep(steps, created, insertAfterIdx);
    markDirty(next, created.id);
    setInsertAfterIdx(undefined);
  };

  const handleAddProfile = (prof: EngProfile | EngProfileTemplate, asCustom: boolean) => {
    if (steps.length >= 15) {
      toast.show('An AI Engineer workflow can have up to 15 engineers.', 'error');
      return;
    }
    const created = createWorkflowStep(addSpecialistRole, {
      name: prof.name,
      specialty: prof.specialty,
      instructions: prof.instructions,
      profileId: prof.id,
      ...(asCustom && 'aiProvider' in prof ? { aiProvider: prof.aiProvider, aiModel: prof.aiModel } : {}),
    });
    const next = insertWorkflowStep(steps, created, insertAfterIdx);
    markDirty(next, created.id);
    setInsertAfterIdx(undefined);
  };

  const handleToggle = (id: string) => {
    const toggled = toggleWorkflowStep(steps, id);
    if (toggled === steps) {
      toast.show('Keep at least one active AI Engineer working in the workflow.', 'error');
      return;
    }
    markDirty(toggled);
  };

  const handleDelete = (id: string) => {
    const remaining = removeWorkflowStep(steps, id);
    if (remaining === steps) {
      toast.show('Keep at least one active AI Engineer working in the workflow.', 'error');
      return;
    }
    const nextSel = selectedId === id ? remaining[0]?.id ?? '' : selectedId;
    markDirty(remaining, nextSel);
  };

  const handleDuplicate = (step: EngWorkflowStep, idx: number) => {
    if (steps.length >= 15) {
      toast.show('An AI Engineer workflow can have up to 15 engineers.', 'error');
      return;
    }
    const copy = createWorkflowStep(step.role, {
      name: `${step.name} (2)`,
      enabled: true,
      specialty: step.specialty,
      instructions: step.instructions,
      profileId: step.profileId,
      aiProvider: step.aiProvider,
      aiModel: step.aiModel,
    });
    markDirty(insertWorkflowStep(steps, copy, idx), copy.id);
  };

  const updateSelected = (patch: Partial<EngWorkflowStep>) => {
    if (!selected) return;
    markDirty(steps.map((s) => (s.id === selected.id ? { ...s, ...patch } : s)));
  };

  const saveWorkflow = async () => {
    if (!steps.some((s) => s.enabled)) {
      toast.show('Enable at least one AI Engineer before saving.', 'error');
      return;
    }
    setSaving(true);
    try {
      const r = await api.put<WorkflowPayload>('/engineer/workflow', {
        name: name.trim() || 'Custom AI Engineering Workflow',
        steps,
      });
      setName(r.workflow.name);
      setSteps(r.workflow.steps);
      setDirty(false);
      setLoadedKey(`${r.workflow.name}:${r.workflow.updatedAt ?? 'saved'}:${r.workflow.steps.length}`);
      await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/workflow'] });
      toast.show('AI Engineer workflow saved. New chats will use this team pipeline.', 'ok');
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const resetWorkflow = async () => {
    setSaving(true);
    try {
      const r = await api.del<WorkflowPayload>('/engineer/workflow');
      setName(r.workflow.name);
      setSteps(r.workflow.steps);
      setSelectedId(r.workflow.steps[0]?.id ?? '');
      setDirty(false);
      setLoadedKey(`${r.workflow.name}:reset:${r.workflow.steps.length}`);
      await qc.invalidateQueries({ queryKey: ['w', wid, '/engineer/workflow'] });
      toast.show('Reset to default 6-stage AI Engineering workflow.', 'ok');
    } catch (e) {
      toast.show(errorText(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6" data-testid="eng-workflow-editor">
      <div className="mx-auto max-w-6xl space-y-5">
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel p-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Workflow size={18} className="text-brand" aria-hidden />
              <h2 className="font-display text-lg font-semibold">AI Engineers Workflow</h2>
              <Pill tone="brand">{activeCount} active engineer{activeCount === 1 ? '' : 's'}</Pill>
              {dirty && <Pill tone="signal">Unsaved changes</Pill>}
            </div>
            <p className="mt-1 text-xs text-muted">
              Tailor which AI Engineers work on your builds. Add extra specialists (Frontend, Backend, Security Reviewer) or turn off/delete stages your company doesn’t need.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" icon={<ArrowLeft size={14} />} onClick={onClose} data-testid="eng-wf-back">
              Back to AI Engineer
            </Button>
            <Button size="sm" variant="secondary" icon={<RotateCcw size={14} />} loading={saving} onClick={() => void resetWorkflow()} data-testid="eng-wf-reset">
              Reset default
            </Button>
            <Button size="sm" variant="primary" icon={<Save size={14} />} loading={saving} onClick={() => void saveWorkflow()} data-testid="eng-wf-save">
              Save workflow
            </Button>
          </div>
        </div>

        {/* Company Presets + Workflow Name */}
        <div className="rounded-xl border border-line bg-panel p-4 space-y-3" data-testid="eng-wf-presets">
          <div className="grid gap-3 sm:grid-cols-[16rem_1fr] sm:items-end">
            <Field label="Workflow name">
              <Input value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} maxLength={80} placeholder="e.g. Lean Web Team" />
            </Field>
            <div>
              <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-faint">
                <Sparkles size={12} className="text-brand" /> Company presets (click to switch team size)
              </p>
              <div className="flex flex-wrap gap-2">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPreset(p)}
                    title={`${p.description} (${p.audience})`}
                    data-testid={`eng-wf-preset-${p.id}`}
                    className="rounded-lg border border-line bg-panel2 px-3 py-1.5 text-left text-xs transition-colors hover:border-brand hover:bg-brand-tint/30"
                  >
                    <span className="font-semibold text-ink">{p.name}</span>
                    <span className="ml-1.5 text-muted">({p.steps.length})</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Visual AI Engineer Pipeline Flow */}
        <section className="rounded-xl border border-line bg-panel p-4" aria-label="AI Engineers workflow pipeline" data-testid="eng-wf-canvas">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">Working pipeline order</h3>
              <p className="text-xs text-muted">Builds move from left to right across enabled engineers. Disabled engineers stay in the diagram as skipped steps.</p>
            </div>
            <span className="text-xs text-faint">{steps.length}/15 steps</span>
          </div>

          <div className="flex flex-wrap items-stretch gap-2.5">
            {steps.map((step, idx) => {
              const color = ROLE_COLOR[step.role] ?? '#0E8A6B';
              const isSelected = selected?.id === step.id;
              return (
                <div key={step.id} className="flex items-center gap-2">
                  <div
                    data-testid="eng-wf-step"
                    data-wf-step-id={step.id}
                    data-wf-role={step.role}
                    data-wf-enabled={step.enabled ? 'true' : 'false'}
                    onClick={() => setSelectedId(step.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedId(step.id); } }}
                    className={clsx(
                      'relative flex w-60 max-w-full flex-col justify-between rounded-xl border p-3 transition-all cursor-pointer',
                      isSelected ? 'border-brand ring-2 ring-brand/25 bg-brand-tint/20 shadow-sm' : 'border-line bg-panel2/50 hover:border-line2',
                      !step.enabled && 'opacity-55',
                    )}
                  >
                    <div className="h-1 w-full rounded-full mb-2.5" style={{ background: color }} />
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <StaffBadge name={step.name} color={color} size={28} />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-ink">{step.name}</p>
                            <p className="text-[11px] font-medium" style={{ color }}>
                              Step {idx + 1} · {step.role}
                            </p>
                          </div>
                        </div>
                        <span className={clsx('shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium', step.enabled ? 'bg-ok-tint text-ok' : 'bg-panel text-muted border border-line')}>
                          {step.enabled ? 'Working' : 'Paused'}
                        </span>
                      </div>
                      <p className="mt-2 line-clamp-2 text-xs text-muted">{step.specialty || WORKFLOW_ROLE_DETAILS[step.role].defaultSpecialty}</p>
                      {(step.aiProvider || step.profileId) && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {step.aiProvider && (
                            <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-muted border border-line">
                              {step.aiProvider}{step.aiModel ? `/${step.aiModel}` : ''}
                            </span>
                          )}
                          {step.profileId && (
                            <span className="rounded bg-brand-tint px-1.5 py-0.5 text-[10.5px] text-brand">Linked profile</span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-1 border-t border-line/70 pt-2" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center gap-0.5">
                        <IconButton label={`Move ${step.name} left`} size="sm" disabled={idx === 0} onClick={() => markDirty(moveWorkflowStep(steps, idx, -1))}>
                          <ArrowLeft size={13} />
                        </IconButton>
                        <IconButton label={`Move ${step.name} right`} size="sm" disabled={idx === steps.length - 1} onClick={() => markDirty(moveWorkflowStep(steps, idx, 1))}>
                          <ArrowRight size={13} />
                        </IconButton>
                        <IconButton
                          label={step.enabled ? `Pause ${step.name}` : `Enable ${step.name}`}
                          size="sm"
                          onClick={() => handleToggle(step.id)}
                          data-testid={`eng-wf-toggle-${step.id}`}
                        >
                          {step.enabled ? <Pause size={13} /> : <Play size={13} />}
                        </IconButton>
                      </div>
                      <div className="flex items-center gap-0.5">
                        <IconButton label={`Duplicate ${step.name}`} size="sm" onClick={() => handleDuplicate(step, idx)}>
                          <Copy size={13} />
                        </IconButton>
                        <IconButton
                          label={`Delete ${step.name}`}
                          size="sm"
                          onClick={() => handleDelete(step.id)}
                          data-testid="eng-wf-delete"
                          className="text-danger hover:text-danger"
                        >
                          <Trash2 size={13} />
                        </IconButton>
                      </div>
                    </div>
                  </div>

                  {idx < steps.length - 1 && (
                    <div className="hidden sm:flex flex-col items-center gap-1" aria-hidden>
                      <ArrowRight size={16} className="text-brand/70" />
                    </div>
                  )}
                </div>
              );
            })}

            {/* Add Engineer card right on canvas */}
            <button
              type="button"
              onClick={() => {
                setInsertAfterIdx(steps.length - 1);
                document.getElementById('eng-wf-palette')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              }}
              data-testid="eng-wf-add"
              className="flex w-44 min-h-[10rem] flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line2 bg-panel2/30 p-3 text-center text-xs font-medium text-muted transition-colors hover:border-brand hover:text-brand"
            >
              <span className="grid size-8 place-items-center rounded-full bg-brand-tint text-brand">
                <Plus size={16} />
              </span>
              <span>Add AI Engineer</span>
            </button>
          </div>
        </section>

        {/* Bottom 2-column Studio: Edit Selected Engineer + Add AI Engineers */}
        <div className="grid gap-5 lg:grid-cols-2">
          {/* Inspector / Edit Engineer */}
          <section className="rounded-xl border border-line bg-panel p-4 space-y-4" data-testid="eng-wf-inspector">
            <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
              <div>
                <h3 className="text-sm font-semibold">Edit selected AI Engineer</h3>
                <p className="text-xs text-muted">Customize title, role behavior, working state, instructions, and AI model.</p>
              </div>
              {selected && <Pill tone={selected.enabled ? 'ok' : 'neutral'}>{selected.enabled ? 'Working' : 'Paused'}</Pill>}
            </div>

            {!selected ? (
              <p className="text-sm text-muted">Select any engineer card above to edit it.</p>
            ) : (
              <div className="space-y-3.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Engineer step title">
                    <Input
                      value={selected.name}
                      maxLength={60}
                      onChange={(e) => updateSelected({ name: e.target.value })}
                      placeholder="e.g. Frontend Developer"
                    />
                  </Field>
                  <Field label="Workflow role">
                    <Select
                      value={selected.role}
                      onChange={(e) => {
                        const role = e.target.value as WorkflowRole;
                        updateSelected({ role });
                      }}
                    >
                      {WORKFLOW_ROLE_LIST.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>

                <Field label="Work specialty">
                  <Input
                    value={selected.specialty}
                    maxLength={140}
                    onChange={(e) => updateSelected({ specialty: e.target.value })}
                    placeholder={WORKFLOW_ROLE_DETAILS[selected.role].defaultSpecialty}
                  />
                </Field>

                {(profiles.length > 0 || templates.length > 0) && (
                  <Field label="Link company custom Engineer" optional hint="Inherit specialty persona from one of your saved AI Engineers.">
                    <Select
                      value={selected.profileId ?? ''}
                      onChange={(e) => updateSelected({ profileId: e.target.value || null })}
                    >
                      <option value="">None (use workflow role defaults)</option>
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} — {p.specialty}
                        </option>
                      ))}
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          Template: {t.name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}

                <Field label="Custom instructions for this step" optional>
                  <Textarea
                    rows={3}
                    maxLength={2000}
                    value={selected.instructions}
                    onChange={(e) => updateSelected({ instructions: e.target.value })}
                    placeholder="e.g. Enforce strict WCAG contrast, check OWASP XSS patterns, or target Tailwind utility layout..."
                  />
                </Field>

                <AiModelPicker
                  provider={selected.aiProvider ?? ''}
                  model={selected.aiModel ?? ''}
                  autoLabel="Follow the chat / workspace choice"
                  autoHint="This step uses whatever model the chat or workspace is using."
                  label="AI model for this step"
                  onChange={({ provider, model }) =>
                    updateSelected({ aiProvider: provider || null, aiModel: provider ? model || null : null })
                  }
                />

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={selected.enabled ? <Pause size={14} /> : <Play size={14} />}
                    onClick={() => handleToggle(selected.id)}
                  >
                    {selected.enabled ? 'Pause in workflow' : 'Enable in workflow'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:text-danger"
                    icon={<Trash2 size={14} />}
                    onClick={() => handleDelete(selected.id)}
                  >
                    Delete from workflow
                  </Button>
                </div>
              </div>
            )}
          </section>

          {/* Add AI Engineer Palette (Strictly AI Engineers only) */}
          <section id="eng-wf-palette" className="rounded-xl border border-line bg-panel p-4 space-y-4" data-testid="eng-wf-palette">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
              <div>
                <h3 className="text-sm font-semibold">Add AI Engineers</h3>
                <p className="text-xs text-muted">
                  Add standard roles or specialized engineers based on your company’s workflow.
                  {insertAfterIdx !== undefined ? ` Inserting after step ${insertAfterIdx + 1}.` : ''}
                </p>
              </div>
              {insertAfterIdx !== undefined && (
                <button type="button" className="text-xs text-brand hover:underline" onClick={() => setInsertAfterIdx(undefined)}>
                  Append at end instead
                </button>
              )}
            </div>

            <div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">Core AI Engineering roles</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {WORKFLOW_ROLE_LIST.map((r) => {
                  const meta = WORKFLOW_ROLE_DETAILS[r];
                  return (
                    <button
                      key={r}
                      type="button"
                      onClick={() => handleAddRole(r)}
                      data-testid={`eng-wf-add-role-${r.toLowerCase()}`}
                      className="flex items-start gap-2.5 rounded-lg border border-line bg-panel2/40 p-2.5 text-left transition-colors hover:border-brand hover:bg-brand-tint/25"
                    >
                      <StaffBadge name={r} color={meta.color} size={28} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold text-ink">+ {r}</span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11.5px] text-muted">{meta.description}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {(profiles.length > 0 || templates.length > 0) && (
              <div className="space-y-2 border-t border-line pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-faint">Add your specialist Engineers as</p>
                  <Select
                    aria-label="Specialist workflow role"
                    value={addSpecialistRole}
                    onChange={(e) => setAddSpecialistRole(e.target.value as WorkflowRole)}
                    className="w-40"
                  >
                    {WORKFLOW_ROLE_LIST.map((r) => (
                      <option key={r} value={r}>
                        Role: {r}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {profiles.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => handleAddProfile(p, true)}
                      className="flex items-start gap-2.5 rounded-lg border border-line bg-panel2/40 p-2 text-left transition-colors hover:border-brand"
                    >
                      <StaffBadge name={p.name} color={p.avatarColor} size={26} />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-ink">+ {p.name}</p>
                        <p className="truncate text-[11px] text-muted">{p.specialty}</p>
                      </div>
                    </button>
                  ))}
                  {templates.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => handleAddProfile(t, false)}
                      className="flex items-start gap-2.5 rounded-lg border border-line bg-panel2/40 p-2 text-left transition-colors hover:border-brand"
                    >
                      <StaffBadge name={t.name} color={t.avatarColor} size={26} />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-ink">+ {t.name}</p>
                        <p className="truncate text-[11px] text-muted">{t.specialty}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <Notice tone="info">
              <span className="inline-flex items-center gap-1.5 text-xs">
                <CheckCircle2 size={14} className="text-brand shrink-0" />
                Only AI Engineer roles appear here — customize fewer steps for speed, or add more specialist engineers as your company scales.
              </span>
            </Notice>
          </section>
        </div>
      </div>
    </div>
  );
}
