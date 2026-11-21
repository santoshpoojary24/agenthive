import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { applyEdgeChanges, applyNodeChanges, Background, BackgroundVariant, Controls, MarkerType, MiniMap, ReactFlow, ReactFlowProvider, useReactFlow, type Connection as FlowConnection, type Edge, type EdgeChange, type Node, type NodeChange } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import clsx from 'clsx';
import { ArrowLeft, FlaskConical, LayoutGrid, Play, Plus, Save, Search, Sparkles, X } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useInvalidate, useWQuery } from '../lib/query';
import type { Automation, CatalogNode, GEdge, GNode, Graph } from '../lib/types';
import { Button, Empty, ErrorState, IconButton, Input, Loading, Pill, Switch, Tabs } from '../ui/kit';
import { StatusPill } from '../ui/badge';
import { Sheet, useConfirm } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { FlowNode } from './automations/FlowNode';
import { FlowContext } from './automations/context';
import { AutomationSettings, computeVars, Inspector } from './automations/Inspector';
import { IssuesModal } from './automations/IssuesModal';
import { RunDetailView, RunsTab, runStatusMap, useRun } from './automations/RunPanel';
import { useEditorEnv, useSetStatus } from './automations/hooks';
import { checkGraph, handlesFor, iconFor, rid, stripGraph, tidyLayout, wouldCycle, type StepInfo } from './automations/shared';
import './automations/flow.css';
import { ArtFlow } from '../ui/art';

type FlowN = Node<{ step: StepInfo }, 'step'>;
const nodeTypes = { step: FlowNode };

/* ------------------------------------------------------------ conversion */
function toFlow(graph: Graph, env: ReturnType<typeof useEditorEnv>['env'], selectedId?: string): { nodes: FlowN[]; edges: Edge[] } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const nodes: FlowN[] = graph.nodes.map((n) => ({
    id: n.id,
    type: 'step',
    position: n.position ?? { x: 0, y: 0 },
    deletable: !n.type.startsWith('trigger.'),
    selected: n.id === selectedId,
    data: { step: { type: n.type, name: n.name, config: n.config ?? {}, onError: n.onError, retries: n.retries } },
  }));
  const edges: Edge[] = graph.edges.map((e) => {
    const src = byId.get(e.source);
    const first = src ? handlesFor(src.type, src.config ?? {}, env.defs.get(src.type))[0]?.id : undefined;
    return { id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? first ?? 'out', targetHandle: 'in' };
  });
  return { nodes, edges };
}
const fromFlow = (nodes: FlowN[], edges: Edge[]): Graph =>
  stripGraph(
    nodes.map<GNode>((n) => ({ id: n.id, type: n.data.step.type, name: n.data.step.name, position: n.position, config: n.data.step.config, onError: n.data.step.onError, retries: n.data.step.retries })),
    edges.map<GEdge>((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? undefined })),
  );

function useMediaQuery(query: string): boolean {
  const [m, setM] = useState(() => (typeof window === 'undefined' ? true : window.matchMedia(query).matches));
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return m;
}

/* --------------------------------------------------------------- palette */
const GROUPS: { key: CatalogNode['category']; title: string; hint: string }[] = [
  { key: 'trigger', title: 'Start when…', hint: 'What kicks things off' },
  { key: 'logic', title: 'Decide and shape', hint: 'Branches, waits and loops' },
  { key: 'action', title: 'Then do…', hint: 'Get the work done' },
];

