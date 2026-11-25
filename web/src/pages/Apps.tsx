import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CircleHelp, ChevronRight, Search } from 'lucide-react';
import { useSession, useWs } from '../lib/session';
import { useWQuery } from '../lib/query';
import { guidedTourKey, workspaceOnboardingKey } from '../lib/onboarding';
import { store } from '../lib/storage';
import type { Agent, AppDef, Connection } from '../lib/types';
import { timeAgo } from '../lib/format';
import { Button, Empty, ErrorState, Input, Loading, Notice, Page, PageHeader, Pill } from '../ui/kit';
import { AppIcon, StatusPill } from '../ui/badge';
import { useToast } from '../ui/toast';
import { BadgeStack, connectionName, oauthLabel, useOAuthStart, type AppsResponse } from './apps/shared';
import { ConnectModal } from './apps/ConnectModal';
import { ManageSheet } from './apps/ManageSheet';
import { ArtApps } from '../ui/art';
import { SpotlightTour, type SpotlightTourStep, useSpotlightTour } from '../ui/SpotlightTour';

const APPS_TOUR: SpotlightTourStep[] = [
  { path: 'apps', target: 'apps-overview', title: 'Connect the tools you use', description: 'Connected apps let your AI team work with your business tools. You stay in control of which apps are connected.' },
  { path: 'apps', target: 'apps-search', title: 'Find an app', description: 'Search the catalog or browse by category. Some apps need an administrator to connect them.' },
  { path: 'apps', target: 'apps-first-entry', title: 'Connect only what you need', description: 'Choose an app to review its connection options. Assign it to the employees who should use it.' },
];

