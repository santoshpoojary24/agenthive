import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, onUnauthorized, wapi } from './api';
import type { Role, User, Workspace } from './types';

interface Me {
  user: User | null;
  workspaces: Workspace[];
}
interface SessionCtx {
  user: User | null;
  workspaces: Workspace[];
  loading: boolean;
  refresh: () => Promise<void>;
  setMe: (me: Me) => void;
  logout: () => Promise<void>;
}
const Ctx = createContext<SessionCtx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000, retry: false });
  const setMe = useCallback((me: Me) => qc.setQueryData(['me'], me), [qc]);
  const refresh = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ['me'] });
  }, [qc]);
  const logout = useCallback(async () => {
    try {
      await qc.cancelQueries();
      await api.post('/auth/logout');
    } finally {
      // Keep the session query itself (an observer is attached to it) and drop everything else belonging to the old user.
      qc.setQueryData(['me'], { user: null, workspaces: [] });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    }
  }, [qc]);

  useEffect(() => {
    const off = onUnauthorized(() => qc.setQueryData(['me'], { user: null, workspaces: [] }));
    return () => {
      off();
    };
  }, [qc]);

  const value = useMemo<SessionCtx>(
    () => ({ user: q.data?.user ?? null, workspaces: q.data?.workspaces ?? [], loading: q.isLoading, refresh, setMe, logout }),
    [q.data, q.isLoading, refresh, setMe, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export const useSession = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error('SessionProvider missing');
  return v;
};

/* ------------------------------ workspace ------------------------------ */
interface Counts {
  inboxUnread: number;
  approvalsPending: number;
  notificationsUnread: number;
}
interface WsCtx {
  wid: string;
  ws: Workspace;
  counts: Counts;
  role: Role;
  /** True when the person's role is at least `min`. */
  can: (min: Role) => boolean;
  api: ReturnType<typeof wapi>;
  to: (path?: string) => string;
  refresh: () => void;
}
const WsContext = createContext<WsCtx | null>(null);
const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export function WorkspaceProvider({ wid, children }: { wid: string; children: ReactNode }) {
  const qc = useQueryClient();
  const client = useMemo(() => wapi(wid), [wid]);
  const q = useQuery({
    queryKey: ['w', wid, 'head'],
    queryFn: () => client.get<{ workspace: Workspace; counts: Counts }>(''),
    refetchInterval: 15_000,
    retry: false,
  });
  const { workspaces } = useSession();
  const fromList = workspaces.find((w) => w.id === wid);
  const ws = q.data?.workspace ?? fromList;
  const value = useMemo<WsCtx | null>(
    () =>
      ws
        ? {
            wid,
            ws,
            counts: q.data?.counts ?? { inboxUnread: 0, approvalsPending: 0, notificationsUnread: 0 },
            role: ws.role,
            can: (min) => RANK[ws.role] >= RANK[min],
            api: client,
            to: (p = '') => `/w/${wid}${p ? (p.startsWith('/') ? p : `/${p}`) : ''}`,
            refresh: () => void qc.invalidateQueries({ queryKey: ['w', wid] }),
          }
        : null,
    [wid, ws, q.data?.counts, client, qc],
  );
  if (!value) return null;
  return <WsContext.Provider value={value}>{children}</WsContext.Provider>;
}
export const useWs = () => {
  const v = useContext(WsContext);
  if (!v) throw new Error('WorkspaceProvider missing');
  return v;
};