function Palette({ defs, onAdd, disabled }: { defs: CatalogNode[]; onAdd: (type: string) => void; disabled: boolean }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const match = (d: CatalogNode) => !q || `${d.title} ${d.description}`.toLowerCase().includes(q);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="p-3 pb-2">
        <div className="relative">
          <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <Input aria-label="Search steps" placeholder="Search steps" className="pl-8" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 pb-4">
        {GROUPS.map((g) => {
          const items = defs.filter((d) => d.category === g.key && match(d));
          if (!items.length) return null;
          return (
            <section key={g.key} aria-label={g.title}>
              <h3 className="px-1 text-[11.5px] font-semibold uppercase tracking-wide text-faint">{g.title}</h3>
              <ul className="mt-1.5 space-y-1">
                {items.map((d) => {
                  const Icon = iconFor(d.icon);
                  return (
                    <li key={d.type}>
                      <button
                        type="button"
                        disabled={disabled}
                        draggable={!disabled}
                        onDragStart={(e: DragEvent) => {
                          e.dataTransfer.setData('application/x-ah-step', d.type);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onClick={() => onAdd(d.type)}
                        className="row-hover flex w-full items-start gap-2.5 rounded-lg border border-transparent p-2 text-left hover:border-line disabled:cursor-not-allowed disabled:opacity-50"
                        data-testid={`add-${d.type}`}
                      >
                        <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md" style={{ background: `${d.color}24`, color: d.color }}>
                          <Icon size={14} />
                        </span>
                        <span className="min-w-0">
                          <span className="block text-[13.5px] font-medium leading-tight">{d.title}</span>
                          <span className="mt-0.5 line-clamp-2 block text-xs leading-snug text-muted">{d.description}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {!defs.some(match) && <p className="px-1 text-sm text-muted">Nothing matches “{query}”.</p>}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- editor */
function Editor() {
  const { id = '' } = useParams();
  const { api, to, can } = useWs();
  const nav = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const rf = useReactFlow<FlowN, Edge>();
  const [sp, setSp] = useSearchParams();
  const wide = useMediaQuery('(min-width: 1024px)');
  const readOnly = !can('admin');

  const q = useWQuery<{ automation: Automation }>(`/automations/${id}`);
  const { env, loading: envLoading } = useEditorEnv();
  const automation = q.data?.automation;

  const [nodes, setNodes] = useState<FlowN[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [dirty, setDirty] = useState(false);
  const [loadedKey, setLoadedKey] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [problems, setProblems] = useState<{ issues: { nodeId?: string; message: string }[]; title?: string } | null>(null);
  const [dockRunId, setDockRunId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const tab: 'canvas' | 'runs' = sp.get('run') || sp.get('tab') === 'runs' ? 'runs' : 'canvas';
  const selectedRunParam = sp.get('run');
  const setTab = (t: 'canvas' | 'runs') => {
    const n = new URLSearchParams(sp);
    n.delete('run');
    if (t === 'runs') n.set('tab', 'runs');
    else n.delete('tab');
    setSp(n, { replace: true });
  };

  /* load (or reload when someone else changed it and we have no edits) */
  useEffect(() => {
    if (!automation || envLoading) return;
    const key = `${automation.id}:${automation.updatedAt}`;
    if (key === loadedKey || (dirty && loadedKey)) return;
    const sel = nodes.find((n) => n.selected)?.id;
    const f = toFlow(automation.graph, env, sel);
    setNodes(f.nodes);
    setEdges(f.edges);
    setName(automation.name);
    setDescription(automation.description ?? '');
    setDirty(false);
    setLoadedKey(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [automation, envLoading, loadedKey, dirty]);

  /* leaving with unsaved work */
  useEffect(() => {
    if (!dirty) return;
    const on = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', on);
    return () => window.removeEventListener('beforeunload', on);
  }, [dirty]);

  const graph = useMemo(() => fromFlow(nodes, edges), [nodes, edges]);
  const issues = useMemo(() => (loadedKey ? checkGraph(graph, env) : []), [graph, env, loadedKey]);
  const issuesByNode = useMemo(() => {
    const m = new Map<string, typeof issues>();
    for (const i of issues) if (i.nodeId) m.set(i.nodeId, [...(m.get(i.nodeId) ?? []), i]);
    return m;
  }, [issues]);

  const selected = useMemo(() => {
    const s = nodes.filter((n) => n.selected);
    return s.length === 1 ? s[0]! : undefined;
  }, [nodes]);
  const nameOf = useCallback((nid: string) => nodes.find((n) => n.id === nid)?.data.step.name, [nodes]);

  const dockRun = useRun(dockRunId);
  const runStatus = useMemo(() => runStatusMap(dockRun.data?.run), [dockRun.data]);

  /* edges get a label when their source has several outputs */
  const viewEdges = useMemo<Edge[]>(
    () =>
      edges.map((e) => {
        const src = nodes.find((n) => n.id === e.source);
        if (!src) return e;
        const hs = handlesFor(src.data.step.type, src.data.step.config, env.defs.get(src.data.step.type));
        const label = hs.length > 1 ? hs.find((h) => h.id === e.sourceHandle)?.label : undefined;
        return { ...e, type: 'smoothstep', label, markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 } };
      }),
    [edges, nodes, env.defs],
  );

  const ctxValue = useMemo(() => ({ env, issuesByNode, runStatus, readOnly }), [env, issuesByNode, runStatus, readOnly]);

  /* ------------------------------------------------------------ mutations */
  const touch = () => setDirty(true);

  const onNodesChange = useCallback(
    (changes: NodeChange<FlowN>[]) => {
      const allowed = readOnly ? changes.filter((c) => c.type === 'select' || c.type === 'dimensions') : changes;
      if (!allowed.length) return;
      setNodes((ns) => applyNodeChanges(allowed, ns));
      if (allowed.some((c) => (c.type === 'position' && c.position) || c.type === 'remove')) setDirty(true);
      if (allowed.some((c) => c.type === 'remove')) {
        const gone = new Set(allowed.filter((c) => c.type === 'remove').map((c) => (c as { id: string }).id));
        setEdges((es) => es.filter((e) => !gone.has(e.source) && !gone.has(e.target)));
      }
    },
    [readOnly],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      const allowed = readOnly ? changes.filter((c) => c.type === 'select') : changes;
      if (!allowed.length) return;
      setEdges((es) => applyEdgeChanges(allowed, es));
      if (allowed.some((c) => c.type === 'remove')) setDirty(true);
    },
    [readOnly],
  );
  const onConnect = useCallback(
    (c: FlowConnection) => {
      if (readOnly || !c.source || !c.target || c.source === c.target) return;
      const handle = c.sourceHandle ?? 'out';
      if (edges.some((e) => e.source === c.source && e.target === c.target && (e.sourceHandle ?? 'out') === handle)) return;
      if (wouldCycle(edges, c.source, c.target)) {
        toast.show('That would send the automation back on itself. To repeat work, use a Loop step.', 'error');
        return;
      }
      setEdges((es) => [...es, { id: rid('e'), source: c.source!, target: c.target!, sourceHandle: handle, targetHandle: 'in' }]);
      touch();
    },
    [edges, readOnly, toast],
  );

  const patchStep = (nodeId: string, f: (s: StepInfo) => StepInfo) => {
    setNodes((ns) => ns.map((n) => (n.id === nodeId ? { ...n, data: { step: f(n.data.step) } } : n)));
    touch();
  };

  const focusNode = (nodeId: string) => {
    setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === nodeId })));
    setInspectorOpen(true);
    setProblems(null);
    if (tab !== 'canvas') setTab('canvas');
    setTimeout(() => rf.fitView({ nodes: [{ id: nodeId }], maxZoom: 1, padding: 1.2, duration: 250 }), 60);
  };

  const uniqueName = (base: string) => {
    const taken = new Set(nodes.map((n) => n.data.step.name));
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  };

  const addStep = (type: string, at?: { x: number; y: number }) => {
    const def = env.defs.get(type);
    if (!def || readOnly) return;
    const config = structuredClone(def.defaultConfig ?? {});
    if (type.startsWith('trigger.')) {
      const existing = nodes.find((n) => n.data.step.type.startsWith('trigger.'));
      if (existing) {
        setNodes((ns) => ns.map((n) => (n.id === existing.id ? { ...n, selected: true, data: { step: { type, name: def.title, config } } } : { ...n, selected: false })));
        touch();
        setInspectorOpen(true);
        toast.show(`The start of this automation is now “${def.title}”.`, 'ok');
        return;
      }
    }
    // Chain onto the selected step (or the trigger) so building a flow is click, click, click.
    let anchor = selected;
    if (!anchor && !at) {
      const trig = nodes.find((n) => n.data.step.type.startsWith('trigger.'));
      if (trig && !edges.some((e) => e.source === trig.id)) anchor = trig;
    }
    let pos = at;
    if (!pos) {
      if (anchor) pos = { x: anchor.position.x, y: anchor.position.y + 190 };
      else if (nodes.length) pos = { x: Math.min(...nodes.map((n) => n.position.x)), y: Math.max(...nodes.map((n) => n.position.y)) + 190 };
      else pos = { x: 80, y: 0 };
    }
    for (let i = 0; i < 12 && nodes.some((n) => Math.abs(n.position.x - pos!.x) < 120 && Math.abs(n.position.y - pos!.y) < 90); i++) pos = { x: pos.x + 290, y: pos.y };
    const nodeId = rid('n');
    const next: FlowN = { id: nodeId, type: 'step', position: pos, deletable: !type.startsWith('trigger.'), selected: true, data: { step: { type, name: uniqueName(def.title), config } } };
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), next]);
    if (anchor && !type.startsWith('trigger.')) {
      const hs = handlesFor(anchor.data.step.type, anchor.data.step.config, env.defs.get(anchor.data.step.type));
      const free = hs.find((h) => !edges.some((e) => e.source === anchor!.id && (e.sourceHandle ?? 'out') === h.id));
      if (free) setEdges((es) => [...es, { id: rid('e'), source: anchor!.id, target: nodeId, sourceHandle: free.id, targetHandle: 'in' }]);
    }
    touch();
    setPaletteOpen(false);
    setInspectorOpen(true);
    setTimeout(() => rf.fitView({ nodes: [{ id: nodeId }], maxZoom: 1, padding: 1.4, duration: 250 }), 60);
  };

  const removeStep = async (nodeId: string) => {
    const n = nodes.find((x) => x.id === nodeId);
    if (!n) return;
    if (!(await confirm({ title: `Remove “${n.data.step.name}”?`, body: 'Its settings are lost and the steps around it are disconnected. Nothing is saved until you press Save.', confirm: 'Remove step', danger: true }))) return;
    setNodes((ns) => ns.filter((x) => x.id !== nodeId));
    setEdges((es) => es.filter((e) => e.source !== nodeId && e.target !== nodeId));
    setInspectorOpen(false);
    touch();
  };
  const duplicateStep = (nodeId: string) => {
    const n = nodes.find((x) => x.id === nodeId);
    if (!n) return;
    const copy: FlowN = { ...n, id: rid('n'), selected: true, position: { x: n.position.x + 40, y: n.position.y + 70 }, data: { step: { ...structuredClone(n.data.step), name: uniqueName(n.data.step.name) } } };
    setNodes((ns) => [...ns.map((x) => ({ ...x, selected: false })), copy]);
    touch();
  };
  const removeCase = (nodeId: string, index: number) => {
    patchStep(nodeId, (s) => ({ ...s, config: { ...s.config, cases: (Array.isArray(s.config.cases) ? s.config.cases : []).filter((_: unknown, i: number) => i !== index) } }));
    setEdges((es) =>
      es
        .filter((e) => !(e.source === nodeId && e.sourceHandle === `case_${index}`))
        .map((e) => {
          const m = e.source === nodeId ? /^case_(\d+)$/.exec(e.sourceHandle ?? '') : null;
          return m && +m[1]! > index ? { ...e, sourceHandle: `case_${+m[1]! - 1}` } : e;
        }),
    );
  };
  const tidy = () => {
    const pos = tidyLayout(nodes.map((n) => ({ id: n.id, type: n.data.step.type })), edges);
    setNodes((ns) => ns.map((n) => ({ ...n, position: pos.get(n.id) ?? n.position })));
    touch();
    setTimeout(() => rf.fitView({ maxZoom: 1, padding: 0.25, duration: 300 }), 60);
  };

  /* ----------------------------------------------------------- server calls */
  const save = useAction(
    () => api.patch<{ automation: Automation }>(`/automations/${id}`, { name: name.trim() || 'Untitled automation', description, graph }),
    {
      onSuccess: (r) => {
        setDirty(false);
        setLoadedKey(`${r.automation.id}:${r.automation.updatedAt}`);
        void invalidate('/automations');
      },
      success: 'Saved.',
    },
  );
  const saveIfNeeded = async (): Promise<boolean> => {
    if (!dirty) return true;
    try {
      await save.mutateAsync();
      return true;
    } catch {
      return false;
    }
  };

  const setStatus = useSetStatus((_id, list) => setProblems({ issues: list }));
  const toggleOn = async (on: boolean) => {
    if (on && issues.length) {
      setProblems({ issues });
      return;
    }
    if (!(await saveIfNeeded())) return;
    setStatus.mutate({ id, status: on ? 'active' : 'paused' });
  };

  const run = useAction(
    (mode: 'test' | 'live') => api.post<{ runId: string; status: string }>(`/automations/${id}/run`, mode === 'test' ? { mode, graph } : { mode }),
    {
      onSuccess: (r) => {
        setDockRunId(r.runId);
        if (tab !== 'canvas') setTab('canvas');
        void invalidate('/runs', '/automations');
      },
    },
  );
  const startTest = () => {
    if (issues.length) {
      setProblems({ issues, title: 'Fix these before a test run' });
      return;
    }
    run.mutate('test');
  };
  const startLive = async () => {
    if (issues.length) {
      setProblems({ issues, title: 'Fix these before running' });
      return;
    }
    if (!(await confirm({ title: 'Run it for real now?', body: 'This follows every step for real: messages are sent and apps are changed. Use Test run to preview without side effects.', confirm: 'Run now' }))) return;
    if (!(await saveIfNeeded())) return;
    run.mutate('live');
  };

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !readOnly && !save.isPending) save.mutate();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  const goBack = async () => {
    if (dirty && !(await confirm({ title: 'Leave without saving?', body: 'You have changes that are not saved yet.', confirm: 'Leave', danger: true }))) return;
    nav(to('automations'));
  };

  /** The Assistant works on the saved version, so unsaved edits would be invisible to it. */
  const askAssistant = async () => {
    if (dirty && !(await confirm({ title: 'Open the Assistant without saving?', body: 'The Assistant looks at the saved version of this automation. Your unsaved changes stay here only if you come back and save them.', confirm: 'Open Assistant' }))) return;
    nav(to(`assistant?automation=${id}`));
  };

  /* --------------------------------------------------------------- render */
  if (q.isLoading || envLoading || (automation && !loadedKey)) return <Loading label="Opening automation…" />;
  if (q.isError)
    return (
      <div className="p-6">
        <ErrorState error={q.error} retry={() => q.refetch()} />
        <Link to={to('automations')} className="mt-3 inline-block text-sm font-medium text-brand hover:underline">
          Back to automations
        </Link>
      </div>
    );
  if (!automation) return null;

  const defsList = [...env.defs.values()];
  const trigger = nodes.find((n) => n.data.step.type.startsWith('trigger.'));
  const canRunNow = !!trigger && trigger.data.step.type !== 'trigger.app_event';
  const on = automation.status === 'active';
  const vars = selected ? computeVars(selected.id, nodes.map((n) => ({ id: n.id, step: n.data.step })), edges, env) : [];
  const saved = automation.graph.nodes.find((n) => n.id === selected?.id);
  const inspector = selected ? (
    <Inspector
      key={selected.id}
      nodeId={selected.id}
      step={selected.data.step}
      env={env}
      vars={vars}
      automation={automation}
      nodeSaved={!!saved && saved.type === selected.data.step.type}
      issues={issuesByNode.get(selected.id) ?? []}
      readOnly={readOnly}
      onPatch={(p) => patchStep(selected.id, (s) => ({ ...s, ...p }))}
      onConfig={(p) => patchStep(selected.id, (s) => ({ ...s, config: { ...s.config, ...p } }))}
      onRemoveCase={(i) => removeCase(selected.id, i)}
      onDuplicate={() => duplicateStep(selected.id)}
      onRemove={() => void removeStep(selected.id)}
    />
  ) : (
    <AutomationSettings description={description} onDescription={(v) => { setDescription(v); touch(); }} issues={issues} nameOf={nameOf} onSelect={focusNode} readOnly={readOnly} />
  );

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-[30rem] flex-col bg-bg" ref={wrapRef}>
      {/* header */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-panel px-3 py-2 sm:px-4">
        <IconButton label="Back to automations" onClick={() => void goBack()}>
          <ArrowLeft size={18} />
        </IconButton>
        <Input
          aria-label="Automation name"
          value={name}
          disabled={readOnly}
          maxLength={120}
          onChange={(e) => {
            setName(e.target.value);
            touch();
          }}
          className="h-9 min-w-0 flex-1 basis-48 border-transparent bg-transparent font-display text-[1.05rem] font-semibold hover:border-line focus:border-brand sm:max-w-md"
        />
        <StatusPill status={automation.status} />
        {dirty && <Pill tone="signal" title={on ? 'The saved version keeps running until you save' : undefined}>Unsaved changes</Pill>}
        <Tabs
          label="Editor view"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'canvas', label: 'Canvas' },
            { value: 'runs', label: 'Runs', badge: automation.failed7d > 0 ? automation.failed7d : undefined },
          ]}
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!readOnly && (
            <Button variant={dirty ? 'primary' : 'secondary'} size="sm" icon={<Save size={15} />} loading={save.isPending} disabled={!dirty} onClick={() => save.mutate()} title="Save (Ctrl+S)">
              Save
            </Button>
          )}
          {!readOnly && (
            <Button size="sm" icon={<Sparkles size={15} />} onClick={() => void askAssistant()} title="Ask the Assistant to explain, fix or change this automation">
              <span className="hidden sm:inline">Ask Assistant</span>
              <span className="sm:hidden">Assistant</span>
            </Button>
          )}
          <Button size="sm" icon={<FlaskConical size={15} />} loading={run.isPending && run.variables === 'test'} onClick={startTest} disabled={!can('member')} title="Follow the steps without sending anything or changing any app">
            Test run
          </Button>
          {canRunNow && can('member') && (
            <Button size="sm" icon={<Play size={15} />} loading={run.isPending && run.variables === 'live'} onClick={() => void startLive()}>
              Run now
            </Button>
          )}
          {!readOnly && (
            <span className="flex items-center gap-2 border-l border-line pl-3">
              <Switch checked={on} disabled={setStatus.isPending || save.isPending} onChange={(v) => void toggleOn(v)} label={on ? 'Turn automation off' : 'Turn automation on'} />
              <span className="hidden text-sm font-medium sm:inline">{on ? 'On' : 'Off'}</span>
            </span>
          )}
        </div>
      </div>

      {tab === 'runs' ? (
        <div className="flex min-h-0 flex-1 flex-col bg-panel">
          <RunsTab
            automationId={id}
            selected={selectedRunParam}
            onSelect={(rid2) => {
              const n = new URLSearchParams(sp);
              n.set('run', rid2);
              setSp(n, { replace: true });
            }}
            onShowOnCanvas={(rid2) => {
              setDockRunId(rid2);
              setTab('canvas');
            }}
          />
        </div>
      ) : (
        <FlowContext.Provider value={ctxValue}>
          <div className="flex min-h-0 flex-1">
            {wide && (
              <aside className="w-64 shrink-0 border-r border-line bg-panel" aria-label="Add a step">
                <Palette defs={defsList} onAdd={addStep} disabled={readOnly} />
              </aside>
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              <div
                className="relative min-h-0 flex-1"
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('application/x-ah-step')) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                  }
                }}
                onDrop={(e) => {
                  const type = e.dataTransfer.getData('application/x-ah-step');
                  if (!type) return;
                  e.preventDefault();
                  const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
                  addStep(type, { x: p.x - 128, y: p.y - 30 });
                }}
              >
                <ReactFlow<FlowN, Edge>
                  className="ah-flow"
                  nodes={nodes}
                  edges={viewEdges}
                  nodeTypes={nodeTypes}
                  onNodesChange={onNodesChange}
                  onEdgesChange={onEdgesChange}
                  onConnect={onConnect}
                  onNodeClick={() => setInspectorOpen(true)}
                  nodesDraggable={!readOnly}
                  nodesConnectable={!readOnly}
                  deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
                  fitView
                  fitViewOptions={{ maxZoom: 1, padding: 0.3 }}
                  minZoom={0.25}
                  maxZoom={1.75}
                  proOptions={{ hideAttribution: true }}
                  aria-label="Automation canvas"
                >
                  <Background variant={BackgroundVariant.Dots} gap={20} size={1.5} color="var(--line-strong)" />
                  <Controls showInteractive={false} />
                  {wide && <MiniMap style={{ width: 132, height: 88 }} pannable zoomable ariaLabel="Overview of the automation" nodeColor={(n) => env.defs.get((n.data as { step: StepInfo }).step.type)?.color ?? '#94a3b8'} />}
                </ReactFlow>
                <div className="pointer-events-none absolute left-3 top-3 flex gap-2">
                  {!wide && !readOnly && (
                    <Button size="sm" className="pointer-events-auto shadow-sm" icon={<Plus size={15} />} onClick={() => setPaletteOpen(true)}>
                      Add step
                    </Button>
                  )}
                  {!readOnly && nodes.length > 1 && (
                    <Button size="sm" className="pointer-events-auto shadow-sm" icon={<LayoutGrid size={15} />} onClick={tidy} title="Line the steps up neatly">
                      Tidy up
                    </Button>
                  )}
                </div>
                {nodes.length === 0 && (
                  <div className="pointer-events-none absolute inset-0 grid place-items-center">
                    <Empty art={<ArtFlow />} title="Start by choosing what triggers this">Pick a trigger from the list on the left.</Empty>
                  </div>
                )}
              </div>
              {dockRunId && (
                <section className="flex h-[38%] min-h-[13rem] flex-col border-t border-line bg-panel" aria-label="Run result">
                  <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-2">
                    <h3 className="font-display text-[15px] font-semibold">Run result</h3>
                    <IconButton label="Close run result" size="sm" onClick={() => setDockRunId(null)}>
                      <X size={16} />
                    </IconButton>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-4">
                    <RunDetailView runId={dockRunId} canCancel={can('member')} />
                  </div>
                </section>
              )}
            </div>
            {wide && (
              <aside className="w-[360px] shrink-0 overflow-y-auto border-l border-line bg-panel p-4" aria-label="Step settings" data-testid="inspector">
                {inspector}
              </aside>
            )}
          </div>
          {!wide && (
            <>
              <Sheet open={paletteOpen} onClose={() => setPaletteOpen(false)} title="Add a step" width="max-w-sm">
                <div className="-mx-5 -my-4 h-[calc(100dvh-4rem)]">
                  <Palette defs={defsList} onAdd={addStep} disabled={readOnly} />
                </div>
              </Sheet>
              <Sheet open={inspectorOpen && !!selected} onClose={() => setInspectorOpen(false)} title={selected?.data.step.name ?? 'Step'} width="max-w-md">
                {inspector}
              </Sheet>
            </>
          )}
        </FlowContext.Provider>
      )}
      <IssuesModal open={!!problems} onClose={() => setProblems(null)} automationId={id} issues={problems?.issues ?? []} title={problems?.title} onFix={(nid) => (nid ? focusNode(nid) : setProblems(null))} />
    </div>
  );
}

export default function AutomationEditor() {
  return (
    <ReactFlowProvider>
      <Editor />
    </ReactFlowProvider>
  );
}
