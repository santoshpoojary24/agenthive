import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CircleHelp, Clapperboard, Cpu, GitPullRequest, Lightbulb, MoreHorizontal, Plus, Send, Sparkles, Trash2, TrendingUp, Workflow, type LucideIcon } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import { guidedTourKey, workspaceOnboardingKey } from '../lib/onboarding';
import { store } from '../lib/storage';
import { SpotlightTour, type SpotlightTourStep, useSpotlightTour } from '../ui/SpotlightTour';
import { timeAgo } from '../lib/format';
import type { AutomationSummary, Issue } from '../lib/types';
import { Empty, ErrorState, IconButton, Loading, Page, PageHeader, Pill, Switch } from '../ui/kit';
import { Button } from '../ui/kit';
import { Menu, MenuItem, useConfirm } from '../ui/overlay';
import { IssuesModal } from './automations/IssuesModal';
import { NewAutomationModal } from './automations/NewAutomationModal';
import { useCatalog, useSetStatus } from './automations/hooks';
import { iconFor } from './automations/shared';
import { ArtFlow } from '../ui/art';

/** The themes of the idea gallery, shown on the page itself so people see what is possible without opening anything. */
const IDEA_TILES: { theme: string; title: string; text: string; icon: LucideIcon }[] = [
  { theme: 'trending', title: 'Trending', text: 'What most businesses set up first', icon: TrendingUp },
  { theme: 'video', title: 'YouTube Shorts & video', text: 'An idea, a video and an upload, every day', icon: Clapperboard },
  { theme: 'daily', title: 'Daily publishing', text: 'A post on Bluesky and Discord each morning', icon: Send },
  { theme: 'ai_models', title: 'Latest AI models', text: 'A weekly digest of what is new', icon: Cpu },
  { theme: 'ai_engineers', title: 'AI engineers', text: 'Digests and release notes from GitHub', icon: GitPullRequest },
  { theme: 'new', title: 'New this month', text: 'The newest ready-made ideas', icon: Lightbulb },
];

const AUTOMATION_TOUR: SpotlightTourStep[] = [
  { path: 'automations', target: 'automation-create', title: 'Create a workflow', description: 'Build one with the Assistant or start with a ready-made automation and edit it yourself.' },
  { path: 'automations', target: 'automation-ideas', title: 'Start with an idea', description: 'Browse examples by theme. Choosing one opens a setup flow; it does not turn the automation on.' },
];

