export type Probe = { ok: true } | { ok: false; reason: string };

/** Asks an address whether it is an AgentHive server (its /healthz answers {"ok":true}). Used on the "connect" form and by the supervisor. */
export async function probeServer(origin: string, timeoutMs = 8000, fetchImpl: typeof fetch = fetch): Promise<Probe> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${origin}/healthz`, { signal: ctl.signal, redirect: 'manual', headers: { accept: 'application/json' } });
    if (res.status >= 300 && res.status < 400) return { ok: false, reason: 'That address redirects somewhere else. Use the final address of your server.' };
    if (!res.ok) return { ok: false, reason: `The address answered, but not like an AgentHive server (status ${res.status}).` };
    const body = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    if (body?.ok !== true) return { ok: false, reason: 'The address answered, but it is not an AgentHive server.' };
    return { ok: true };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return { ok: false, reason: 'The server took too long to answer. Check the address and your internet connection.' };
    const cause = String((e as { cause?: { code?: string } }).cause?.code ?? '');
    if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(cause)) return { ok: false, reason: 'The secure connection could not be trusted (certificate problem). Check the address, or ask whoever set up the server.' };
    return { ok: false, reason: 'Could not reach that address. Check it, and your internet connection.' };
  } finally {
    clearTimeout(t);
  }
}
