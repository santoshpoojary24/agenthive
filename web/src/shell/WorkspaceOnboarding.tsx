import { useCallback, useEffect, useState } from 'react';
import { guidedTourKey, workspaceOnboardingKey } from '../lib/onboarding';
import { store } from '../lib/storage';
import { useSession, useWs } from '../lib/session';
import { SpotlightTour, type SpotlightTourStep } from '../ui/SpotlightTour';

const STEPS: SpotlightTourStep[] = [
  { path: '', target: 'home-intro', title: 'Welcome to your workspace', description: 'Home is your overview: see what needs attention, how your AI team is doing, and what has happened recently.' },
  { path: '', target: 'home-assistant-prompt', title: 'Start with what you want done', description: 'Describe a workflow in plain language. The Assistant can help draft it, and you can review it before anything runs.' },
  { path: 'automations', target: 'automation-create', title: 'Create your first automation', description: 'Use the Assistant to describe it, or build one yourself from a ready-made idea.' },
  { path: 'automations', target: 'automation-ideas', title: 'Browse ready-made ideas', description: 'Choose a theme to find a starting point. You can configure and test a draft before turning it on.' },
  { path: 'company', target: 'company-first-area', title: 'Explore Your company', description: 'This hub brings together the areas you use to run your business, such as your inbox, customers, team, and knowledge.' },
  { path: 'company', target: 'company-pin', title: 'Pin what you use most', description: 'Pin important areas to the sidebar for quick access. You can change these choices later.' },
  { path: 'apps', target: 'apps-search', title: 'Find the apps you already use', description: 'Search or browse the catalog. Only connect the tools your business needs; an admin can review each connection.' },
  { path: 'apps', target: 'apps-first-entry', title: 'Connect an app when you are ready', description: 'Choose an app to review its connection options. Assign it to the right AI employees, and manage or disconnect it later.' },
];

export function WorkspaceOnboarding() {
  const { wid, can } = useWs();
  const { user } = useSession();
  const key = workspaceOnboardingKey(wid);
  const enabled = can('admin');
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (!enabled || store.get(key) !== 'active') {
      setOpen(false);
      return;
    }
    const savedIndex = Number(store.get(`${key}:step`) ?? 0);
    setIndex(Number.isInteger(savedIndex) ? Math.min(Math.max(savedIndex, 0), STEPS.length - 1) : 0);
    setOpen(true);
  }, [enabled, key]);

  const finish = useCallback(() => {
    store.set(key, 'done');
    store.del(`${key}:step`);
    for (const feature of ['automations', 'company', 'apps']) {
      store.set(guidedTourKey(feature, user?.id, wid), 'done');
    }
    setOpen(false);
  }, [key, user?.id, wid]);

  const saveProgress = useCallback(
    (next: number) => {
      store.set(`${key}:step`, String(next));
      setIndex(next);
    },
    [key],
  );

  return <SpotlightTour open={open} steps={STEPS} initialIndex={index} onProgress={saveProgress} onClose={finish} />;
}
