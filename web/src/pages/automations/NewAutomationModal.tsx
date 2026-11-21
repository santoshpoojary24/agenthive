import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CalendarClock, ChevronLeft } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction } from '../../lib/query';
import type { Automation, TemplateDef, TemplateInput } from '../../lib/types';
import { Check2, Field, Input, Loading, Notice, Select, Textarea } from '../../ui/kit';
import { Button } from '../../ui/kit';
import { Modal } from '../../ui/overlay';
import { useAgentList, useApps, useCatalog } from './hooks';
import { IdeaGallery } from './IdeaGallery';

const CHANNELS = ['instagram', 'whatsapp', 'telegram'];
/** These templates (the first ones) take their app as `connectionId`; every other app goes in `connections`. */
const LEGACY = new Set(['channel', 'instagram', 'gmail']);
const NEEDS_LABEL: Record<string, string> = { channel: 'Which app should it answer on?', instagram: 'Which Instagram account?', gmail: 'Which Gmail account?', agent: 'Which AI employee does the work?' };

export function NewAutomationModal({ open, onClose, initialTheme }: { open: boolean; onClose: () => void; initialTheme?: string }) {
  const { api, to } = useWs();
  const nav = useNavigate();
  const catalog = useCatalog();
  const apps = useApps();
  const agents = useAgentList();
  const [theme, setTheme] = useState(initialTheme || 'all');
  const [picked, setPicked] = useState<TemplateDef | null>(null);
  const [sel, setSel] = useState<Record<string, string>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [agentId, setAgentId] = useState('');
  const [approval, setApproval] = useState(false);

  useEffect(() => {
    if (open && initialTheme) setTheme(initialTheme);
  }, [open, initialTheme]);

  const names = useMemo(() => new Map((apps.data?.catalog ?? []).map((a) => [a.key, a.name])), [apps.data]);
  const connected = useMemo(() => (apps.data?.connections ?? []).filter((c) => c.status === 'connected'), [apps.data]);
  const optionsFor = (key: string) => (key === 'channel' ? connected.filter((c) => CHANNELS.includes(c.provider)) : connected.filter((c) => c.provider === key));
  const team = useMemo(() => {
    const all = agents.data?.agents ?? [];
    const staff = all.filter((a) => !a.isManager);
    return staff.length ? staff : all;
  }, [agents.data]);

  const create = useAction((body: object) => api.post<{ automation: Automation }>('/automations', body), {
    invalidate: ['/automations'],
    onSuccess: (r) => {
      close();
      nav(to(`automations/${r.automation.id}`));
    },
  });
  const close = () => {
    setPicked(null);
    setSel({});
    setValues({});
    setAgentId('');
    setApproval(false);
    onClose();
  };

  const scratch = () => create.mutate({ name: 'Untitled automation', graph: { nodes: [{ id: 'trigger', type: 'trigger.manual', name: 'Start', position: { x: 80, y: 0 }, config: { sample: '' } }], edges: [] } });

  const pick = (t: TemplateDef) => {
    const askNothing = !t.needs.length && !t.optional?.length && !t.inputs?.length && !t.approvalOption;
    if (askNothing) {
      create.mutate({ template: { key: t.key, params: {} } });
      return;
    }
    // Sensible starting answers: the first connected app for what is required; for "post somewhere" ideas, every connected place.
    const first: Record<string, string> = {};
    for (const k of t.needs) if (k !== 'agent') first[k] = optionsFor(k)[0]?.id ?? '';
    for (const k of t.optional ?? []) first[k] = t.requireOneOf?.includes(k) ? (optionsFor(k)[0]?.id ?? '') : '';
    setSel(first);
    setValues(Object.fromEntries((t.inputs ?? []).map((i) => [i.key, i.default ?? ''])));
    setApproval(t.approvalDefault ?? false);
    setAgentId('');
    setPicked(t);
  };

  const label = (k: string) => names.get(k) ?? k;
  const chosenAgent = agentId || team[0]?.id || '';
  const problems: string[] = [];
  if (picked) {
    for (const k of picked.needs) {
      if (k === 'agent') {
        if (!team.length) problems.push('Hire an AI employee first.');
      } else if (!sel[k]) problems.push(`Connect ${label(k)} first.`);
    }
    for (const i of picked.inputs ?? []) if (i.required && !values[i.key]?.trim()) problems.push(`${i.label} is needed.`);
    if (picked.requireOneOf?.length && !picked.requireOneOf.some((k) => sel[k])) problems.push('Choose at least one place to post to.');
  }

  const submit = () => {
    if (!picked) return;
    const connections: Record<string, string> = {};
    let connectionId: string | undefined;
    for (const k of [...picked.needs, ...(picked.optional ?? [])]) {
      if (k === 'agent' || !sel[k]) continue;
      if (LEGACY.has(k)) connectionId = sel[k];
      else connections[k] = sel[k]!;
    }
    create.mutate({
      template: {
        key: picked.key,
        params: {
          ...(connectionId ? { connectionId } : {}),
          ...(picked.needs.includes('agent') ? { agentId: chosenAgent } : {}),
          ...(picked.approvalOption ? { requireApproval: approval } : {}),
          ...(Object.keys(connections).length ? { connections } : {}),
          ...(picked.inputs?.length ? { inputs: Object.fromEntries(picked.inputs.map((i) => [i.key, (values[i.key] ?? '').trim()])) } : {}),
        },
      },
    });
  };

  const renderInput = (i: TemplateInput) => {
    const v = values[i.key] ?? '';
    const set = (x: string) => setValues((p) => ({ ...p, [i.key]: x }));
    return (
      <Field key={i.key} label={i.label} hint={i.help} optional={!i.required}>
        {i.type === 'textarea' ? (
          <Textarea rows={3} value={v} placeholder={i.placeholder} onChange={(e) => set(e.target.value)} />
        ) : i.type === 'select' ? (
          <Select value={v} onChange={(e) => set(e.target.value)}>
            {(i.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        ) : (
          <Input value={v} placeholder={i.placeholder} onChange={(e) => set(e.target.value)} />
        )}
      </Field>
    );
  };

  return (
    <Modal
      open={open}
      onClose={close}
      width={picked ? 'max-w-xl' : 'max-w-4xl'}
      title={picked ? picked.title : 'New automation'}
      description={picked ? undefined : 'Pick an idea to start from, or build your own on the canvas.'}
      footer={
        picked ? (
          <>
            <Button variant="ghost" icon={<ChevronLeft size={16} />} onClick={() => setPicked(null)}>
              Back
            </Button>
            <Button variant="primary" disabled={problems.length > 0} loading={create.isPending} onClick={submit}>
              Create automation
            </Button>
          </>
        ) : undefined
      }
    >
      {catalog.isLoading ? (
        <Loading />
      ) : !picked ? (
        <IdeaGallery templates={catalog.data?.templates ?? []} themes={catalog.data?.themes ?? []} apps={apps.data?.catalog ?? []} connections={apps.data?.connections ?? []} onPick={pick} onScratch={scratch} busy={create.isPending} theme={theme} setTheme={setTheme} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted">{picked.description}</p>
          {(picked.schedule || picked.steps?.length) && (
            <div className="rounded-lg border border-line bg-panel2 p-3 text-sm">
              {picked.schedule && (
                <p className="flex items-center gap-1.5 font-medium">
                  <CalendarClock size={15} aria-hidden /> {picked.schedule}
                  <span className="font-normal text-muted">(you can change this on the canvas)</span>
                </p>
              )}
              {picked.steps && (
                <ol className="mt-2 list-decimal space-y-0.5 pl-5 text-muted">
                  {picked.steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              )}
            </div>
          )}
          {picked.note && <Notice tone="info">{picked.note}</Notice>}

          {picked.needs
            .filter((k) => k !== 'agent')
            .map((k) => {
              const options = optionsFor(k);
              return (
                <Field key={k} label={NEEDS_LABEL[k] ?? `Which ${label(k)} account?`}>
                  {options.length === 0 ? (
                    <Notice tone="signal" action={<Link to={to('apps')} className="text-sm font-semibold text-brand hover:underline" onClick={close}>Connect an app</Link>}>
                      {k === 'channel' ? 'Connect Instagram, WhatsApp or Telegram first.' : `Connect ${label(k)} first.`}
                    </Notice>
                  ) : (
                    <Select value={sel[k] ?? ''} onChange={(e) => setSel((p) => ({ ...p, [k]: e.target.value }))}>
                      {options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              );
            })}
          {picked.needs.includes('agent') && (
            <Field label={NEEDS_LABEL.agent}>
              {team.length === 0 ? (
                <Notice tone="signal" action={<Link to={to('team?hire=1')} className="text-sm font-semibold text-brand hover:underline" onClick={close}>Hire an employee</Link>}>
                  You have no AI employees yet.
                </Notice>
              ) : (
                <Select value={chosenAgent} onChange={(e) => setAgentId(e.target.value)}>
                  {team.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}, {a.title}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}

          {(picked.inputs ?? []).map(renderInput)}

          {(picked.optional ?? []).map((k) => {
            const options = optionsFor(k);
            const mustPick = picked.requireOneOf?.includes(k);
            return (
              <Field key={k} label={picked.requireOneOf ? `Post to ${label(k)}` : `Also post to ${label(k)}`} optional={!picked.requireOneOf}>
                {options.length === 0 ? (
                  <Notice tone="info" action={<Link to={to('apps')} className="text-sm font-semibold text-brand hover:underline" onClick={close}>Connect {label(k)}</Link>}>
                    {label(k)} is not connected{mustPick ? '' : ', so this step is left out'}.
                  </Notice>
                ) : (
                  <Select value={sel[k] ?? ''} onChange={(e) => setSel((p) => ({ ...p, [k]: e.target.value }))}>
                    <option value="">Not here</option>
                    {options.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            );
          })}

          {picked.approvalOption && <Check2 checked={approval} onChange={setApproval} label={picked.approvalDefault ? 'Ask me to approve before anything is published or sent' : 'Ask me to approve each reply before it is sent'} />}
          {problems.length > 0 && <p className="text-sm text-muted">{problems[0]}</p>}
        </div>
      )}
    </Modal>
  );
}
