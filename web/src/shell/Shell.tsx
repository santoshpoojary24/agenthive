import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { BellRing, Building2, Code2, Check, ChevronsUpDown, Home, LayoutGrid, LogOut, Menu as MenuIcon, Monitor, Moon, PanelLeftClose, PanelLeftOpen, PauseCircle, Plug, Plus, Search, Settings, ShieldCheck, Sparkles, Sun, Workflow, type LucideIcon } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { usePrefs } from '../lib/prefs';
import { useBrandTheme } from '../lib/brand';
import { useAction, useWQuery } from '../lib/query';
import type { Agent, Notification } from '../lib/types';
import { timeAgo } from '../lib/format';
import { Button, IconButton, Kbd, Loading, Notice } from '../ui/kit';
import { Menu, MenuDivider, MenuItem } from '../ui/overlay';
import { StaffBadge, PersonBadge } from '../ui/badge';
import { CommandPalette } from './CommandPalette';
import { AssistantLauncher } from './AssistantLauncher';
import { WorkspaceOnboarding } from './WorkspaceOnboarding';
import { CurrencySwitcher } from '../ui/CurrencySwitcher';
import { CreditsWallet } from './CreditsWallet';
import { useCurrency } from '../lib/currency';
import { COMPANY_ITEMS, isCompanyPath, useSidebarPrefs } from '../lib/nav';
import { isLive, statusLabel, type EngSession } from '../lib/engineer';
import { useToast } from '../ui/toast';

// The left bar is kept short on purpose: everything about running the business lives under "Your company" (a hub page), and
// the person can pin the few they use all day to the bar (see lib/nav.ts).
const NAV_TOP = [
  { to: '', label: 'Home', icon: Home, end: true },
  { to: 'assistant', label: 'Assistant', icon: Sparkles },
];
const NAV_BOTTOM = [
  { to: 'automations', label: 'Automations', icon: Workflow },
  { to: 'engineer', label: 'AI Engineer', icon: Code2 },
  { to: 'apps', label: 'Apps', icon: Plug },
];

function RailLink({ to: rel, label, icon: Icon, end, count, signal, collapsed, forceActive, nested }: { to: string; label: string; icon: LucideIcon; end?: boolean; count?: number; signal?: boolean; collapsed: boolean; forceActive?: boolean; nested?: boolean }) {
  const { to } = useWs();
  return (
    <NavLink to={to(rel)} end={end} title={label} className={({ isActive }) => clsx('group relative flex items-center gap-3 rounded-lg py-2 text-[14px] font-medium transition-colors', nested && !collapsed ? 'ml-3 px-2.5 text-[13.5px]' : 'px-2.5', isActive || forceActive ? 'bg-[var(--rail-active)] text-white' : 'text-[var(--rail-text)] hover:bg-[var(--rail-hover)]', collapsed && 'justify-center')}>
      {({ isActive }) => {
        const on = isActive || !!forceActive;
        return (
          <>
            {on && <span className="nav-dot absolute -left-3 top-2 bottom-2 w-[3px] rounded-r-full bg-brand" aria-hidden />}
            <Icon size={nested ? 16 : 18} strokeWidth={1.9} className={clsx('transition-transform duration-200', !on && 'group-hover:translate-x-px')} />
            {!collapsed && <span className="flex-1">{label}</span>}
            {!!count && (!collapsed ? <span className={clsx('rounded-full px-1.5 text-[11.5px] font-semibold', signal ? 'bg-signal text-[#2b1c00]' : 'bg-white/15 text-white')}>{count}</span> : <span className={clsx('absolute right-1.5 top-1 size-2 rounded-full', signal ? 'bg-signal' : 'bg-brand')} />)}
          </>
        );
      }}
    </NavLink>
  );
}

function Logo({ small }: { small?: boolean }) {
  const { ws } = useWs();
  const name = ws.brand?.name?.trim() || 'AgentHive';
  return (
    <span className="flex items-center gap-2.5">
      <span className="grid size-8 place-items-center rounded-[9px] bg-brand">
        <svg viewBox="0 0 32 32" width="20" height="20" aria-hidden>
          <path d="M16 6.5l8 4.6v9.8l-8 4.6-8-4.6v-9.8z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
          <circle cx="16" cy="16" r="2.7" fill="#F2A516" />
        </svg>
      </span>
      {!small && <span className="truncate font-display text-[1.15rem] font-semibold tracking-tight text-white">{name}</span>}
    </span>
  );
}