function IdeaStrip({ onOpen }: { onOpen: (theme: string) => void }) {
  return (
    <section className="mt-8" aria-labelledby="ideas-h">
      <h2 id="ideas-h" className="font-display text-lg font-semibold">
        Get ideas
      </h2>
      <p className="mb-3 text-sm text-muted">Ready-made automations, grouped by what you want to do. Pick one and it is set up in a minute.</p>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {IDEA_TILES.map((t) => (
          <li key={t.theme}>
            <button type="button" onClick={() => onOpen(t.theme)} data-idea={t.theme} data-tour={t.theme === 'trending' ? 'automation-ideas' : undefined} className="row-hover flex h-full w-full items-start gap-3 rounded-xl border border-line bg-panel p-3.5 text-left transition-colors hover:border-line2">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-tint text-brand">
                <t.icon size={18} />
              </span>
              <span>
                <span className="block font-semibold">{t.title}</span>
                <span className="block text-sm text-muted">{t.text}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface ListResponse {
  automations: AutomationSummary[];
  stats: { runs7d: number; succeeded7d: number; failed7d: number; active: number };
}

export default function Automations() {
  const { api, to, can, wid } = useWs();
  const { user } = useSession();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const confirm = useConfirm();
  const q = useWQuery<ListResponse>('/automations', { poll: 10_000 });
  const catalog = useCatalog();
  const [problems, setProblems] = useState<{ id: string; issues: Issue[] } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const setStatus = useSetStatus((id, issues) => setProblems({ id, issues }));
  const remove = useAction((id: string) => api.del(`/automations/${id}`), { invalidate: ['/automations'], success: 'Automation deleted.' });
  const admin = can('admin');
  const tour = useSpotlightTour(guidedTourKey('automations', user?.id, wid), can('admin') && store.get(workspaceOnboardingKey(wid)) !== 'active');
  const newOpen = sp.get('new') === '1' && admin;
  const openIdeas = (theme: string) => setSp(new URLSearchParams({ new: '1', theme }), { replace: true });
  const closeNew = () => {
    const n = new URLSearchParams(sp);
    n.delete('new');
    n.delete('theme');
    setSp(n, { replace: true });
  };

  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const { automations, stats } = q.data!;
  const defs = new Map((catalog.data?.nodes ?? []).map((n) => [n.type, n]));
  const create = admin ? (
    <span data-tour="automation-create" className="flex flex-wrap items-center gap-2">
      <Button icon={<Sparkles size={16} />} onClick={() => nav(to('assistant'))} title="Describe what you want and the Assistant builds it">
        Build with the Assistant
      </Button>
      <Button variant="primary" icon={<Plus size={16} />} onClick={() => setSp(new URLSearchParams({ new: '1' }), { replace: true })}>
        New automation
      </Button>
    </span>
  ) : undefined;

  return (
    <Page>
      <PageHeader
        title="Automations"
        subtitle="Workflows that start on their own: when a customer messages you, a form is submitted, or the clock strikes nine."
        actions={
          admin ? (
            <div className="flex flex-wrap items-center gap-2">
              {create}
              <Button size="sm" icon={<CircleHelp size={15} />} onClick={tour.replay}>How it works</Button>
            </div>
          ) : undefined
        }
      />
      {automations.length > 0 && (
        <p className="mb-5 max-w-[70ch] text-[15px] text-muted">
          <span className="num text-text">{stats.active}</span> {stats.active === 1 ? 'automation is' : 'automations are'} on. In the last 7 days they ran <span className="num text-text">{stats.runs7d}</span> {stats.runs7d === 1 ? 'time' : 'times'}
          {stats.failed7d > 0 ? (
            <>
              , and <span className="num text-danger">{stats.failed7d}</span> failed.
            </>
          ) : stats.runs7d > 0 ? (
            ', and none failed.'
          ) : (
            '.'
          )}
        </p>
      )}
      {automations.length === 0 ? (
        <div className="rounded-[10px] border border-dashed border-line2 bg-panel">
          <Empty art={<ArtFlow />} title="No automations yet" action={create}>
            An automation reacts to something, like a new Instagram message, and gets work done without you. Start with a ready-made one and change it on the canvas.
          </Empty>
        </div>
      ) : (
        <ul className="stagger divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
          {automations.map((a) => {
            const def = defs.get(a.triggerType);
            const Icon = iconFor(def?.icon);
            const on = a.status === 'active';
            return (
              <li key={a.id} className="flex items-center gap-3 pr-3 sm:gap-4 sm:pr-4">
                <Link to={to(`automations/${a.id}`)} className="row-hover flex min-w-0 flex-1 items-center gap-3.5 py-[var(--row-pad)] pl-4 sm:pl-5">
                  <span className="grid size-10 shrink-0 place-items-center rounded-[10px]" style={{ background: `${def?.color ?? '#64748b'}22`, color: def?.color ?? '#64748b' }}>
                    <Icon size={19} />
                  </span>
                  <span className="min-w-0 flex-1 py-1">
                    <span className="block truncate font-display text-[1.05rem] font-semibold">{a.name}</span>
                    <span className="block truncate text-sm text-muted">{a.triggerSummary || a.description || 'Not set up yet'}</span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[13px] text-faint">
                      <span>{a.runs7d === 0 ? 'No runs this week' : `${a.runs7d} ${a.runs7d === 1 ? 'run' : 'runs'} this week`}</span>
                      {a.failed7d > 0 && <span className="font-medium text-danger">{a.failed7d} failed</span>}
                      {a.lastRunAt && <span>Last run {timeAgo(a.lastRunAt)}</span>}
                      {on && a.nextRunAt && <span>Next run {timeAgo(a.nextRunAt)}</span>}
                    </span>
                  </span>
                </Link>
                <div className="flex shrink-0 items-center gap-3">
                  {a.status === 'draft' && <Pill>Draft</Pill>}
                  <Switch
                    checked={on}
                    disabled={!admin || (setStatus.isPending && pending === a.id)}
                    label={on ? `Pause ${a.name}` : `Turn on ${a.name}`}
                    onChange={(v) => {
                      setPending(a.id);
                      setStatus.mutate({ id: a.id, status: v ? 'active' : 'paused' });
                    }}
                  />
                  {admin && (
                    <Menu
                      trigger={({ toggle, props }) => (
                        <IconButton label={`More actions for ${a.name}`} onClick={toggle} {...props}>
                          <MoreHorizontal size={18} />
                        </IconButton>
                      )}
                    >
                      {(close) => (
                        <>
                          <MenuItem
                            onClick={() => {
                              close();
                              nav(to(`automations/${a.id}`));
                            }}
                          >
                            Open editor
                          </MenuItem>
                          <MenuItem
                            danger
                            icon={<Trash2 size={15} />}
                            onClick={async () => {
                              close();
                              if (await confirm({ title: `Delete “${a.name}”?`, body: 'Its run history is deleted too, and any webhook URL stops working. This cannot be undone.', confirm: 'Delete automation', danger: true })) remove.mutate(a.id);
                            }}
                          >
                            Delete
                          </MenuItem>
                        </>
                      )}
                    </Menu>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {admin && <IdeaStrip onOpen={openIdeas} />}
      <NewAutomationModal open={newOpen} onClose={closeNew} initialTheme={sp.get('theme') ?? undefined} />
      <IssuesModal open={!!problems} onClose={() => setProblems(null)} automationId={problems?.id} issues={problems?.issues ?? []} />
      <SpotlightTour open={tour.open} onClose={tour.dismiss} steps={AUTOMATION_TOUR} />
    </Page>
  );
}
