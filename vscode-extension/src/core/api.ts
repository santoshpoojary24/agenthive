import type { AgentInfo, AutomationDetail, AutomationSummary, ChatContext, EventsPage, ProposedFile, RunDetail, RunSummary, Session, FileMeta, Whoami, Question } from './types.ts';

/** A problem the server (or the network) reported, with a message that is safe and kind enough to show as it is. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
  /** The saved sign-in no longer works (revoked, expired, or the person left the workspace). */
  get signedOut(): boolean {
    return this.status === 401;
  }
}

export type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresInSec: number;
  intervalSec: number;
}
export type DevicePoll =
  | { status: 'pending' | 'slow_down' | 'denied' | 'expired' }
  | { status: 'approved'; token: string; expiresAt: string; workspace: { id: string; name: string }; user: { id: string; name: string; email: string } };

/** Accepts https addresses, plus plain http only for this computer (localhost testing). Returns a clean base address or null. */
export function normalizeServerUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password) return null;
  return `${u.protocol}//${u.host}`;
}

/**
 * The AgentHive server, as the extension talks to it. Every call carries the person's editor token. Nothing here knows
 * about VS Code, so it can be tested against the real server.
 */
export class AgentHiveApi {
  readonly base: string;
  private readonly doFetch: FetchLike;

  constructor(base: string, private readonly token?: string, doFetch?: FetchLike) {
    const clean = normalizeServerUrl(base);
    if (!clean) throw new ApiError(0, 'bad_url', 'The server address must start with https:// (or http://localhost for local testing).');
    this.base = clean;
    this.doFetch = doFetch ?? ((url, init) => fetch(url, init));
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let res;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        signal,
        headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e;
      throw new ApiError(0, 'unreachable', `Can’t reach ${this.base}. Check your connection and the server address.`);
    }
    const raw = await res.text();
    let json: any = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      /* not JSON: handled below */
    }
    if (!res.ok) {
      const message = typeof json?.error?.message === 'string' ? json.error.message : res.status === 401 ? 'You are signed out. Sign in again.' : `The server answered with an error (${res.status}).`;
      throw new ApiError(res.status, String(json?.error?.code ?? 'error'), message);
    }
    return json as T;
  }

  /* sign-in handshake (no token yet) */
  static startDevice(base: string, name: string, doFetch?: FetchLike): Promise<DeviceStart> {
    return new AgentHiveApi(base, undefined, doFetch).call('POST', '/api/device/start', { client: 'vscode', name });
  }
  static pollDevice(base: string, deviceCode: string, doFetch?: FetchLike): Promise<DevicePoll> {
    return new AgentHiveApi(base, undefined, doFetch).call('POST', '/api/device/token', { deviceCode });
  }

  whoami(): Promise<Whoami> {
    return this.call('GET', '/api/dev/whoami');
  }

  /* the AI Engineer */
  private eng(wid: string, p = '') {
    return `/api/w/${encodeURIComponent(wid)}/engineer/sessions${p}`;
  }
  async listSessions(wid: string): Promise<Session[]> {
    return (await this.call<{ sessions: Session[] }>('GET', this.eng(wid))).sessions;
  }
  async createSession(wid: string, prompt: string, context?: ChatContext): Promise<Session> {
    return (await this.call<{ session: Session }>('POST', this.eng(wid), { prompt, source: 'vscode', ...(context ? { context } : {}) })).session;
  }
  getSession(wid: string, id: string): Promise<{ session: Session; lastEventId: number; files: FileMeta[] }> {
    return this.call('GET', this.eng(wid, `/${encodeURIComponent(id)}`));
  }
  events(wid: string, id: string, after: number, waitSec: number, signal?: AbortSignal): Promise<EventsPage> {
    return this.call('GET', this.eng(wid, `/${encodeURIComponent(id)}/events?after=${after}&wait=${waitSec}`), undefined, signal);
  }
  async files(wid: string, id: string): Promise<ProposedFile[]> {
    return (await this.call<{ files: ProposedFile[] }>('GET', this.eng(wid, `/${encodeURIComponent(id)}/files`))).files;
  }
  async answer(wid: string, id: string, answers: { id: string; answer: string }[]): Promise<Session> {
    return (await this.call<{ session: Session }>('POST', this.eng(wid, `/${encodeURIComponent(id)}/answers`), { answers })).session;
  }
  async message(wid: string, id: string, text: string): Promise<Session> {
    return (await this.call<{ session: Session }>('POST', this.eng(wid, `/${encodeURIComponent(id)}/messages`), { text })).session;
  }
  async retry(wid: string, id: string): Promise<Session> {
    return (await this.call<{ session: Session }>('POST', this.eng(wid, `/${encodeURIComponent(id)}/retry`), {})).session;
  }
  async cancel(wid: string, id: string): Promise<Session> {
    return (await this.call<{ session: Session }>('POST', this.eng(wid, `/${encodeURIComponent(id)}/cancel`), {})).session;
  }

  /* the team's work, read only */
  async automations(wid: string): Promise<AutomationSummary[]> {
    return (await this.call<{ automations: AutomationSummary[] }>('GET', `/api/w/${encodeURIComponent(wid)}/automations`)).automations;
  }
  async automation(wid: string, id: string): Promise<AutomationDetail> {
    return (await this.call<{ automation: AutomationDetail }>('GET', `/api/w/${encodeURIComponent(wid)}/automations/${encodeURIComponent(id)}`)).automation;
  }
  async runs(wid: string, limit = 30): Promise<RunSummary[]> {
    return (await this.call<{ runs: RunSummary[] }>('GET', `/api/w/${encodeURIComponent(wid)}/runs?limit=${limit}`)).runs;
  }
  async run(wid: string, id: string): Promise<RunDetail> {
    return (await this.call<{ run: RunDetail }>('GET', `/api/w/${encodeURIComponent(wid)}/runs/${encodeURIComponent(id)}`)).run;
  }
  async agents(wid: string): Promise<AgentInfo[]> {
    return (await this.call<{ agents: AgentInfo[] }>('GET', `/api/w/${encodeURIComponent(wid)}/agents`)).agents;
  }
}

export type { Question };
