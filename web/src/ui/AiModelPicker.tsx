import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { AlertTriangle, Check, ChevronDown, Loader2, RefreshCw, Search, Sparkles } from 'lucide-react';
import { useWs } from '../lib/session';
import { errorText } from '../lib/api';

export interface AiModelProviderOption {
  id: string;
  name: string;
  configured: boolean;
  locked?: boolean;
  isExternal?: boolean;
  defaultModel: string;
  /** Models that have really answered a request (shown first, with a tick). */
  workingModels?: string[];
  /** Every model the provider offers right now. */
  models: string[];
  /** Models that just failed; named but not offered for a while. */
  unavailable?: string[];
  unavailableCount?: number;
  /** "live" is the provider's own current list, "builtin" is the app's own list (the provider could not be read). */
  source?: 'live' | 'builtin' | 'none';
  listError?: string;
}

export interface AiModelCatalogResponse {
  preferredProvider: string | null;
  preferredModel: string | null;
  fetchedAt?: number;
  providers: AiModelProviderOption[];
}

/** The first read of each workspace after the site was opened asks the server to bypass its short memory. */
const readOnce = new Set<string>();

/**
 * Every model the providers offer. It is read again each time something that shows it opens, and the first read after the
 * site was opened is forced to be fresh, so a model a provider added a minute ago is already in the list.
 */
export function useAiModelCatalog(enabled = true) {
  const { wid, api } = useWs();
  return useQuery<AiModelCatalogResponse>({
    queryKey: ['w', wid, '/ai/models'],
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: () => {
      const first = !readOnce.has(wid);
      readOnce.add(wid);
      return api.get<AiModelCatalogResponse>(first ? '/ai/models?refresh=1' : '/ai/models');
    },
  });
}

/** "Refresh": ask the providers again right now. */
export function useRefreshAiModels() {
  const { wid, api } = useWs();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.get<AiModelCatalogResponse>('/ai/models?refresh=1'),
    onSuccess: (data) => qc.setQueryData(['w', wid, '/ai/models'], data),
  });
}

interface Option {
  id: string;
  provider: string;
  model: string;
  title: string;
  sub?: string;
  works?: boolean;
  disabled?: boolean;
}
interface Group {
  id: string;
  heading?: string;
  note?: string;
  tone?: 'warn';
  options: Option[];
}

const keyOf = (provider: string, model: string) => `${provider}\u0001${model}`;

/** "A", "A and B", "A, B and C". */
const words = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

function ago(ms: number | undefined, now: number): string {
  if (!ms) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  return m === 1 ? 'a minute ago' : `${m} minutes ago`;
}

