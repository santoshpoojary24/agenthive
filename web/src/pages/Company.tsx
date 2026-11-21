import { Link } from 'react-router-dom';
import { Pin, PinOff, RotateCcw } from 'lucide-react';
import clsx from 'clsx';
import { useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import { COMPANY_ITEMS, resetSidebar, setRoster, togglePin, useSidebarPrefs, type CompanyItem } from '../lib/nav';
import { plural } from '../lib/format';
import { Button, ErrorState, Page, PageHeader, Panel, Skeleton, ToggleRow } from '../ui/kit';

interface Summary {
  inboxUnread: number;
  approvalsPending: number;
  customers: number;
  bookingsUpcoming: number;
  team: number;
  calls7d: number;
  missedCalls7d: number;
  knowledgeDocs: number;
}

/** One line per area: what is going on there right now. */
function statusLine(key: string, s: Summary): { text: string; attention: boolean } {
  switch (key) {
    case 'inbox':
      return s.inboxUnread ? { text: `${s.inboxUnread} unread`, attention: true } : { text: 'All caught up', attention: false };
    case 'approvals':
      return s.approvalsPending ? { text: `${s.approvalsPending} waiting for you`, attention: true } : { text: 'Nothing waiting', attention: false };
    case 'people':
      return { text: plural(s.customers, 'customer'), attention: false };
    case 'bookings':
      return { text: s.bookingsUpcoming ? `${s.bookingsUpcoming} coming up` : 'Nothing coming up', attention: false };
    case 'team':
      return { text: plural(s.team, 'AI employee'), attention: false };
    case 'calls':
      return s.missedCalls7d ? { text: `${s.missedCalls7d} missed this week`, attention: true } : { text: s.calls7d ? `${plural(s.calls7d, 'call')} this week` : 'No calls this week', attention: false };
    case 'knowledge':
      return { text: plural(s.knowledgeDocs, 'document'), attention: false };
    default:
      return { text: 'What happened lately', attention: false };
  }
}

function Card({ item, summary, pinned, onPin }: { item: CompanyItem; summary?: Summary; pinned: boolean; onPin: () => void }) {
  const { to } = useWs();
  const line = summary ? statusLine(item.key, summary) : null;
  return (
    <li className="group relative">
      <Link to={to(item.to)} className="row-hover flex h-full flex-col gap-3 rounded-[10px] border border-line bg-panel p-4 pr-12 transition-colors hover:border-line2">
        <span className="flex items-center gap-3">
          <span className={clsx('grid size-10 place-items-center rounded-lg', line?.attention ? (item.signal ? 'bg-signal-tint text-signal-ink' : 'bg-brand-tint text-brand') : 'bg-panel2 text-muted')}>
            <item.icon size={20} />
          </span>
          <span className="text-[1.05rem] font-semibold">{item.label}</span>
        </span>
        <span className="text-sm text-muted">{item.blurb}</span>
        <span className="mt-auto">
          {line ? <span className={clsx('text-sm font-medium', line.attention ? (item.signal ? 'text-signal-ink' : 'text-brand') : 'text-muted')}>{line.text}</span> : <Skeleton className="h-4 w-24" />}
        </span>
      </Link>
      <button
        type="button"
        onClick={onPin}
        aria-pressed={pinned}
        aria-label={pinned ? `Remove ${item.label} from the sidebar` : `Pin ${item.label} to the sidebar`}
        title={pinned ? 'Remove from the sidebar' : 'Pin to the sidebar'}
        className={clsx('absolute right-2.5 top-2.5 grid size-8 place-items-center rounded-md transition-colors hover:bg-panel2', pinned ? 'text-brand' : 'text-faint')}
      >
        {pinned ? <Pin size={16} fill="currentColor" /> : <PinOff size={16} />}
      </button>
    </li>
  );
}

export default function Company() {
  const { wid } = useWs();
  const prefs = useSidebarPrefs(wid);
  const q = useWQuery<Summary>('/company', { poll: 20_000 });
  return (
    <Page>
      <PageHeader
        title="Your company"
        subtitle="Everything about running your business, in one place. Pin the ones you use all day to the sidebar; the rest stay a click away here."
        actions={
          <Button variant="ghost" size="sm" icon={<RotateCcw size={15} />} onClick={() => resetSidebar(wid)} disabled={!prefs.pins.length && !prefs.roster}>
            Reset the sidebar
          </Button>
        }
      />
      {q.isError && <ErrorState error={q.error} retry={() => q.refetch()} />}
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Areas of your company">
        {COMPANY_ITEMS.map((i) => (
          <Card key={i.key} item={i} summary={q.data} pinned={prefs.pins.includes(i.key)} onPin={() => togglePin(wid, i.key)} />
        ))}
      </ul>
      <Panel className="mt-6">
        <ToggleRow
          checked={prefs.roster}
          onChange={(v) => setRoster(wid, v)}
          title="Show my AI employees in the sidebar"
          hint="Adds a short list under the menu with what each one is doing right now. Off by default to keep the sidebar short."
        />
      </Panel>
      <p className="mt-3 text-sm text-muted">These choices are saved on this device only.</p>
    </Page>
  );
}
