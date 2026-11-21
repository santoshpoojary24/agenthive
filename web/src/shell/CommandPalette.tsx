import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { Activity, BookOpen, Building2, CalendarCheck, Code2, Contact, CornerDownLeft, Home, Inbox, Moon, Monitor, Phone, Plug, Plus, Search, Settings, ShieldCheck, Sparkles, Sun, Users, Workflow } from 'lucide-react';
import { useWs } from '../lib/session';
import { usePrefs } from '../lib/prefs';
import { useWQuery } from '../lib/query';
import type { Agent } from '../lib/types';
import { StaffBadge } from '../ui/badge';

interface Item {
  id: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => void;
  group: string;
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { to, can } = useWs();
  const nav = useNavigate();
  const prefs = usePrefs();
  const agents = useWQuery<{ agents: Agent[] }>('/agents', { enabled: open });
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (open) {
      setQ('');
      setSel(0);
    }
  }, [open]);

  const items = useMemo<Item[]>(() => {
    const go = (p: string) => () => nav(to(p));
    const base: Item[] = [
      { id: 'home', label: 'Home', icon: <Home size={16} />, run: go(''), group: 'Go to' },
      { id: 'company', label: 'Your company', hint: 'Inbox, customers, bookings, calls, knowledge, your team', icon: <Building2 size={16} />, run: go('company'), group: 'Go to' },
      { id: 'inbox', label: 'Inbox', icon: <Inbox size={16} />, run: go('inbox'), group: 'Go to' },
      { id: 'approvals', label: 'Approvals', icon: <ShieldCheck size={16} />, run: go('approvals'), group: 'Go to' },
      { id: 'people', label: 'Customers', icon: <Contact size={16} />, run: go('people'), group: 'Go to' },
      { id: 'bookings', label: 'Bookings', icon: <CalendarCheck size={16} />, run: go('bookings'), group: 'Go to' },
      { id: 'team', label: 'Team', icon: <Users size={16} />, run: go('team'), group: 'Go to' },
      { id: 'calls', label: 'Calls', icon: <Phone size={16} />, run: go('calls'), group: 'Go to' },
      { id: 'knowledge', label: 'Knowledge', icon: <BookOpen size={16} />, run: go('knowledge'), group: 'Go to' },
      { id: 'apps', label: 'Apps', icon: <Plug size={16} />, run: go('apps'), group: 'Go to' },
      ...(can('admin') ? [{ id: 'assistant', label: 'Assistant', hint: 'Describe what you want and it builds the automation', icon: <Sparkles size={16} />, run: go('assistant'), group: 'Go to' } as Item] : []),
      { id: 'automations', label: 'Automations', icon: <Workflow size={16} />, run: go('automations'), group: 'Go to' },
      ...(can('member') ? [{ id: 'engineer', label: 'AI Engineer', hint: 'Say what to build; a team of AI roles writes and reviews the code', icon: <Code2 size={16} />, run: go('engineer'), group: 'Go to' } as Item] : []),
      { id: 'activity', label: 'Activity', icon: <Activity size={16} />, run: go('activity'), group: 'Go to' },
      { id: 'settings', label: 'Settings', icon: <Settings size={16} />, run: go('settings'), group: 'Go to' },
    ];
    const acts: Item[] = [];
    if (can('admin')) {
      acts.push({ id: 'hire', label: 'Hire an AI employee', icon: <Plus size={16} />, run: () => nav(to('team?hire=1')), group: 'Do something' });
      acts.push({ id: 'connect', label: 'Connect an app', icon: <Plus size={16} />, run: go('apps'), group: 'Do something' });
      acts.push({ id: 'ask-assistant', label: 'Build an automation with the Assistant', hint: 'Describe it in plain words', icon: <Sparkles size={16} />, run: go('assistant'), group: 'Do something' });
      acts.push({ id: 'new-auto', label: 'Create an automation', icon: <Plus size={16} />, run: () => nav(to('automations?new=1')), group: 'Do something' });
    }
    if (can('member')) acts.push({ id: 'vscode', label: 'Connect VS Code to the AI Engineer', icon: <Code2 size={16} />, run: () => nav(to('engineer?editors=1')), group: 'Do something' });
    if (can('member')) acts.push({ id: 'teach', label: 'Add to the knowledge base', icon: <Plus size={16} />, run: () => nav(to('knowledge?add=1')), group: 'Do something' });
    const people: Item[] = (agents.data?.agents ?? []).map((a) => ({ id: `a-${a.id}`, label: `Talk to ${a.name}`, hint: a.title, icon: <StaffBadge name={a.name} color={a.avatarColor} size={20} />, run: go(`team/${a.id}`), group: 'Your team' }));
    const look: Item[] = [
      { id: 'light', label: 'Light theme', icon: <Sun size={16} />, run: () => prefs.setTheme('light'), group: 'Appearance' },
      { id: 'dark', label: 'Dark theme', icon: <Moon size={16} />, run: () => prefs.setTheme('dark'), group: 'Appearance' },
      { id: 'system', label: 'Match my device', icon: <Monitor size={16} />, run: () => prefs.setTheme('system'), group: 'Appearance' },
    ];
    return [...acts, ...people, ...base, ...look];
  }, [agents.data, can, nav, to, prefs]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return items.filter((i) => i.group !== 'Appearance');
    return items.filter((i) => `${i.label} ${i.hint ?? ''} ${i.group}`.toLowerCase().includes(s));
  }, [items, q]);

  useEffect(() => {
    void setSel(0);
  }, [q]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;
  const choose = (i?: Item) => {
    if (!i) return;
    onClose();
    i.run();
  };
  let lastGroup = '';
  return createPortal(
    <div className="fixed inset-0 z-[70] grid place-items-start justify-items-center p-4 pt-[12vh]">
      <div className="absolute inset-0 bg-[#0b0e12]/55" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="pop-in relative w-full max-w-xl overflow-hidden rounded-xl border border-line bg-panel shadow-panel">
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <Search size={17} className="text-faint" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, shown.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                choose(shown[sel]);
              } else if (e.key === 'Escape') onClose();
            }}
            placeholder="Go to a page, talk to an employee, or start something…"
            className="h-12 flex-1 bg-transparent text-[15px] outline-none placeholder:text-faint"
            aria-label="Search"
          />
        </div>
        <ul ref={listRef} className="max-h-[52vh] overflow-y-auto py-1.5" role="listbox">
          {shown.length === 0 && <li className="px-4 py-8 text-center text-sm text-muted">Nothing matches “{q}”.</li>}
          {shown.map((i, idx) => {
            const head = i.group !== lastGroup ? ((lastGroup = i.group), <div className="px-4 pb-1 pt-2.5 text-xs font-medium text-faint">{i.group}</div>) : null;
            return (
              <li key={i.id} role="presentation">
                {head}
                <button data-idx={idx} role="option" aria-selected={idx === sel} onMouseMove={() => setSel(idx)} onClick={() => choose(i)} className={clsx('flex w-full items-center gap-3 px-4 py-2 text-left text-sm', idx === sel ? 'bg-brand-tint text-text' : 'text-text')}>
                  <span className="grid w-5 place-items-center text-muted">{i.icon}</span>
                  <span className="flex-1 truncate">{i.label}</span>
                  {i.hint && <span className="truncate text-[13px] text-faint">{i.hint}</span>}
                  {idx === sel && <CornerDownLeft size={14} className="text-faint" />}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
