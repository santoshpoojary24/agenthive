export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: any,
  ) {
    super(message);
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const listeners = new Set<() => void>();
/** Called when the server says the session is gone, so the app can show the sign-in page. */
export const onUnauthorized = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the server. Check your connection and try again.');
  }
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const e = data?.error;
    if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/auth/signup') && !path.startsWith('/auth/password')) listeners.forEach((l) => l());
    throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `Something went wrong (${res.status}).`, e?.details);
  }
  return data as T;
}

export const api = {
  get: <T = any>(path: string) => request<T>('GET', path),
  post: <T = any>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T = any>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T = any>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T = any>(path: string, body?: unknown) => request<T>('DELETE', path, body),
};

/** Same helpers, scoped to one workspace: wapi(id).get('/agents') → /api/w/:id/agents */
export const wapi = (wid: string) => ({
  get: <T = any>(p: string) => api.get<T>(`/w/${wid}${p}`),
  post: <T = any>(p: string, b?: unknown) => api.post<T>(`/w/${wid}${p}`, b),
  put: <T = any>(p: string, b?: unknown) => api.put<T>(`/w/${wid}${p}`, b),
  patch: <T = any>(p: string, b?: unknown) => api.patch<T>(`/w/${wid}${p}`, b),
  del: <T = any>(p: string, b?: unknown) => api.del<T>(`/w/${wid}${p}`, b),
});

export const errorText = (e: unknown): string => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong.');
