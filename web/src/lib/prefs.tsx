import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { store } from './storage';

export type Theme = 'light' | 'dark' | 'system';
export type Density = 'comfortable' | 'compact';

interface Prefs {
  theme: Theme;
  setTheme: (t: Theme) => void;
  density: Density;
  setDensity: (d: Density) => void;
  railCollapsed: boolean;
  setRailCollapsed: (v: boolean) => void;
}
const Ctx = createContext<Prefs | null>(null);

// The public booking page is shown inside other people's websites, which are mostly light: it ignores the dark setting.
const resolve = (t: Theme) => (typeof location !== 'undefined' && location.pathname.startsWith('/book/') ? 'light' : t === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : t);

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => (store.get('ah.theme') as Theme) || 'system');
  const [density, setDensityState] = useState<Density>(() => (store.get('ah.density') as Density) || 'comfortable');
  const [railCollapsed, setRail] = useState(() => store.get('ah.rail') === '1');

  useEffect(() => {
    document.documentElement.dataset.theme = resolve(theme);
    if (theme !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => (document.documentElement.dataset.theme = resolve('system'));
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [theme]);
  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  const value = useMemo<Prefs>(
    () => ({
      theme,
      density,
      railCollapsed,
      setTheme: (t) => {
        store.set('ah.theme', t);
        setThemeState(t);
      },
      setDensity: (d) => {
        store.set('ah.density', d);
        setDensityState(d);
      },
      setRailCollapsed: (v) => {
        store.set('ah.rail', v ? '1' : '0');
        setRail(v);
      },
    }),
    [theme, density, railCollapsed],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export const usePrefs = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error('PrefsProvider missing');
  return v;
};

/** A small piece of per-workspace layout the person can change (which Home sections show, and in what order). */
export function useStoredState<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => store.json<T>(key, initial));
  const set = useCallback(
    (n: T) => {
      setV(n);
      store.setJson(key, n);
    },
    [key],
  );
  return [v, set];
}