/** One list of every model, grouped by provider, with search. Choosing a model also chooses its provider. */
export function AiModelPicker({
  provider,
  model,
  onChange,
  autoLabel = 'Auto (recommended)',
  autoHint = 'Uses the workspace choice and switches to another model by itself when one is busy or over its limit.',
  label = 'AI model',
  hint,
  disabled = false,
  compact = false,
}: {
  provider: string;
  model: string;
  onChange: (next: { provider: string; model: string }) => void;
  /** Name of the "let the app choose" option. */
  autoLabel?: string;
  autoHint?: string;
  label?: string;
  hint?: string;
  disabled?: boolean;
  compact?: boolean;
}) {
  const catalog = useAiModelCatalog();
  const refresh = useRefreshAiModels();
  const providers = catalog.data?.providers ?? [];
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const [typing, setTyping] = useState(false);
  const [customProvider, setCustomProvider] = useState('');
  const [customModel, setCustomModel] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [place, setPlace] = useState<CSSProperties>({});

  const selected = keyOf(provider, model);
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

  const groups: Group[] = useMemo(() => {
    const out: Group[] = [{ id: 'auto', options: [{ id: keyOf('', ''), provider: '', model: '', title: autoLabel, sub: autoHint }] }];
    const notSetUp: string[] = [];
    const locked: string[] = [];
    for (const p of providers) {
      if (!p.configured) {
        notSetUp.push(p.name);
        continue;
      }
      if (p.locked) {
        locked.push(p.name);
        continue;
      }
      const working = new Set(p.workingModels ?? []);
      const options: Option[] = [{ id: keyOf(p.id, ''), provider: p.id, model: '', title: `Best available on ${p.name}`, sub: p.defaultModel ? `Right now: ${p.defaultModel}` : 'Picks a model for you' }];
      const known = new Set(p.models);
      // A saved choice that the provider no longer lists is kept visible, so it is never silently lost.
      if (provider === p.id && model && !known.has(model) && !(p.unavailable ?? []).includes(model)) options.push({ id: keyOf(p.id, model), provider: p.id, model, title: model, sub: 'Saved choice, not in the provider’s current list' });
      for (const m of p.models) options.push({ id: keyOf(p.id, m), provider: p.id, model: m, title: m, works: working.has(m) });
      for (const m of p.unavailable ?? []) options.push({ id: keyOf(p.id, m), provider: p.id, model: m, title: m, sub: 'Not answering right now', disabled: true });
      out.push({
        id: p.id,
        heading: `${p.name}${p.isExternal ? ' · your key' : ''}`,
        note: p.source === 'builtin' && p.listError ? `Showing the built-in list because ${p.listError}.` : undefined,
        tone: p.source === 'builtin' && p.listError ? 'warn' : undefined,
        options,
      });
    }
    // Providers that cannot be used yet are named once at the end, not as a long run of empty headings.
    if (locked.length) out.push({ id: 'locked', heading: 'Locked', note: `${words(locked)} ${locked.length === 1 ? 'is' : 'are'} locked until you top up your credits.`, options: [] });
    if (notSetUp.length) out.push({ id: 'not-set-up', heading: 'Not set up yet', note: `${words(notSetUp)}. Add an API key in Settings → AI to use ${notSetUp.length === 1 ? 'it' : 'them'}.`, options: [] });
    return out;
  }, [providers, provider, model, autoLabel, autoHint]);

  const q = query.trim().toLowerCase();
  const visible: Group[] = useMemo(() => {
    if (!q) return groups;
    return groups
      .map((g) => ({ ...g, note: undefined, options: g.options.filter((o) => `${o.title} ${g.heading ?? ''} ${o.provider}`.toLowerCase().includes(q)) }))
      .filter((g) => g.options.length > 0);
  }, [groups, q]);
  const flat = useMemo(() => visible.flatMap((g) => g.options).filter((o) => !o.disabled), [visible]);
  const totalModels = providers.reduce((n, p) => n + p.models.length, 0);
  const usable = providers.filter((p) => p.configured && !p.locked);

  const updatePlace = () => {
    const el = trigger.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(Math.max(r.width, 380), window.innerWidth - margin * 2);
    const left = Math.min(Math.max(margin, r.left), window.innerWidth - width - margin);
    const below = window.innerHeight - r.bottom - margin;
    const above = r.top - margin;
    const down = below >= 300 || below >= above;
    const maxHeight = Math.max(220, Math.min(540, (down ? below : above) - 6));
    setPlace(down ? { left, width, top: r.bottom + 6, maxHeight } : { left, width, bottom: window.innerHeight - r.top + 6, maxHeight });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePlace();
    const on = () => updatePlace();
    window.addEventListener('resize', on);
    window.addEventListener('scroll', on, true);
    return () => {
      window.removeEventListener('resize', on);
      window.removeEventListener('scroll', on, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !trigger.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (open && !typing) search.current?.focus();
  }, [open, typing]);

  // Keep the highlighted line valid and in view.
  useEffect(() => {
    if (!open) return;
    if (!flat.some((o) => o.id === active)) setActive(flat.find((o) => o.id === selected)?.id ?? flat[0]?.id ?? '');
  }, [open, flat, active, selected]);
  useEffect(() => {
    if (open && active) document.getElementById(`${uid}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, uid]);

  const close = useCallback((focus = true) => {
    setOpen(false);
    setQuery('');
    setTyping(false);
    if (focus) trigger.current?.focus();
  }, []);
  // Escape closes the list from anywhere inside it (the Refresh button, a model line, the search box).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);
  const choose = (o: Option) => {
    onChange({ provider: o.provider, model: o.model });
    close();
  };
  const openPanel = () => {
    if (disabled) return;
    setOpen(true);
    void catalog.refetch(); // each time it is opened the list is read again
  };

  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = flat.findIndex((o) => o.id === active);
      const next = e.key === 'ArrowDown' ? Math.min(flat.length - 1, i + 1) : Math.max(0, i - 1);
      setActive(flat[next]?.id ?? '');
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = flat.find((x) => x.id === active);
      if (o) choose(o);
    }
  };

  const triggerText = (() => {
    if (catalog.isPending) return 'Loading models…';
    if (!provider) return autoLabel;
    return model ? `${model}` : `Best available · ${providerName(provider)}`;
  })();
  const triggerSub = provider && model ? providerName(provider) : '';

  const refreshing = refresh.isPending || (catalog.isFetching && !catalog.isPending);
  const applyCustom = () => {
    const p = customProvider || usable[0]?.id || '';
    const m = customModel.trim();
    if (!p || !m) return;
    onChange({ provider: p, model: m });
    setCustomModel('');
    close();
  };

  const button = (
    <button
      ref={trigger}
      type="button"
      disabled={disabled || catalog.isPending}
      onClick={() => (open ? close(false) : openPanel())}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={compact ? `${label}: ${triggerText}${triggerSub ? `, ${triggerSub}` : ''}` : undefined}
      aria-labelledby={compact ? undefined : `${uid}-label ${uid}-btn`}
      id={`${uid}-btn`}
      title={compact ? 'Choose which AI model answers' : undefined}
      className={clsx(
        'flex items-center gap-2 border bg-panel text-left transition-colors hover:border-faint focus:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-60',
        compact ? 'max-w-[15rem] rounded-md border-line px-2 py-1 text-xs text-muted hover:text-ink' : 'w-full rounded-lg border-line2 px-3 py-2 text-sm',
        open && 'border-brand',
      )}
    >
      {catalog.isPending ? <Loader2 size={compact ? 12 : 14} className="shrink-0 animate-spin text-faint" /> : !provider ? <Sparkles size={compact ? 12 : 14} className="shrink-0 text-brand" /> : null}
      <span className="min-w-0 flex-1 truncate">
        <span className={clsx(!compact && 'font-medium')}>{triggerText}</span>
        {triggerSub && !compact && <span className="ml-2 text-xs text-muted">{triggerSub}</span>}
      </span>
      <ChevronDown size={compact ? 12 : 14} className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-180')} />
    </button>
  );

  const panelEl = open
    ? createPortal(
        <div
          ref={panel}
          style={{ position: 'fixed', ...place }}
          className="pop-in z-[70] flex flex-col overflow-hidden rounded-xl border border-line bg-panel text-sm shadow-panel"
          role="dialog"
          aria-label={`${label} list`}
        >
          {typing ? (
            <div className="space-y-3 p-3">
              <div className="text-[13px] font-medium">Use a model that is not in the list</div>
              <label className="block text-[13px]">
                <span className="mb-1 block text-muted">Provider</span>
                <select className="field-input" value={customProvider || usable[0]?.id || ''} onChange={(e) => setCustomProvider(e.target.value)}>
                  {usable.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-[13px]">
                <span className="mb-1 block text-muted">Model ID</span>
                <input ref={search} className="field-input" value={customModel} onChange={(e) => setCustomModel(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && applyCustom()} placeholder="for example meta/llama-3.3-70b-instruct" />
              </label>
              <div className="flex justify-end gap-2">
                <button type="button" className="rounded-lg px-3 py-1.5 text-[13px] text-muted hover:bg-panel2" onClick={() => setTyping(false)}>
                  Back to the list
                </button>
                <button type="button" disabled={!customModel.trim() || usable.length === 0} className="rounded-lg bg-brand px-3 py-1.5 text-[13px] font-medium text-brand-ink hover:bg-brand-hover disabled:opacity-50" onClick={applyCustom}>
                  Use this model
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                <Search size={14} className="shrink-0 text-faint" aria-hidden />
                <input
                  ref={search}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={onSearchKey}
                  placeholder="Search models"
                  aria-label="Search models"
                  role="combobox"
                  aria-expanded
                  aria-controls={`${uid}-list`}
                  aria-activedescendant={active ? `${uid}-${active}` : undefined}
                  className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-faint"
                />
              </div>
              <div id={`${uid}-list`} role="listbox" aria-label={label} className="min-h-0 flex-1 overflow-y-auto py-1">
                {catalog.isError && (
                  <div className="m-2 rounded-lg border border-danger/40 bg-danger-tint p-3 text-[13px]">
                    <div className="flex items-start gap-2">
                      <AlertTriangle size={15} className="mt-0.5 shrink-0 text-danger" />
                      <div>
                        <div className="font-medium">The model list could not be loaded</div>
                        <div className="mt-0.5 text-muted">{errorText(catalog.error)}</div>
                        <button type="button" className="mt-2 rounded-md border border-line2 px-2 py-1 text-xs hover:bg-panel2" onClick={() => void catalog.refetch()}>
                          Try again
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {visible.map((g) => (
                  <div key={g.id} role="group" aria-label={g.heading ?? 'Automatic'}>
                    {g.heading && <div className="sticky top-0 z-10 bg-panel px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-faint">{g.heading}</div>}
                    {g.note && (
                      <div className={clsx('px-3 pb-1.5 text-xs', g.tone === 'warn' ? 'text-signal-ink' : 'text-muted')}>{g.note}</div>
                    )}
                    {g.options.map((o) => {
                      const isSel = o.id === selected;
                      return (
                        <div
                          key={o.id}
                          id={`${uid}-${o.id}`}
                          role="option"
                          aria-selected={isSel}
                          aria-disabled={o.disabled || undefined}
                          onMouseEnter={() => !o.disabled && setActive(o.id)}
                          onClick={() => !o.disabled && choose(o)}
                          className={clsx(
                            'flex cursor-pointer items-start gap-2 px-3 py-1.5',
                            o.disabled && 'cursor-not-allowed opacity-50',
                            !o.disabled && o.id === active && 'bg-panel2',
                          )}
                        >
                          <Check size={14} className={clsx('mt-0.5 shrink-0', isSel ? 'text-brand' : 'invisible')} aria-hidden />
                          <span className="min-w-0 flex-1">
                            <span className={clsx('block break-words', o.model === '' && 'font-medium')}>{o.title}</span>
                            {o.sub && <span className="block text-xs text-muted">{o.sub}</span>}
                          </span>
                          {o.works && (
                            <span className="mt-0.5 shrink-0 rounded-full bg-ok-tint px-1.5 py-px text-[10px] font-medium text-ok" title="This model has answered a real request">
                              works
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
                {!catalog.isError && visible.length === 0 && <div className="px-3 py-6 text-center text-[13px] text-muted">{q ? `No model matches “${query.trim()}”.` : 'No AI provider is set up yet. Add an API key in Settings → AI.'}</div>}
                {!catalog.isError && !q && usable.length === 0 && providers.length > 0 && <div className="px-3 pb-3 pt-2 text-xs text-muted">None of your providers can be used yet. Add an API key, or top up your wallet, in Settings → AI.</div>}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line bg-panel2/50 px-3 py-2 text-xs text-muted">
                <span className="min-w-0" aria-live="polite">
                  {catalog.data ? `${totalModels} model${totalModels === 1 ? '' : 's'} from ${usable.length} provider${usable.length === 1 ? '' : 's'}${catalog.data.fetchedAt ? ` · updated ${ago(catalog.data.fetchedAt, Date.now())}` : ''}` : 'Loading…'}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  <button type="button" className="rounded-md px-2 py-1 hover:bg-panel hover:text-ink" onClick={() => setTyping(true)} disabled={usable.length === 0}>
                    Enter a model ID
                  </button>
                  <button type="button" className="flex items-center gap-1 rounded-md px-2 py-1 hover:bg-panel hover:text-ink disabled:opacity-60" onClick={() => refresh.mutate()} disabled={refreshing} aria-label="Refresh the model list">
                    <RefreshCw size={12} className={clsx(refreshing && 'animate-spin')} />
                    Refresh
                  </button>
                </span>
              </div>
            </>
          )}
        </div>,
        document.body,
      )
    : null;

  if (compact) {
    return (
      <>
        {button}
        {panelEl}
      </>
    );
  }
  return (
    <div className="block">
      <span id={`${uid}-label`} className="mb-1 block text-[13px] font-medium">
        {label}
      </span>
      {button}
      {hint && <span className="mt-1 block text-[13px] text-muted">{hint}</span>}
      {panelEl}
    </div>
  );
}
