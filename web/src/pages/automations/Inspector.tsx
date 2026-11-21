import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Braces, Copy as CopyIcon, KeyRound, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useInvalidate } from '../../lib/query';
import { dateTime } from '../../lib/format';
import type { Automation, CatalogField, ConnectorAction, Issue } from '../../lib/types';
import { Button, CopyButton, Field, IconButton, Input, Notice, Pill, Select, Switch, Textarea } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import type { VarItem } from './context';
import { describeSchedule, fieldVisible, humanize, iconFor, isUnary, looksLikeCron, OPERATORS, providerOf, readSchedule, RISK_LABEL, upstreamOf, WEEKDAYS, writeSchedule, type EditorEnv, type StepInfo } from './shared';

/* ------------------------------------------------------------ variables */
export function computeVars(selectedId: string, nodes: { id: string; step: StepInfo }[], edges: { source: string; target: string }[], env: EditorEnv): VarItem[] {
  const out: VarItem[] = [];
  const byId = new Map(nodes.map((n) => [n.id, n.step]));
  const trig = nodes.find((n) => n.step.type.startsWith('trigger.'));
  if (trig && trig.id !== selectedId) {
    const c = trig.step.config;
    const add = (label: string, expr: string) => out.push({ group: 'What started it', label, expr });
    if (trig.step.type === 'trigger.app_event') {
      const p = providerOf(env, c.connectionId);
      for (const f of p?.app?.triggers.find((t) => t.key === c.event)?.fields ?? []) add(f.description || f.name, `trigger.${f.name}`);
    } else if (trig.step.type === 'trigger.webhook') {
      add('Request body', 'trigger.body');
      add('Query parameters', 'trigger.query');
      add('Headers', 'trigger.headers');
      add('HTTP method', 'trigger.method');
    } else if (trig.step.type === 'trigger.schedule') {
      add('Time it was scheduled for', 'trigger.scheduledFor');
    } else if (trig.step.type === 'trigger.call_ended') {
      add('Phone number of the customer', 'trigger.phone');
      add('Summary of the call', 'trigger.summary');
      add('Customer’s name', 'trigger.person.name');
      add('Who answered (AI employee)', 'trigger.agentName');
      add('Inbound or outbound', 'trigger.direction');
      add('How it ended (completed, missed, failed)', 'trigger.status');
      add('Length in seconds', 'trigger.durationSec');
      add('Full conversation', 'trigger.transcript');
      add('Messages left for the team', 'trigger.messages');
    } else {
      try {
        const sample = JSON.parse(String(c.sample || '{}'));
        for (const k of Object.keys(sample ?? {})) add(k, `trigger.${k}`);
      } catch {
        /* sample is not JSON yet */
      }
    }
  }
  const up = upstreamOf(selectedId, edges).filter((id) => byId.has(id) && !byId.get(id)!.type.startsWith('trigger.'));
  for (const id of up) {
    const s = byId.get(id)!;
    const g = s.name || env.defs.get(s.type)?.title || s.type;
    const add = (label: string, path: string) => out.push({ group: g, label, expr: `steps.${id}.output${path}` });
    switch (s.type) {
      case 'action.agent':
        if (s.config.mode === 'reply') {
          add('Reply text', '.json.reply');
          add('Needs a human?', '.json.escalate');
          add('Reason', '.json.reason');
        } else add('Result', '.text');
        break;
      case 'action.ai':
        if (s.config.format === 'json') for (const kv of Array.isArray(s.config.fields) ? s.config.fields : []) kv.key && add(kv.key, `.json.${kv.key}`);
        else add('Text', '.text');
        break;
      case 'action.http':
        add('Response body', '.body');
        add('Status code', '.status');
        break;
      case 'action.knowledge':
        add('Matching text', '.text');
        add('Found anything?', '.found');
        break;
      case 'logic.set':
        for (const kv of Array.isArray(s.config.values) ? s.config.values : []) kv.key && add(kv.key, `.${kv.key}`);
        break;
      case 'action.approval':
        add('Decision', '.decision');
        break;
      default:
        add('Output', '');
    }
  }
  if (up.some((id) => byId.get(id)?.type === 'logic.loop')) {
    out.push({ group: 'Loop', label: 'Current item', expr: 'item' });
    out.push({ group: 'Loop', label: 'Item number', expr: 'index' });
  }
  return out;
}