export default function Apps() {
  const { can, to, wid } = useWs();
  const { user } = useSession();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const q = useWQuery<AppsResponse>('/apps', { poll: 15000 });
  const agentsQ = useWQuery<{ agents: Agent[] }>('/agents');
  const oauth = useOAuthStart();
  const [search, setSearch] = useState('');
  const [tokenFor, setTokenFor] = useState<AppDef | null>(null);
  const [manageId, setManageId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const handled = useRef(false);
  const tour = useSpotlightTour(guidedTourKey('apps', user?.id, wid), can('member') && store.get(workspaceOnboardingKey(wid)) !== 'active');

  const agents = agentsQ.data?.agents ?? [];
  const catalog = q.data?.catalog ?? [];
  // Keep legacy connections for removed providers in storage, but don't offer unsupported apps in the UI.
  const connections = (q.data?.connections ?? []).filter((c) => catalog.some((app) => app.key === c.provider));

  // Deep link from elsewhere (for example the Inbox status strip): open that app's panel, then clean the URL.
  useEffect(() => {
    const m = sp.get('manage');
    if (!m || !q.data) return;
    if (connections.some((c) => c.id === m)) setManageId(m);
    const n = new URLSearchParams(sp);
    n.delete('manage');
    setSp(n, { replace: true });
  }, [q.data, sp, setSp, connections]);

  // Coming back from a provider's sign-in page: say what happened, open the new app, clean the URL.
  useEffect(() => {
    if (handled.current || !q.data) return;
    const connected = sp.get('connected');
    const err = sp.get('connect_error');
    if (!connected && !err) return;
    handled.current = true;
    if (err) setErrorBanner(err);
    if (connected) {
      const notice = sp.get('notice');
      toast.show(notice || `${catalog.find((c) => c.key === connected)?.name ?? connected} is connected.`, 'ok');
      const newest = [...connections].filter((c) => c.provider === connected).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (newest) setManageId(newest.id);
    }
    const n = new URLSearchParams(sp);
    ['connected', 'connect_error', 'notice'].forEach((k) => n.delete(k));
    setSp(n, { replace: true });
  }, [q.data, sp, setSp, toast, catalog, connections]);

  const groups = useMemo(() => {
    const s = search.trim().toLowerCase();
    const filtered = catalog.filter((a) => !s || `${a.name} ${a.description} ${a.category}`.toLowerCase().includes(s));
    const m = new Map<string, AppDef[]>();
    for (const a of filtered) m.set(a.category, [...(m.get(a.category) ?? []), a]);
    return [...m.entries()];
  }, [catalog, search]);

  if (q.isLoading) return <Loading variant="cards" />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;

  const connect = (def: AppDef) => {
    if (def.connect.oauth?.ready) void oauth.start(def.key);
    else setTokenFor(def);
  };
  const managed = connections.find((c) => c.id === manageId);
  const defOf = (p: string) => catalog.find((c) => c.key === p);
  const connectedProviders = new Set(connections.map((c) => c.provider));

  return (
    <Page>
      <div data-tour="apps-overview">
        <PageHeader
          title="Apps"
          subtitle="Connect the tools your business already uses. Your AI employees can then use them for you, within the limits you set."
          actions={<Button size="sm" icon={<CircleHelp size={15} />} onClick={tour.replay}>How it works</Button>}
        />
      </div>
      {errorBanner && (
        <Notice tone="danger" title="That did not connect" className="mb-5" action={<Button size="sm" onClick={() => setErrorBanner(null)}>Dismiss</Button>}>
          {errorBanner}
        </Notice>
      )}

      {connections.length > 0 && (
        <section className="mb-9">
          <h2 className="mb-2.5 text-lg font-semibold">Connected</h2>
          <ul className="stagger divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
            {connections.map((c: Connection) => {
              const def = defOf(c.provider);
              const people = agents.filter((a) => c.agents.includes(a.id));
              return (
                <li key={c.id}>
                  <button className="row-hover flex w-full items-center gap-3.5 px-4 py-3.5 text-left" onClick={() => setManageId(c.id)}>
                    <AppIcon provider={c.provider} color={def?.color} size={40} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2">
                        <span className="truncate font-semibold">{connectionName(c)}</span>
                        <span className="text-[13px] text-muted">{def?.name}</span>
                      </span>
                      <span className="block truncate text-[13px] text-muted">
                        {c.status !== 'connected' ? c.statusDetail || 'Needs attention' : c.lastUsedAt ? `Last used ${timeAgo(c.lastUsedAt)}` : 'Ready to use'}
                      </span>
                    </span>
                    {people.length > 0 ? <BadgeStack agents={people} /> : <Pill tone="signal">No employee yet</Pill>}
                    <StatusPill status={c.status} className="hidden sm:inline-flex" />
                    <ChevronRight size={16} className="text-faint" />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{connections.length ? 'Add another app' : 'Pick an app to connect'}</h2>
          <div className="relative w-full sm:w-64">
            <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search apps" className="pl-8" aria-label="Search apps" data-tour="apps-search" />
          </div>
        </div>
        {!can('admin') && <Notice tone="info" className="mb-4">Only admins can connect apps. Ask an admin to connect the ones you need.</Notice>}
        {groups.length === 0 && <Empty art={<ArtApps />} title="No app matches that">Try a different word, like “mail” or “payments”.</Empty>}
        <div className="space-y-6">
          {groups.map(([cat, apps], groupIndex) => (
            <div key={cat}>
              <h3 className="mb-1.5 text-sm font-medium text-muted">{cat}</h3>
              <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
                {apps.map((a, appIndex) => {
                  const one = !!a.connect.oauth?.ready;
                  const has = connectedProviders.has(a.key);
                  return (
                    <li key={a.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5" data-tour={groupIndex === 0 && appIndex === 0 ? 'apps-first-entry' : undefined}>
                      <AppIcon provider={a.key} color={a.color} size={40} />
                      <span className="min-w-[12rem] flex-1">
                        <span className="block font-semibold">{a.name}</span>
                        <span className="block text-[13.5px] text-muted">{a.description}</span>
                      </span>
                      {can('admin') && (
                        <div className="flex items-center gap-2">
                          {!one && a.connect.oauth && !a.connect.token && (
                            <span className="max-w-[14rem] text-right text-xs text-muted">
                              Needs one-time setup.{' '}
                              {user?.isPlatformAdmin && (
                                <Link to={to('settings/platform')} className="font-medium text-brand hover:underline">
                                  Set it up
                                </Link>
                              )}
                            </span>
                          )}
                          <Button variant={has ? 'secondary' : 'primary'} loading={oauth.busy === a.key} disabled={!one && !a.connect.token && !a.connect.oauth} onClick={() => connect(a)}>
                            {has ? 'Add another' : one ? oauthLabel(a) : 'Connect'}
                          </Button>
                          {one && a.connect.token && (
                            <button className="text-[13px] text-muted underline-offset-2 hover:text-text hover:underline" onClick={() => setTokenFor(a)}>
                              Use a token
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {tokenFor && (
        <ConnectModal
          def={tokenFor}
          onClose={() => setTokenFor(null)}
          onConnected={(c) => {
            setTokenFor(null);
            setManageId(c.id);
          }}
        />
      )}
      {managed && <ManageSheet connection={managed} def={defOf(managed.provider)} agents={agents} onClose={() => setManageId(null)} />}
      <SpotlightTour open={tour.open} onClose={tour.dismiss} steps={APPS_TOUR} />
    </Page>
  );
}