function WorkspaceSwitcher({ collapsed }: { collapsed: boolean }) {
  const { ws } = useWs();
  const { workspaces } = useSession();
  const nav = useNavigate();
  return (
    <Menu
      align="left"
      width="w-64"
      trigger={({ toggle, props }) => (
        <button onClick={toggle} {...props} className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--rail-hover)]" aria-label={`Workspace: ${ws.name}. Switch workspace`}>
          <StaffBadge name={ws.name} color="#2c333d" size={32} />
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-semibold text-white">{ws.name}</span>
                <span className="block truncate text-xs text-[var(--rail-dim)]">{ws.businessType || 'Workspace'}</span>
              </span>
              <ChevronsUpDown size={15} className="shrink-0 text-[var(--rail-dim)]" />
            </>
          )}
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="px-3 pb-1 pt-1.5 text-xs text-muted">Your workspaces</div>
          {workspaces.map((w) => (
            <MenuItem
              key={w.id}
              active={w.id === ws.id}
              icon={<StaffBadge name={w.name} color="#2c333d" size={22} />}
              onClick={() => {
                close();
                nav(`/w/${w.id}`);
              }}
            >
              <span className="min-w-0 flex-1 truncate">{w.name}</span>
              {w.id === ws.id && <Check size={15} className="text-brand" />}
            </MenuItem>
          ))}
          <MenuDivider />
          {workspaces.length > 1 && (
            <MenuItem
              icon={<LayoutGrid size={16} />}
              onClick={() => {
                close();
                nav('/agency');
              }}
            >
              Overview of all workspaces
            </MenuItem>
          )}
          <MenuItem
            icon={<Plus size={16} />}
            onClick={() => {
              close();
              nav('/welcome?new=1');
            }}
          >
            New workspace
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

