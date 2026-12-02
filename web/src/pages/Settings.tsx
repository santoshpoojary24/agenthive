import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import clsx from 'clsx';
import { Building2, Search, Server, SlidersHorizontal, Sparkles, Users, Wallet, X, type LucideIcon } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { Page, PageHeader } from '../ui/kit';
import { WorkspaceTab } from './settings/WorkspaceTab';
import { AiTab } from './settings/AiTab';
import { FeaturesTab } from './settings/FeaturesTab';
import { BudgetTab } from './settings/BudgetTab';
import { TeamTab } from './settings/TeamTab';
import { PlatformTab } from './settings/PlatformTab';
import { entryPath, searchSettings, type SettingsTab } from './settings/settings-index';

interface Section {
  value: SettingsTab;
  label: string;
  /** One line under the name, so nobody has to open a tab to find out what is in it. */
  hint: string;
  icon: LucideIcon;
}

const SECTIONS: Section[] = [
  { value: 'workspace', label: 'Workspace', hint: 'Business name, colours and time zone', icon: Building2 },
  { value: 'features', label: 'Features', hint: 'Reminders, booking, follow-ups and calls', icon: SlidersHorizontal },
  { value: 'ai', label: 'AI', hint: 'Which AI model answers, and your own keys', icon: Sparkles },
  { value: 'budget', label: 'Budget', hint: 'Monthly spending limit and who used it', icon: Wallet },
  { value: 'team', label: 'People', hint: 'Teammates and invitations', icon: Users },
  { value: 'platform', label: 'Server', hint: 'Connections and health of this server', icon: Server },
];
const LABEL_OF = Object.fromEntries(SECTIONS.map((s) => [s.value, s.label])) as Record<SettingsTab, string>;

