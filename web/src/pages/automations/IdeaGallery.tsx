import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { CalendarClock, Check, Plus, Search } from 'lucide-react';
import type { AppDef, Connection, TemplateDef, TemplateTheme } from '../../lib/types';
import { AppIcon } from '../../ui/badge';
import { Input, Pill, Tabs } from '../../ui/kit';
import { iconFor } from './shared';

const GENERIC: Record<string, string> = { agent: 'An AI employee', channel: 'Instagram, WhatsApp or Telegram', gmail: 'Gmail', instagram: 'Instagram' };

/** Which apps a card needs, and whether each is already connected. */
export function needChips(t: TemplateDef, catalog: AppDef[], connections: Connection[]) {
  const names = new Map(catalog.map((a) => [a.key, a.name]));
  const have = (k: string) => (k === 'channel' ? connections.some((c) => c.status === 'connected' && ['instagram', 'whatsapp', 'telegram'].includes(c.provider)) : connections.some((c) => c.status === 'connected' && c.provider === k));
  const mk = (k: string, required: boolean) => ({ key: k, label: names.get(k) ?? GENERIC[k] ?? k, required, ready: k === 'agent' ? true : have(k) });
  return [...t.needs.map((k) => mk(k, true)), ...(t.optional ?? []).map((k) => mk(k, false))];
}

export function IdeaGallery({ templates, themes, apps, connections, onPick, onScratch, busy, theme, setTheme }: { templates: TemplateDef[]; themes: TemplateTheme[]; apps: AppDef[]; connections: Connection[]; onPick: (t: TemplateDef) => void; onScratch: () => void; busy?: boolean; theme: string; setTheme: (t: string) => void }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const current = themes.find((t) => t.key === theme);

  const list = useMemo(() => {
    const byTheme = theme === 'all' ? templates : templates.filter((t) => t.themes.includes(theme));
    const matched = q ? templates.filter((t) => `${t.title} ${t.description}`.toLowerCase().includes(q)) : byTheme;
    // "New" lists the newest first: the ones tagged new, then the rest.
    return theme === 'new' && !q ? [...matched].sort((a, b) => Number(b.badge === 'new') - Number(a.badge === 'new')) : matched;
  }, [templates, theme, q]);

  return (
    <div>
      <div className="relative mb-3">
        <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search ideas, for example YouTube, post, GitHub" aria-label="Search automation ideas" className="pl-9" />
      </div>
      <Tabs
        label="Automation themes"
        value={theme}
        onChange={(v) => {
          setQuery('');
          setTheme(v);
        }}
        tabs={[{ value: 'all', label: 'All' }, ...themes.map((t) => ({ value: t.key, label: t.title }))]}
      />
      <p className="mb-3 mt-3 text-sm text-muted">{q ? `${list.length} ${list.length === 1 ? 'idea matches' : 'ideas match'} “${query.trim()}”.` : theme === 'all' ? 'Pick an idea to set it up in a minute. You can change everything on the canvas afterwards.' : current?.hint}</p>
      <ul className="grid gap-3 sm:grid-cols-2">
        {list.map((t) => {
          const Icon = iconFor(t.icon);
          const chips = needChips(t, apps, connections);
          return (
            <li key={t.key}>
              <button type="button" onClick={() => onPick(t)} disabled={busy} data-template={t.key} className="row-hover flex h-full w-full flex-col gap-2.5 rounded-xl border border-line bg-panel p-4 text-left transition-colors hover:border-line2 disabled:opacity-60">
                <span className="flex items-start gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-brand-tint text-brand">
                    <Icon size={20} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-display text-[1.02rem] font-semibold leading-snug">{t.title}</span>
                      {t.badge === 'new' && <Pill tone="info">New</Pill>}
                      {t.badge === 'trending' && <Pill tone="signal">Trending</Pill>}
                    </span>
                    <span className="mt-1 block text-sm text-muted">{t.description}</span>
                  </span>
                </span>
                {t.schedule && (
                  <span className="flex items-center gap-1.5 text-[13px] text-faint">
                    <CalendarClock size={14} aria-hidden /> {t.schedule}
                  </span>
                )}
                {chips.length > 0 && (
                  <span className="mt-auto flex flex-wrap gap-1.5 pt-1">
                    {chips.map((c) => (
                      <span key={c.key} className={clsx('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px]', c.ready ? 'border-line text-muted' : c.required ? 'border-signal/50 bg-signal-tint text-text' : 'border-dashed border-line2 text-faint')}>
                        {['youtube', 'x', 'discord', 'bluesky', 'github', 'gmail', 'instagram'].includes(c.key) ? <AppIcon provider={c.key} color={apps.find((a) => a.key === c.key)?.color} size={14} /> : null}
                        {c.label}
                        {c.required ? (c.ready ? <Check size={12} className="text-ok" aria-label="connected" /> : <span className="font-medium">needs connecting</span>) : <span className="text-faint">{c.ready ? '(optional)' : '(optional, not connected)'}</span>}
                      </span>
                    ))}
                  </span>
                )}
              </button>
            </li>
          );
        })}
        {(theme === 'all' || q === '') && (
          <li>
            <button type="button" onClick={onScratch} disabled={busy} className="row-hover flex h-full w-full items-start gap-3 rounded-xl border border-dashed border-line2 p-4 text-left disabled:opacity-60">
              <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-panel2 text-muted">
                <Plus size={20} />
              </span>
              <span>
                <span className="block font-display text-[1.02rem] font-semibold">Start from scratch</span>
                <span className="mt-1 block text-sm text-muted">An empty canvas with a manual trigger. Add steps yourself.</span>
              </span>
            </button>
          </li>
        )}
      </ul>
      {list.length === 0 && <p className="py-8 text-center text-sm text-muted">Nothing matches that yet. Try another word, or start from scratch.</p>}
    </div>
  );
}