function Roster({ collapsed }: { collapsed: boolean }) {
  const { to } = useWs();
  const q = useWQuery<{ agents: Agent[] }>('/agents', { poll: 8000 });
  const agents = q.data?.agents ?? [];
  if (!agents.length) return null;
  return (
    <div className="mt-5">
      {!collapsed && <div className="px-3 pb-1.5 text-xs font-medium text-[var(--rail-dim)]">Your team</div>}
      <ul className="space-y-0.5">
        {agents.slice(0, 8).map((a) => (
          <li key={a.id}>
            <NavLink to={to(`team/${a.id}`)} title={`${a.name}, ${a.title}`} className={({ isActive }) => clsx('flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13.5px] transition-colors', isActive ? 'bg-[var(--rail-active)] text-white' : 'text-[var(--rail-text)] hover:bg-[var(--rail-hover)]')}>
              <StaffBadge name={a.name} color={a.avatarColor} size={26} status={a.activity} />
              {!collapsed && (
                <span className="min-w-0 flex-1">
                  <span className="block truncate leading-tight">{a.name}</span>
                  <span className="block truncate text-[11.5px] leading-tight text-[var(--rail-dim)]">{a.activity === 'working' ? 'Working now' : a.activity === 'waiting' ? 'Waiting for you' : a.activity === 'paused' ? 'Paused' : a.title}</span>
                </span>
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RailBody({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { to, counts, wid, can } = useWs();
  const { user } = useSession();
  const prefs = usePrefs();
  const nav = useNavigate();
  const session = useSession();
  const side = useSidebarPrefs(wid);
  const { pathname } = useLocation();
  const engQ = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', {
    enabled: can('member'),
    poll: (q: any) => (q?.state?.data?.sessions?.some((s: EngSession) => isLive(s.status)) ? 2500 : 15_000),
    refetchIntervalInBackground: true,
  } as any);
  const liveEng = (engQ.data?.sessions ?? []).filter((s) => isLive(s.status));
  const engWaiting = liveEng.some((s) => s.status === 'awaiting_answer');
  const pinned = side.pins.map((k) => COMPANY_ITEMS.find((i) => i.key === k)).filter((i): i is (typeof COMPANY_ITEMS)[number] => !!i);
  // Counts of pinned items show on their own row; the rest are added up on "Your company" so nothing that needs you is hidden.
  const unpinned = COMPANY_ITEMS.filter((i) => !side.pins.includes(i.key));
  const companyBadge = unpinned.reduce((n, i) => n + (i.count ? counts[i.count] : 0), 0);
  const companySignal = unpinned.some((i) => i.signal && i.count && counts[i.count] > 0);
  const rel = pathname.split('/').slice(3).join('/');
  const companyActive = rel === 'company' || (isCompanyPath(rel) && !pinned.some((i) => rel.split('/')[0] === i.to));
  return (
    <div className="flex h-full flex-col">
      <div className="px-3 pt-4">
        <div className={clsx('mb-3 px-1', collapsed && 'flex justify-center')}>
          <Logo small={collapsed} />
        </div>
        <WorkspaceSwitcher collapsed={collapsed} />
      </div>
      <nav className="mt-4 min-h-0 flex-1 overflow-y-auto px-3 pb-3" aria-label="Main" onClick={onNavigate}>
        <ul className="space-y-0.5">
          {NAV_TOP.map((n) => (
            <li key={n.label}>
              <RailLink {...n} collapsed={collapsed} />
            </li>
          ))}
          <li>
            <RailLink to="company" label="Your company" icon={Building2} count={companyBadge} signal={companySignal} forceActive={companyActive} collapsed={collapsed} />
          </li>
          {pinned.map((i) => (
            <li key={i.key}>
              <RailLink to={i.to} label={i.label} icon={i.icon} count={i.count ? counts[i.count] : 0} signal={i.signal} collapsed={collapsed} nested />
            </li>
          ))}
          {NAV_BOTTOM.map((n) => (
            <li key={n.label}>
              <RailLink
                {...n}
                count={n.to === 'engineer' ? liveEng.length || undefined : undefined}
                signal={n.to === 'engineer' && engWaiting}
                collapsed={collapsed}
              />
            </li>
          ))}
        </ul>
        {side.roster && (
          <div onClick={onNavigate}>
            <Roster collapsed={collapsed} />
          </div>
        )}
      </nav>
      <div className="space-y-0.5 border-t border-[var(--rail-line)] p-3">
        <NavLink to={to('settings')} onClick={onNavigate} title="Settings" className={({ isActive }) => clsx('flex items-center gap-3 rounded-lg px-2.5 py-2 text-[14px] font-medium transition-colors', isActive ? 'bg-[var(--rail-active)] text-white' : 'text-[var(--rail-text)] hover:bg-[var(--rail-hover)]', collapsed && 'justify-center')}>
          <Settings size={18} strokeWidth={1.9} />
          {!collapsed && 'Settings'}
        </NavLink>
        <Menu
          align="left"
          width="w-60"
          trigger={({ toggle, props }) => (
            <button onClick={toggle} {...props} className={clsx('flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--rail-hover)]', collapsed && 'justify-center')} aria-label="Account menu">
              <PersonBadge name={user?.name ?? '?'} size={28} />
              {!collapsed && (
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium text-white">{user?.name}</span>
                  <span className="block truncate text-[11.5px] text-[var(--rail-dim)]">{user?.email}</span>
                </span>
              )}
            </button>
          )}
        >
          {(close) => (
            <>
              <div className="px-3 pb-1 pt-1.5 text-xs text-muted">Appearance</div>
              {([['light', 'Light', Sun], ['dark', 'Dark', Moon], ['system', 'Match my device', Monitor]] as const).map(([v, l, I]) => (
                <MenuItem key={v} active={prefs.theme === v} icon={<I size={16} />} onClick={() => prefs.setTheme(v)}>
                  {l}
                  {prefs.theme === v && <Check size={15} className="ml-auto text-brand" />}
                </MenuItem>
              ))}
              <MenuItem icon={<Search size={16} />} onClick={() => prefs.setDensity(prefs.density === 'compact' ? 'comfortable' : 'compact')}>
                {prefs.density === 'compact' ? 'Switch to roomy spacing' : 'Switch to compact spacing'}
              </MenuItem>
              <MenuDivider />
              <MenuItem
                icon={<Settings size={16} />}
                onClick={() => {
                  close();
                  nav(to('settings/account'));
                }}
              >
                Your account
              </MenuItem>
              <MenuItem
                icon={<ShieldCheck size={16} />}
                onClick={() => {
                  close();
                  nav('/consent');
                }}
              >
                Cookies & DPDP Consent
              </MenuItem>
              <MenuItem
                danger
                icon={<LogOut size={16} />}
                onClick={async () => {
                  close();
                  await session.logout();
                  nav('/login');
                }}
              >
                Sign out
              </MenuItem>
            </>
          )}
        </Menu>
        <button onClick={() => prefs.setRailCollapsed(!prefs.railCollapsed)} className="hidden w-full items-center gap-3 rounded-lg px-2.5 py-2 text-[13px] text-[var(--rail-dim)] transition-colors hover:bg-[var(--rail-hover)] hover:text-white lg:flex" aria-label={prefs.railCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          {prefs.railCollapsed ? <PanelLeftOpen size={18} className="mx-auto" /> : (<><PanelLeftClose size={18} /> Collapse</>)}
        </button>
      </div>
    </div>
  );
}

function Notifications() {
  const { api, to, wid } = useWs();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['w', wid, '/notifications'], queryFn: () => api.get<{ notifications: Notification[]; unread: number }>('/notifications'), refetchInterval: 10000 });
  const read = useAction((id?: string) => api.post('/notifications/read', { id }), { invalidate: ['/notifications', ''] });
  const unread = q.data?.unread ?? 0;
  return (
    <Menu
      width="w-[22rem] max-w-[calc(100vw-2rem)]"
      trigger={({ toggle, props }) => (
        <IconButton label={unread ? `Notifications, ${unread} unread` : 'Notifications'} onClick={toggle} {...props} className="relative">
          <BellRing size={19} />
          {unread > 0 && <span className="absolute right-1.5 top-1.5 size-2.5 rounded-full border-2 border-bg bg-signal" />}
        </IconButton>
      )}
    >
      {(close) => (
        <div>
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            {unread > 0 && (
              <button className="text-[13px] text-brand hover:underline" onClick={() => read.mutate(undefined)}>
                Mark all read
              </button>
            )}
          </div>
          <ul className="max-h-[24rem] overflow-y-auto">
            {(q.data?.notifications ?? []).length === 0 && <li className="px-3 py-8 text-center text-sm text-muted">Nothing new. Your team will tell you here when something needs you.</li>}
            {(q.data?.notifications ?? []).map((n) => (
              <li key={n.id}>
                <button
                  className={clsx('flex w-full gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-panel2', !n.readAt && 'bg-brand-tint/40')}
                  onClick={() => {
                    if (!n.readAt) read.mutate(n.id);
                    close();
                    if (n.link) nav(to(n.link));
                  }}
                >
                  <span className={clsx('mt-1.5 size-2 shrink-0 rounded-full', n.readAt ? 'bg-transparent' : 'bg-brand')} />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium leading-snug">{n.title}</span>
                    {n.body && <span className="mt-0.5 line-clamp-2 block text-[13px] text-muted">{n.body}</span>}
                    <span className="mt-0.5 block text-xs text-faint">{timeAgo(n.createdAt)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Menu>
  );
}

export function Shell() {
  const { ws, can, api, to } = useWs();
  const prefs = usePrefs();
  const toast = useToast();
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const { pathname } = useLocation();
  const engQ = useWQuery<{ sessions: EngSession[] }>('/engineer/sessions', {
    enabled: can('member'),
    poll: (q: any) => (q?.state?.data?.sessions?.some((s: EngSession) => isLive(s.status)) ? 2500 : 15_000),
    refetchIntervalInBackground: true,
  } as any);
  const liveEng = (engQ.data?.sessions ?? []).filter((s) => isLive(s.status));
  const primaryEng = liveEng[0];
  const trackedRef = useRef<Map<string, EngSession['status']>>(new Map());
  useEffect(() => {
    const sessions = engQ.data?.sessions ?? [];
    const prev = trackedRef.current;
    if (prev.size > 0) {
      for (const s of sessions) {
        const before = prev.get(s.id);
        if (before === 'running' && s.status !== 'running' && !pathname.includes(`/engineer/${s.id}`)) {
          if (s.status === 'done') toast.show(`AI Engineer finished: ${s.title}`, 'ok');
          else if (s.status === 'awaiting_answer') toast.show(`AI Engineer needs your answers: ${s.title}`, 'info');
          else if (s.status === 'failed') toast.show(`AI Engineer stopped: ${s.title}`, 'error');
        }
      }
    }
    const next = new Map<string, EngSession['status']>();
    for (const s of sessions) next.set(s.id, s.status);
    trackedRef.current = next;
  }, [engQ.data?.sessions, pathname, toast]);
  // One transition per page, not per tab or per open conversation.
  const pageKey = useMemo(() => {
    const seg = pathname.split('/');
    return seg.slice(0, 4).join('/') + (['team', 'automations', 'settings'].includes(seg[3] ?? '') ? `/${seg[4] ?? ''}` : '');
  }, [pathname]);
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [pageKey]);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 6);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  const loc = useLocation();
  const toggle = useAction((pause: boolean) => api.post(pause ? '/pause' : '/resume'), { invalidate: [''], success: (_r, p) => (p ? 'Everything is paused. No AI employee will act until you resume.' : 'Your team is back to work.') });

  useEffect(() => {
    void setDrawer(false);
  }, [loc.pathname]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  const currency = useCurrency(); // amounts are drawn with money(): a new currency redraws the page
  const brand = useBrandTheme();
  useEffect(() => {
    document.title = `${ws.name} · ${brand.name || 'AgentHive'}`;
  }, [ws.name, brand.name]);

  const collapsed = prefs.railCollapsed;
  const railW = useMemo(() => (collapsed ? 'lg:w-[72px]' : 'lg:w-[256px]'), [collapsed]);
  return (
    <div className="min-h-dvh lg:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-panel focus:px-3 focus:py-2">
        Skip to content
      </a>
      <aside className={clsx('sticky top-0 hidden h-dvh shrink-0 bg-rail transition-[width] duration-150 lg:block', railW)}>
        <RailBody collapsed={collapsed} />
      </aside>

      {drawer && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-[#0b0e12]/60" onClick={() => setDrawer(false)} aria-hidden />
          <div className="sheet-in absolute inset-y-0 left-0 w-[280px] max-w-[86vw] bg-rail">
            <RailBody collapsed={false} onNavigate={() => setDrawer(false)} />
          </div>
        </div>
      )}

      <div className="min-w-0 flex-1">
        <div className={clsx('sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-line bg-bg/90 px-3 backdrop-blur transition-shadow duration-200 sm:px-6', scrolled && 'topbar-shadow')}>
          <IconButton label="Open menu" className="lg:hidden" onClick={() => setDrawer(true)}>
            <MenuIcon size={20} />
          </IconButton>
          <button onClick={() => setPalette(true)} className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-line bg-panel px-3 text-left text-sm text-faint transition-colors hover:border-line2 sm:max-w-md sm:flex-none sm:basis-[26rem]" aria-label="Search or jump to…">
            <Search size={16} />
            <span className="flex-1 truncate">Search or jump to…</span>
            <span className="hidden gap-1 sm:flex">
              <Kbd>Ctrl</Kbd>
              <Kbd>K</Kbd>
            </span>
          </button>
          <div className="ml-auto flex items-center gap-1">
            {primaryEng && !pathname.includes(`/engineer/${primaryEng.id}`) && (
              <Link
                to={to(`engineer/${primaryEng.id}`)}
                data-testid="shell-eng-live"
                className="inline-flex max-w-[10.5rem] items-center gap-1.5 rounded-full border border-brand/35 bg-brand-tint/60 px-2.5 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand-tint sm:max-w-[15rem]"
                title={`AI Engineer working: ${primaryEng.title}`}
              >
                <span className="size-2 shrink-0 rounded-full bg-brand live-dot" aria-hidden />
                <span className="truncate">{statusLabel(primaryEng)}</span>
              </Link>
            )}
            {can('admin') && !ws.paused && (
              <Button size="sm" variant="ghost" icon={<PauseCircle size={16} />} onClick={() => toggle.mutate(true)} className="hidden sm:inline-flex" title="Stop every AI employee and automation immediately">
                Pause all
              </Button>
            )}
            <CreditsWallet />
            <CurrencySwitcher />
            <Notifications />
          </div>
        </div>
        {ws.paused && (
          <div className="px-3 pt-3 sm:px-6">
            <Notice tone="signal" title="Your AI team is paused" action={can('admin') ? <Button size="sm" variant="signal" loading={toggle.isPending} onClick={() => toggle.mutate(false)}>Resume work</Button> : undefined}>
              No employee will reply, act or run automations until this is resumed. Messages that arrive in the meantime are kept in your inbox.
            </Notice>
          </div>
        )}
        <main id="main" tabIndex={-1} className="outline-none">
          <div key={`${pageKey}|${currency.key}`} className="page-enter">
            <Suspense fallback={<Loading />}>
              <Outlet />
            </Suspense>
          </div>
          <footer className="mt-8 border-t border-line px-4 py-3 text-xs text-faint sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>DPDP Act 2023 (India) · GDPR / UK GDPR · US Privacy Choices</span>
              <div className="flex flex-wrap gap-4">
                <Link to="/cookies" className="hover:text-ink hover:underline">Cookie choices &amp; Opt-out</Link>
                <Link to="/consent" className="hover:text-ink hover:underline">Privacy &amp; Data Rights</Link>
                <Link to="/privacy" className="hover:text-ink hover:underline">Privacy Policy</Link>
                <Link to="/terms" className="hover:text-ink hover:underline">Terms</Link>
              </div>
            </div>
          </footer>
        </main>
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
      <AssistantLauncher />
      <WorkspaceOnboarding />
    </div>
  );
}
