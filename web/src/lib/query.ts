import { useMutation, useQuery, useQueryClient, type UseMutationOptions, type UseQueryOptions } from '@tanstack/react-query';
import { useWs } from './session';
import { errorText } from './api';
import { useToast } from '../ui/toast';

/** Read something from the current workspace. The key is the API path, so mutations can invalidate by prefix. */
export function useWQuery<T = any>(path: string, opts: Partial<UseQueryOptions<T>> & { poll?: number | ((q: any) => number | false) } = {}) {
  const { wid, api } = useWs();
  const { poll, ...rest } = opts;
  return useQuery<T>({ queryKey: ['w', wid, path], queryFn: () => api.get<T>(path), refetchInterval: poll as any, ...(rest as any) });
}

export function useInvalidate() {
  const qc = useQueryClient();
  const { wid } = useWs();
  return async (...prefixes: string[]): Promise<void> => {
    if (!prefixes.length) {
      await qc.invalidateQueries({ queryKey: ['w', wid] });
      return;
    }
    await Promise.all(prefixes.map((p) => qc.invalidateQueries({ queryKey: ['w', wid], predicate: (q) => p === '' || (typeof q.queryKey[2] === 'string' && (q.queryKey[2] as string).startsWith(p)) })));
  };
}

/** A write with built-in error toast. */
export function useAction<V = void, R = any>(fn: (v: V) => Promise<R>, opts: { success?: string | ((r: R, v: V) => string | undefined); invalidate?: string[]; onSuccess?: (r: R, v: V) => void } & Partial<UseMutationOptions<R, Error, V>> = {}) {
  const toast = useToast();
  const invalidate = useInvalidate();
  const { success, invalidate: inv, onSuccess, ...rest } = opts;
  return useMutation<R, Error, V>({
    mutationFn: fn,
    ...rest,
    onSuccess: (r, v, ctx) => {
      void invalidate(...(inv ?? []));
      const msg = typeof success === 'function' ? success(r, v) : success;
      if (msg) toast.show(msg, 'ok');
      onSuccess?.(r, v);
      (rest as any).onSuccess?.(r, v, ctx);
    },
    onError: (e) => toast.show(errorText(e), 'error'),
  });
}