/** Type a word, jump to the card. Replaces the side menu while there is something typed. */
function SettingsSearch({ platformAdmin, onGo, query, setQuery }: { platformAdmin: boolean; onGo: (path: string) => void; query: string; setQuery: (q: string) => void }) {
  const uid = useId();
  const [active, setActive] = useState(0);
  const results = useMemo(() => searchSettings(query, { platformAdmin }), [query, platformAdmin]);
  useEffect(() => setActive(0), [query]);
  const typed = query.trim().length > 0;
  const go = (i: number) => {
    const hit = results[i];
    if (hit) onGo(entryPath(hit));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(active);
    } else if (e.key === 'Escape' && query) {
      e.preventDefault();
      setQuery('');
    }
  };
  return (
    <div>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
        <input
          type="search"
          role="combobox"
          aria-label="Search settings"
          aria-expanded={typed}
          aria-controls={`${uid}-results`}
          aria-activedescendant={typed && results[active] ? `${uid}-r${active}` : undefined}
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
          placeholder="Search settings"
          className="field-input w-full !pl-9 !pr-9 [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-faint hover:bg-panel2 hover:text-ink">
            <X size={14} />
          </button>
        )}
      </div>
      {typed && (
        <ul id={`${uid}-results`} role="listbox" aria-label="Matching settings" className="mt-2 space-y-1">
          {results.map((r, i) => (
            <li
              key={`${r.tab}-${r.id ?? ''}-${r.title}`}
              id={`${uid}-r${i}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => go(i)}
              className={clsx('cursor-pointer rounded-lg border px-3 py-2', i === active ? 'border-brand bg-brand-tint/40' : 'border-transparent hover:bg-panel2')}
            >
              <span className="block text-sm font-medium">{r.title}</span>
              <span className="block text-xs text-muted">{r.hint}</span>
              <span className="mt-0.5 block text-[11px] font-medium uppercase tracking-wide text-faint">{r.tab === 'profile' ? 'Your account' : `Settings · ${LABEL_OF[r.tab]}`}</span>
            </li>
          ))}
          {results.length === 0 && (
            <li className="rounded-lg px-3 py-3 text-sm text-muted" role="presentation">
              Nothing matches “{query.trim()}”. Try a different word, like “booking”, “api key” or “invite”.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

export default function Settings() {
  const { tab } = useParams();
  const { hash } = useLocation();
  const nav = useNavigate();
  const { user } = useSession();
  const { to, ws } = useWs();
  const [query, setQuery] = useState('');
  const top = useRef<HTMLDivElement>(null);
  const tabButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const firstRender = useRef(true);
  const sections = SECTIONS.filter((s) => s.value !== 'platform' || user?.isPlatformAdmin);
  const current = sections.find((s) => s.value === tab);

  // A link into a card (…/settings/features#booking) scrolls to it and marks it for a moment; a plain tab change starts at the top.
  useEffect(() => {
    if (!current) return;
    const wanted = hash ? decodeURIComponent(hash.slice(1)) : '';
    if (!wanted) {
      if (!firstRender.current) top.current?.scrollIntoView({ block: 'start' });
      firstRender.current = false;
      return;
    }
    firstRender.current = false;
    let tries = 0;
    let off: number | undefined;
    const timer = window.setInterval(() => {
      const el = document.getElementById(wanted);
      if (el) {
        window.clearInterval(timer);
        el.scrollIntoView({ block: 'start' });
        el.classList.add('flash-target');
        off = window.setTimeout(() => el.classList.remove('flash-target'), 1800);
      } else if (++tries > 40) {
        window.clearInterval(timer); // the card is not on this page (for example the person cannot see it): stay where we are
      }
    }, 75);
    return () => {
      window.clearInterval(timer);
      if (off) window.clearTimeout(off);
    };
  }, [current?.value, hash]); // eslint-disable-line react-hooks/exhaustive-deps

  if (tab === 'account') return <Navigate to={`${to('profile')}${hash}`} replace />;
  if (!current) return <Navigate to={to('settings/workspace')} replace />;

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const keys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const i = sections.findIndex((s) => s.value === current.value);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? sections.length - 1 : (i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1) + sections.length) % sections.length;
    const target = sections[next]!;
    nav(to(`settings/${target.value}`));
    tabButtons.current[target.value]?.focus();
  };
  const go = (path: string) => {
    setQuery('');
    nav(to(path));
  };

  return (
    <Page>
      <div ref={top} className="scroll-mt-6" />
      <PageHeader title="Settings" subtitle={ws.name} />
      <div className="grid gap-5 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10">
        <aside className="min-w-0 lg:sticky lg:top-6 lg:self-start">
          <SettingsSearch platformAdmin={Boolean(user?.isPlatformAdmin)} onGo={go} query={query} setQuery={setQuery} />
          <div role="tablist" aria-label="Settings sections" aria-orientation="vertical" className={clsx('-mx-4 mt-3 gap-1.5 overflow-x-auto px-4 pb-1 sm:-mx-8 sm:px-8 lg:mx-0 lg:mt-4 lg:flex-col lg:gap-1 lg:overflow-visible lg:p-0', query.trim() ? 'hidden' : 'flex')}>
            {sections.map((s) => {
              const on = s.value === current.value;
              const Icon = s.icon;
              return (
                <button
                  key={s.value}
                  ref={(el) => {
                    tabButtons.current[s.value] = el;
                  }}
                  role="tab"
                  type="button"
                  aria-label={s.label}
                  aria-selected={on}
                  aria-controls="settings-panel"
                  tabIndex={on ? 0 : -1}
                  onClick={() => nav(to(`settings/${s.value}`))}
                  onKeyDown={onTabKey}
                  className={clsx(
                    'flex shrink-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand lg:w-full lg:py-2.5',
                    on ? 'border-brand/40 bg-brand-tint/50 text-ink' : 'border-transparent text-muted hover:bg-panel2 hover:text-ink',
                  )}
                >
                  <Icon size={17} className={clsx('shrink-0', on ? 'text-brand' : 'text-faint')} aria-hidden />
                  <span className="min-w-0">
                    <span className={clsx('block whitespace-nowrap text-sm', on ? 'font-semibold' : 'font-medium')}>{s.label}</span>
                    <span className="hidden text-xs font-normal leading-snug text-muted lg:block">{s.hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </aside>
        <div id="settings-panel" role="tabpanel" aria-label={current.label} className="min-w-0 max-w-[46rem]">
          {current.value === 'workspace' && <WorkspaceTab />}
          {current.value === 'features' && <FeaturesTab />}
          {current.value === 'ai' && <AiTab />}
          {current.value === 'budget' && <BudgetTab />}
          {current.value === 'team' && <TeamTab />}
          {current.value === 'platform' && <PlatformTab />}
        </div>
      </div>
    </Page>
  );
}