/* ------------------------------------------------- "insert data" helper */
function insertAt(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const next = el.value.slice(0, start) + text + el.value.slice(end);
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, next);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  const pos = start + text.length;
  requestAnimationFrame(() => el.setSelectionRange(pos, pos));
}

function Templatable({ children, vars }: { children: ReactNode; vars: VarItem[] }) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => {
    const m = new Map<string, VarItem[]>();
    for (const v of vars) m.set(v.group, [...(m.get(v.group) ?? []), v]);
    return [...m.entries()];
  }, [vars]);
  const pick = (expr: string) => {
    const el = last.current && box.current?.contains(last.current) ? last.current : box.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('textarea, input:not([type="number"]):not([type="checkbox"])');
    if (el) insertAt(el, `{{ ${expr} }}`);
  };
  return (
    <div
      ref={box}
      onFocusCapture={(e) => {
        const t = e.target;
        if ((t instanceof HTMLInputElement && t.type === 'text') || t instanceof HTMLTextAreaElement) last.current = t;
      }}
    >
      {children}
      {vars.length > 0 && (
        <div className="mt-1">
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-brand hover:underline">
            <Braces size={13} /> Insert data
          </button>
          {open && (
            <div className="mt-1.5 max-h-44 space-y-2 overflow-y-auto rounded-md border border-line bg-panel2 p-2">
              {groups.map(([g, items]) => (
                <div key={g}>
                  <div className="mb-1 text-xs text-faint">{g}</div>
                  <div className="flex flex-wrap gap-1">
                    {items.map((v) => (
                      <button key={v.expr} type="button" title={`{{ ${v.expr} }}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(v.expr)} className="rounded-full border border-line2 bg-panel px-2 py-0.5 text-[12.5px] hover:border-brand hover:text-brand">
                        {v.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------- fields */
interface FieldCtx {
  nodeId: string;
  step: StepInfo;
  env: EditorEnv;
  vars: VarItem[];
  automation?: Automation;
  nodeSaved: boolean;
  config: Record<string, any>;
  patch: (p: Record<string, any>) => void;
  removeCase: (i: number) => void;
}
const Label = ({ f, id }: { f: CatalogField; id?: string }) => (
  <span id={id}>
    {f.label}
    {f.required && <span className="text-danger" aria-hidden> *</span>}
  </span>
);

function GroupBox({ f, children }: { f: CatalogField; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <div className="mb-1 text-[13px] font-medium">
        <Label f={f} id={id} />
      </div>
      {children}
      {f.help && <div className="mt-1 text-[13px] text-muted">{f.help}</div>}
    </div>
  );
}

function KeyValue({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const rows: { key: string; value: string }[] = Array.isArray(ctx.config[f.key]) ? ctx.config[f.key] : [];
  const set = (next: typeof rows) => ctx.patch({ [f.key]: next });
  return (
    <GroupBox f={f}>
      <Templatable vars={ctx.vars}>
        <div className="space-y-1.5">
          {rows.map((r, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <Input aria-label={`${f.label}: name ${i + 1}`} placeholder="Name" value={r.key} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} className="w-2/5" />
              <Input aria-label={`${f.label}: value ${i + 1}`} placeholder="Value" value={r.value} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              <IconButton label="Remove row" onClick={() => set(rows.filter((_, j) => j !== i))}>
                <X size={16} />
              </IconButton>
            </div>
          ))}
        </div>
      </Templatable>
      <Button size="sm" variant="ghost" className="mt-1.5" icon={<Plus size={14} />} onClick={() => set([...rows, { key: '', value: '' }])}>
        Add row
      </Button>
    </GroupBox>
  );
}

function Conditions({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const rows: { left: string; op: string; right?: string }[] = Array.isArray(ctx.config.conditions) ? ctx.config.conditions : [];
  const set = (next: typeof rows) => ctx.patch({ conditions: next });
  return (
    <GroupBox f={f}>
      <Templatable vars={ctx.vars}>
        <div className="space-y-2">
          {rows.map((r, i) => (
            <div key={i} className="space-y-1.5 rounded-md border border-line bg-panel2 p-2">
              <Input aria-label={`Condition ${i + 1}: value to check`} placeholder="{{ trigger.text }}" value={r.left} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, left: e.target.value } : x)))} />
              <div className="flex items-start gap-1.5">
                <Select aria-label={`Condition ${i + 1}: comparison`} value={r.op} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, op: e.target.value } : x)))}>
                  {OPERATORS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
                <IconButton label="Remove condition" onClick={() => set(rows.filter((_, j) => j !== i))} disabled={rows.length <= 1}>
                  <X size={16} />
                </IconButton>
              </div>
              {!isUnary(r.op) && <Input aria-label={`Condition ${i + 1}: compare with`} placeholder="Value to compare with" value={r.right ?? ''} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, right: e.target.value } : x)))} />}
            </div>
          ))}
        </div>
      </Templatable>
      <Button size="sm" variant="ghost" className="mt-1.5" icon={<Plus size={14} />} onClick={() => set([...rows, { left: '', op: 'equals', right: '' }])}>
        Add condition
      </Button>
    </GroupBox>
  );
}

function Cases({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const rows: { label: string; op: string; value: string }[] = Array.isArray(ctx.config.cases) ? ctx.config.cases : [];
  const set = (next: typeof rows) => ctx.patch({ cases: next });
  return (
    <GroupBox f={f}>
      <p className="mb-1.5 text-[13px] text-muted">The first path that matches is taken. If none match, the “Otherwise” path is used.</p>
      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={i} className="space-y-1.5 rounded-md border border-line bg-panel2 p-2">
            <div className="flex items-start gap-1.5">
              <Input aria-label={`Path ${i + 1}: name`} placeholder="Path name" value={r.label} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
              <IconButton label="Remove path" onClick={() => ctx.removeCase(i)} disabled={rows.length <= 1}>
                <X size={16} />
              </IconButton>
            </div>
            <div className="flex gap-1.5">
              <Select aria-label={`Path ${i + 1}: comparison`} value={r.op || 'equals'} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, op: e.target.value } : x)))}>
                {OPERATORS.filter((o) => !o.unary).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
              <Input aria-label={`Path ${i + 1}: value`} placeholder="Value" value={r.value} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
            </div>
          </div>
        ))}
      </div>
      <Button size="sm" variant="ghost" className="mt-1.5" icon={<Plus size={14} />} onClick={() => set([...rows, { label: `Path ${rows.length + 1}`, op: 'equals', value: '' }])}>
        Add path
      </Button>
    </GroupBox>
  );
}

const TIMEZONES = (() => {
  try {
    return (Intl as any).supportedValuesOf('timeZone') as string[];
  } catch {
    return [] as string[];
  }
})();

function Schedule({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const { ws } = useWs();
  const v = readSchedule(ctx.config);
  const tz = String(ctx.config.timezone ?? '');
  const [unit, setUnit] = useState<'minutes' | 'hours' | 'days'>(() => (v.everyMinutes % 1440 === 0 ? 'days' : v.everyMinutes % 60 === 0 ? 'hours' : 'minutes'));
  const factor = unit === 'days' ? 1440 : unit === 'hours' ? 60 : 1;
  const put = (p: Partial<typeof v>) => ctx.patch(writeSchedule({ ...v, ...p }, tz));
  const saved = ctx.automation?.status === 'active' && ctx.nodeSaved && ctx.automation.nextRunAt;
  return (
    <GroupBox f={f}>
      <div className="space-y-2.5">
        <Select aria-label="How often" value={v.kind} onChange={(e) => put({ kind: e.target.value as typeof v.kind })}>
          <option value="interval">Every few minutes, hours or days</option>
          <option value="daily">Every day at a set time</option>
          <option value="weekly">On certain days of the week</option>
          <option value="custom">Custom schedule (advanced)</option>
        </Select>
        {v.kind === 'interval' && (
          <div className="flex gap-1.5">
            <Input type="number" min={1} aria-label="Repeat every" value={Math.max(1, Math.round(v.everyMinutes / factor))} onChange={(e) => put({ everyMinutes: Math.max(1, Number(e.target.value) || 1) * factor })} className="w-24" />
            <Select aria-label="Unit" value={unit} onChange={(e) => {
              const u = e.target.value as typeof unit;
              const nf = u === 'days' ? 1440 : u === 'hours' ? 60 : 1;
              setUnit(u);
              put({ everyMinutes: Math.max(1, Math.round(v.everyMinutes / factor)) * nf });
            }}>
              <option value="minutes">minutes</option>
              <option value="hours">hours</option>
              <option value="days">days</option>
            </Select>
          </div>
        )}
        {(v.kind === 'daily' || v.kind === 'weekly') && <Input type="time" aria-label="Time of day" value={v.time} onChange={(e) => put({ time: e.target.value || '09:00' })} className="w-36" />}
        {v.kind === 'weekly' && (
          <div className="flex flex-wrap gap-1" role="group" aria-label="Days of the week">
            {WEEKDAYS.map((d) => {
              const on = v.days.includes(d.n);
              return (
                <button key={d.n} type="button" aria-pressed={on} onClick={() => put({ days: on ? v.days.filter((x) => x !== d.n) : [...v.days, d.n] })} className={`h-8 rounded-md border px-2.5 text-[13px] font-medium ${on ? 'border-brand bg-brand-tint text-brand' : 'border-line2 bg-panel text-muted hover:text-text'}`}>
                  {d.label}
                </button>
              );
            })}
          </div>
        )}
        {v.kind === 'custom' && (
          <Field label="Cron expression" hint="Five parts: minute, hour, day of month, month, day of week. For example 0 9 * * 1 is every Monday at 9:00." error={v.cron && !looksLikeCron(v.cron) ? 'This needs five parts separated by spaces.' : undefined}>
            <Input value={v.cron} onChange={(e) => put({ cron: e.target.value })} placeholder="0 9 * * *" spellCheck={false} />
          </Field>
        )}
        <Field label="Time zone">
          <Select value={tz} onChange={(e) => ctx.patch(writeSchedule(v, e.target.value))}>
            <option value="">Workspace time zone ({ws.timezone})</option>
            {TIMEZONES.map((z) => (
              <option key={z}>{z}</option>
            ))}
          </Select>
        </Field>
        <p className="text-[13px] text-muted">
          {describeSchedule(ctx.config)}.{saved ? ` Next run: ${dateTime(saved)}.` : ''}
        </p>
      </div>
    </GroupBox>
  );
}

function ConnectionPicker({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const { to } = useWs();
  const { env, step } = ctx;
  const options = env.connections.filter((c) => {
    const app = env.apps.find((a) => a.key === c.provider);
    return c.status === 'connected' && (step.type === 'trigger.app_event' ? !!app?.triggers.length : !!app?.actions.length);
  });
  const cur = String(ctx.config.connectionId ?? '');
  const change = (id: string) => {
    const p = providerOf(env, id);
    ctx.patch(step.type === 'trigger.app_event' ? { connectionId: id, event: p?.app?.triggers[0]?.key ?? '' } : { connectionId: id, action: '', params: {} });
  };
  return (
    <Field label={<Label f={f} />} hint={f.help}>
      <Select value={cur} onChange={(e) => change(e.target.value)} required={f.required}>
        <option value="">Choose an app…</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
        {cur && !options.some((c) => c.id === cur) && <option value={cur}>(app no longer available)</option>}
      </Select>
      {options.length === 0 && (
        <span className="mt-1 block text-[13px] text-muted">
          No connected apps yet. <Link to={to('apps')} className="font-medium text-brand hover:underline">Connect one</Link>
        </span>
      )}
    </Field>
  );
}

function EventPicker({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const p = providerOf(ctx.env, ctx.config.connectionId);
  const triggers = p?.app?.triggers ?? [];
  const cur = triggers.find((t) => t.key === ctx.config.event);
  return (
    <Field label={<Label f={f} />} hint={cur?.description ?? (p ? undefined : 'Choose an app first.')}>
      <Select value={String(ctx.config.event ?? '')} disabled={!p} onChange={(e) => ctx.patch({ event: e.target.value })}>
        {triggers.map((t) => (
          <option key={t.key} value={t.key}>
            {t.title}
          </option>
        ))}
        {!p && <option value="">—</option>}
      </Select>
    </Field>
  );
}

function ActionPicker({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const p = providerOf(ctx.env, ctx.config.connectionId);
  const actions = p?.app?.actions ?? [];
  const cur = actions.find((a) => a.key === ctx.config.action);
  const order = ['read', 'write', 'external', 'destructive'];
  return (
    <Field label={<Label f={f} />} hint={cur ? cur.description : p ? undefined : 'Choose an app first.'}>
      <Select value={String(ctx.config.action ?? '')} disabled={!p} onChange={(e) => ctx.patch({ action: e.target.value, params: {} })}>
        <option value="">Choose what to do…</option>
        {order.map((risk) => {
          const list = actions.filter((a) => a.risk === risk);
          return list.length ? (
            <optgroup key={risk} label={RISK_LABEL[risk] ?? risk}>
              {list.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.title}
                </option>
              ))}
            </optgroup>
          ) : null;
        })}
      </Select>
      {cur && (
        <span className="mt-1.5 block">
          <Pill tone={cur.risk === 'read' ? 'ok' : cur.risk === 'external' ? 'signal' : 'danger'}>{RISK_LABEL[cur.risk] ?? cur.risk}</Pill>
        </span>
      )}
    </Field>
  );
}

function Params({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const p = providerOf(ctx.env, ctx.config.connectionId);
  const act: ConnectorAction | undefined = p?.app?.actions.find((a) => a.key === ctx.config.action);
  const params: Record<string, any> = ctx.config.params && typeof ctx.config.params === 'object' ? ctx.config.params : {};
  if (!act) return null;
  const entries = Object.entries(act.params.properties ?? {});
  if (!entries.length) return <p className="text-[13px] text-muted">This action needs no details.</p>;
  const set = (key: string, value: unknown) => ctx.patch({ params: { ...params, [key]: value } });
  return (
    <GroupBox f={{ ...f, label: 'Details' }}>
      <Templatable vars={ctx.vars}>
        <div className="space-y-3">
          {entries.map(([key, prop]) => {
            const req = act.params.required?.includes(key);
            const label = (
              <>
                {humanize(key)}
                {req && <span className="text-danger" aria-hidden> *</span>}
              </>
            );
            const cur = params[key];
            if (prop.type === 'boolean')
              return (
                <div key={key} className="flex items-center justify-between gap-3">
                  <span className="text-[13px] font-medium">{label}</span>
                  <Switch checked={cur === true || cur === 'true'} onChange={(v) => set(key, v)} label={humanize(key)} />
                </div>
              );
            if (prop.enum)
              return (
                <Field key={key} label={label} hint={prop.description}>
                  <Select value={String(cur ?? '')} onChange={(e) => set(key, e.target.value)}>
                    <option value="">Choose…</option>
                    {prop.enum.map((o) => (
                      <option key={o}>{o}</option>
                    ))}
                  </Select>
                </Field>
              );
            if (prop.type === 'array' || prop.type === 'object')
              return (
                <Field key={key} label={label} hint={prop.description ?? 'JSON'}>
                  <Textarea rows={3} spellCheck={false} value={typeof cur === 'string' ? cur : cur === undefined ? '' : JSON.stringify(cur, null, 2)} onChange={(e) => set(key, e.target.value)} />
                </Field>
              );
            const long = /text|body|message|caption|content|description|instructions/i.test(key);
            return (
              <Field key={key} label={label} hint={prop.description}>
                {long ? <Textarea rows={3} value={String(cur ?? '')} onChange={(e) => set(key, e.target.value)} /> : <Input value={String(cur ?? '')} onChange={(e) => set(key, prop.type === 'integer' || prop.type === 'number' ? (e.target.value !== '' && !Number.isNaN(Number(e.target.value)) ? Number(e.target.value) : e.target.value) : e.target.value)} />}
              </Field>
            );
          })}
        </div>
      </Templatable>
    </GroupBox>
  );
}

function FieldRenderer({ f, ctx }: { f: CatalogField; ctx: FieldCtx }) {
  const val = ctx.config[f.key] ?? f.default ?? '';
  const set = (v: unknown) => ctx.patch({ [f.key]: v });
  switch (f.type) {
    case 'text':
      return (
        <Templatable vars={ctx.vars}>
          <Field label={<Label f={f} />} hint={f.help}>
            <Input value={String(val)} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} required={f.required} />
          </Field>
        </Templatable>
      );
    case 'textarea':
      return (
        <Templatable vars={ctx.vars}>
          <Field label={<Label f={f} />} hint={f.help}>
            <Textarea rows={4} value={String(val)} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} required={f.required} />
          </Field>
        </Templatable>
      );
    case 'number':
      return (
        <Field label={<Label f={f} />} hint={f.help}>
          <Input type={typeof val === 'number' || val === '' ? 'number' : 'text'} min={0} value={String(val)} onChange={(e) => set(e.target.value === '' ? '' : Number.isNaN(Number(e.target.value)) ? e.target.value : Number(e.target.value))} />
        </Field>
      );
    case 'boolean':
      return (
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[13px] font-medium">{f.label}</div>
            {f.help && <div className="text-[13px] text-muted">{f.help}</div>}
          </div>
          <Switch checked={ctx.config[f.key] === true || (ctx.config[f.key] === undefined && f.default === true)} onChange={set} label={f.label} />
        </div>
      );
    case 'select':
      return (
        <Field label={<Label f={f} />} hint={f.help}>
          <Select value={String(val)} onChange={(e) => set(e.target.value)}>
            {(f.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      );
    case 'json': {
      const text = String(ctx.config[f.key] ?? '');
      let bad = false;
      if (text.trim()) {
        try {
          JSON.parse(text);
        } catch {
          bad = true;
        }
      }
      return (
        <Field label={<Label f={f} />} hint={f.help} error={bad ? 'This is not valid JSON yet.' : undefined}>
          <Textarea rows={4} spellCheck={false} className="font-mono text-[13px]" value={text} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} />
        </Field>
      );
    }
    case 'keyvalue':
      return <KeyValue f={f} ctx={ctx} />;
    case 'conditions':
      return <Conditions f={f} ctx={ctx} />;
    case 'cases':
      return <Cases f={f} ctx={ctx} />;
    case 'schedule':
      return <Schedule f={f} ctx={ctx} />;
    case 'connection':
      return <ConnectionPicker f={f} ctx={ctx} />;
    case 'event':
      return <EventPicker f={f} ctx={ctx} />;
    case 'action':
      return <ActionPicker f={f} ctx={ctx} />;
    case 'params':
      return <Params f={f} ctx={ctx} />;
    case 'agent': {
      const agents = ctx.env.agents;
      const cur = String(ctx.config[f.key] ?? '');
      return (
        <Field label={<Label f={f} />} hint={f.help}>
          <Select value={cur} onChange={(e) => set(e.target.value)} required={f.required}>
            <option value="">{f.required ? 'Choose an employee…' : 'No one in particular'}</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}, {a.title}
              </option>
            ))}
            {cur && !agents.some((a) => a.id === cur) && <option value={cur}>(employee no longer exists)</option>}
          </Select>
        </Field>
      );
    }
  }
  return null;
}

/* -------------------------------------------------------------- webhook */
function WebhookPanel({ automation }: { automation?: Automation }) {
  const { api } = useWs();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [secret, setSecret] = useState<string | null>(null);
  const id = automation?.id;
  const setSec = useAction((enabled: boolean) => api.post<{ secret: string | null }>(`/automations/${id}/webhook/secret`, { enabled }), {
    onSuccess: (r, enabled) => {
      setSecret(enabled ? r.secret : null);
      void invalidate(`/automations/${id}`);
    },
    success: (_r, enabled) => (enabled ? 'Secret turned on.' : 'Secret turned off.'),
  });
  const rotate = useAction(() => api.post(`/automations/${id}/webhook/rotate`), { invalidate: [`/automations/${id}`], success: 'New URL created. The old one stopped working.', onSuccess: () => setSecret(null) });
  const hook = automation?.triggerType === 'trigger.webhook' ? automation.webhook : null;
  if (!hook)
    return (
      <Notice tone="info" title="Your webhook URL">
        Save this automation with a Webhook start to get its URL. It only works while the automation is on.
      </Notice>
    );
  if (!hook.url)
    return (
      <Notice tone="info" title="Webhook address hidden">
        The address works like a key, so only people who can run automations see it. Ask a teammate with more access.
      </Notice>
    );
  const curl = `curl -X POST '${hook.url}' \\\n  -H 'Content-Type: application/json' \\${hook.requiresSecret ? "\n  -H 'x-agenthive-secret: YOUR_SECRET' \\" : ''}\n  -d '{"name":"Asha","order":"A-102"}'`;
  return (
    <div className="space-y-3 rounded-lg border border-line bg-panel2 p-3">
      <Field label="Webhook URL" hint="Anything that can send an HTTP request can start this automation. It only works while the automation is on.">
        <div className="flex gap-1.5">
          <Input readOnly value={hook.url} onFocus={(e) => e.currentTarget.select()} className="font-mono text-[12.5px]" />
          <CopyButton text={hook.url} size="md" />
        </div>
      </Field>
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium">Require a secret</div>
          <div className="text-[13px] text-muted">Callers must send it as x-agenthive-secret or a Bearer token.</div>
        </div>
        <Switch
          checked={hook.requiresSecret}
          label="Require a secret"
          disabled={setSec.isPending}
          onChange={async (v) => {
            if (!v && !(await confirm({ title: 'Turn off the secret?', body: 'Anyone with the URL will be able to start this automation.', confirm: 'Turn off', danger: true }))) return;
            setSec.mutate(v);
          }}
        />
      </div>
      {secret && (
        <Notice tone="signal" title="Copy your secret now">
          It is shown only once. <code className="break-all">{secret}</code>
          <div className="mt-2">
            <CopyButton text={secret} label="Copy secret" />
          </div>
        </Notice>
      )}
      <details>
        <summary className="cursor-pointer text-[13px] font-medium text-brand">Example request</summary>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre rounded-md bg-panel p-2.5 text-xs">{curl}</pre>
        <div className="mt-1.5">
          <CopyButton text={curl} label="Copy example" />
        </div>
      </details>
      <Button
        size="sm"
        icon={<RefreshCw size={14} />}
        loading={rotate.isPending}
        onClick={async () => {
          if (await confirm({ title: 'Create a new URL?', body: 'The current URL stops working immediately. Update anything that calls it.', confirm: 'Create new URL', danger: true })) rotate.mutate();
        }}
      >
        Create a new URL
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------- inspector */
export interface InspectorProps {
  nodeId: string;
  step: StepInfo;
  env: EditorEnv;
  vars: VarItem[];
  automation?: Automation;
  nodeSaved: boolean;
  issues: Issue[];
  readOnly: boolean;
  onPatch: (patch: Partial<StepInfo>) => void;
  onConfig: (patch: Record<string, any>) => void;
  onRemoveCase: (index: number) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}
export function Inspector(p: InspectorProps) {
  const def = p.env.defs.get(p.step.type);
  const Icon = iconFor(def?.icon);
  const ctx: FieldCtx = { nodeId: p.nodeId, step: p.step, env: p.env, vars: p.vars, automation: p.automation, nodeSaved: p.nodeSaved, config: p.step.config, patch: p.onConfig, removeCase: p.onRemoveCase };
  const isTrigger = p.step.type.startsWith('trigger.');
  return (
    <fieldset disabled={p.readOnly} className="m-0 min-w-0 space-y-4 border-0 p-0">
      <legend className="sr-only">Step settings</legend>
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-[10px]" style={{ background: `${def?.color ?? '#64748b'}24`, color: def?.color }}>
          <Icon size={20} />
        </span>
        <div className="min-w-0">
          <h3 className="font-display text-lg font-semibold leading-tight">{def?.title ?? p.step.type}</h3>
          <p className="text-[13px] text-muted">{def?.description}</p>
        </div>
      </div>
      {p.issues.length > 0 && (
        <Notice tone="signal" title="Needs attention">
          <ul className="list-disc pl-4">
            {p.issues.map((i, k) => (
              <li key={k}>{i.message}</li>
            ))}
          </ul>
        </Notice>
      )}
      <Field label="Step name" hint="Shown on the canvas and in run history.">
        <Input value={p.step.name} onChange={(e) => p.onPatch({ name: e.target.value })} maxLength={80} />
      </Field>
      {(def?.fields ?? []).filter((f) => fieldVisible(f, p.step.config, p.step.type)).map((f) => (
        <FieldRenderer key={f.key} f={f} ctx={ctx} />
      ))}
      {p.step.type === 'trigger.webhook' && <WebhookPanel automation={p.automation} />}
      {def?.category === 'action' && (
        <details className="rounded-lg border border-line">
          <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">Advanced</summary>
          <div className="space-y-3 border-t border-line p-3">
            <Field label="If this step fails">
              <Select value={p.step.onError === 'continue' ? 'continue' : 'stop'} onChange={(e) => p.onPatch({ onError: e.target.value as 'stop' | 'continue' })}>
                <option value="stop">Stop the run and mark it as failed</option>
                <option value="continue">Carry on with the next steps</option>
              </Select>
            </Field>
            <Field label="Try again automatically" hint="Only temporary problems are retried, never permanent errors like “not found”.">
              <Select value={String(p.step.retries ?? 0)} onChange={(e) => p.onPatch({ retries: Number(e.target.value) })}>
                <option value="0">Do not retry</option>
                <option value="1">Up to 1 more time</option>
                <option value="2">Up to 2 more times</option>
                <option value="3">Up to 3 more times</option>
              </Select>
            </Field>
          </div>
        </details>
      )}
      <div className="flex flex-wrap gap-2 border-t border-line pt-4">
        {!isTrigger && (
          <Button size="sm" icon={<CopyIcon size={14} />} onClick={p.onDuplicate}>
            Duplicate step
          </Button>
        )}
        <Button size="sm" variant="ghost" className="text-danger hover:text-danger" icon={<Trash2 size={14} />} onClick={p.onRemove}>
          Remove step
        </Button>
      </div>
    </fieldset>
  );
}

/* ------------------------------------------------- automation settings */
export function AutomationSettings({ description, onDescription, issues, nameOf, onSelect, readOnly }: { description: string; onDescription: (v: string) => void; issues: Issue[]; nameOf: (id: string) => string | undefined; onSelect: (id: string) => void; readOnly: boolean }) {
  return (
    <div className="space-y-5">
      <div>
        <h3 className="font-display text-lg font-semibold">Automation settings</h3>
        <p className="mt-0.5 text-[13px] text-muted">Select a step on the canvas to edit it. Add steps from the left, then drag from one step’s bottom dot to the next.</p>
      </div>
      <Field label="Description" hint="A note for your team about what this does." optional>
        <Textarea rows={3} value={description} disabled={readOnly} onChange={(e) => onDescription(e.target.value)} maxLength={1000} />
      </Field>
      <div>
        <h4 className="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium">
          <KeyRound size={14} className="text-faint" /> Checks
        </h4>
        {issues.length === 0 ? (
          <p className="text-[13px] text-ok">Everything looks good. Run a test to be sure.</p>
        ) : (
          <ul className="space-y-1.5">
            {issues.map((i, k) => (
              <li key={k} className="text-[13px]">
                {i.nodeId && nameOf(i.nodeId) ? (
                  <button className="text-left" onClick={() => onSelect(i.nodeId!)}>
                    <strong className="text-brand hover:underline">{nameOf(i.nodeId)}</strong>: {i.message}
                  </button>
                ) : (
                  i.message
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
