import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef, type ConnectorEnv } from './types.ts';

const API_VERSION = '2022-11-28';
const SCOPES = ['repo', 'read:user'];

type Ctx = Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  const body: any = e.body;
  if (e.status === 401) return new AppError(401, 'github_token_invalid', 'GitHub rejected the access token. Reconnect GitHub in Apps.');
  if (e.status === 429 || (e.status === 403 && /rate limit|abuse|secondary/i.test(e.message))) {
    return new AppError(429, 'github_rate_limited', `GitHub is rate limiting this account${e.retryAfterSec ? ` (retry in ${e.retryAfterSec}s)` : ''}. It will retry shortly.`);
  }
  if (e.status === 403) return new AppError(403, 'github_forbidden', `GitHub refused this request: ${e.message}. The token may lack the needed permission (the "repo" scope) or the organization may restrict third-party apps.`);
  if (e.status === 404) return new AppError(404, 'github_not_found', 'GitHub could not find that. It does not exist, or the connected account has no access to it.');
  if (e.status === 410) return new AppError(410, 'github_gone', 'GitHub says that resource is gone (for example, issues are disabled for this repository).');
  if (e.status === 422) {
    const detail = Array.isArray(body?.errors)
      ? body.errors.map((x: any) => (typeof x === 'string' ? x : x?.message || [x?.resource, x?.field, x?.code].filter(Boolean).join(' '))).filter(Boolean).join('; ')
      : '';
    return new AppError(422, 'github_rejected', `GitHub rejected the request: ${e.message}${detail ? ` (${detail})` : ''}`);
  }
  return new AppError(502, 'github_error', `GitHub error: ${e.message}`);
}

function headers(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': API_VERSION,
    'user-agent': 'AgentHive',
  };
}

async function gh<T = any>(ctx: Ctx, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  try {
    return await api<T>(ctx.fetch, `${ctx.endpoints.githubApi}${path}`, { ...req, headers: { ...headers(ctx.credentials.accessToken), ...(req.headers || {}) } });
  } catch (e) {
    throw friendly(e);
  }
}

async function loadUser(env: ConnectorEnv, token: string) {
  const u = await gh<any>({ fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken: token } }, '/user');
  if (!u?.login || u.id === undefined) throw new AppError(502, 'github_error', 'GitHub did not return a user for this token.');
  return { id: String(u.id), name: String(u.login), meta: { login: u.login, displayName: u.name ?? undefined, avatar: u.avatar_url } };
}

/** Validate "owner/name" and return the safe path prefix for it. */
function repoPath(repo: unknown): string {
  const r = String(repo ?? '').trim();
  const bad = () => new AppError(400, 'bad_request', 'repo must look like "owner/name", e.g. "acme/website".');
  if (!/^[\w.-]+\/[\w.-]+$/.test(r)) throw bad();
  const [owner, name] = r.split('/') as [string, string];
  if (['.', '..'].includes(owner) || ['.', '..'].includes(name)) throw bad();
  return `/repos/${owner}/${name}`;
}

function issueNumber(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new AppError(400, 'bad_request', 'issue_number must be a positive whole number.');
  return n;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], def: T, field: string): T {
  if (v === undefined || v === null || v === '') return def;
  if (!allowed.includes(v as T)) throw new AppError(400, 'bad_request', `${field} must be one of: ${allowed.join(', ')}.`);
  return v as T;
}

const labelNames = (labels: any) => (Array.isArray(labels) ? labels.map((l: any) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : []);

function issueRow(i: any, bodyChars = 0) {
  return {
    number: i.number,
    title: i.title,
    state: i.state,
    author: i.user?.login,
    labels: labelNames(i.labels),
    assignees: (i.assignees ?? []).map((a: any) => a.login),
    comments: i.comments,
    created_at: i.created_at,
    updated_at: i.updated_at,
    url: i.html_url,
    ...(bodyChars > 0 ? { body: clip(i.body ?? '', bodyChars) } : {}),
  };
}

export const github: ConnectorDef = {
  key: 'github',
  name: 'GitHub',
  category: 'Developer',
  description: 'Browse repositories, read and open issues, comment on them and follow pull requests.',
  color: '#24292F',
  icon: 'Github',

  oauth: {
    family: 'github',
    platformKeys: { id: 'github.client_id', secret: 'github.client_secret' },
    scopes: SCOPES,
    buildAuthUrl: ({ env, clientId, redirectUri, state, scopes }) => {
      const u = new URL(env.endpoints.githubAuth);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', scopes.join(' '));
      u.searchParams.set('state', state);
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code }) => {
      let r: any;
      try {
        r = await api<any>(env.fetch, env.endpoints.githubToken, {
          method: 'POST',
          headers: { accept: 'application/json', 'user-agent': 'AgentHive' },
          form: { client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri },
        });
      } catch (e) {
        throw friendly(e);
      }
      // GitHub answers HTTP 200 with {error, error_description} for a bad or reused code.
      const accessToken: string | undefined = r?.access_token;
      if (!accessToken) {
        throw new AppError(400, 'bad_request', `GitHub did not accept the authorization: ${r?.error_description || r?.error || 'no access token returned'}.`);
      }
      // GitHub OAuth app tokens do not expire, so there is no refresh flow.
      return { credentials: { accessToken }, account: await loadUser(env, accessToken) };
    },
  },

  token: {
    helpUrl: 'https://github.com/settings/tokens',
    instructions: [
      'Open GitHub → Settings → Developer settings → Personal access tokens.',
      'Create a token (classic with the “repo” scope, or a fine-grained token with Issues and Pull requests access to the repositories you want).',
      'Paste the token here.',
    ],
    fields: [{ key: 'accessToken', label: 'Personal access token', secret: true, placeholder: 'ghp_… or github_pat_…' }],
    verify: async (env, input) => {
      const token = (input.accessToken || '').trim();
      if (!token || /\s/.test(token)) throw new AppError(400, 'bad_request', 'Paste your GitHub personal access token.');
      const account = await loadUser(env, token).catch((e) => {
        if (e instanceof AppError && e.code === 'github_token_invalid') {
          throw new AppError(400, 'bad_request', 'GitHub rejected that token. Check that it was copied in full and has not expired.');
        }
        throw e;
      });
      return { credentials: { accessToken: token }, account };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'list_repos',
      title: 'List repositories',
      description: 'List the GitHub repositories the connected account owns or collaborates on, most recently pushed first. Use it to find the exact "owner/name" before using the issue and pull request actions.',
      risk: 'read',
      params: S.object({ limit: S.integer('How many repositories (1-50, default 20)') }),
      run: async (ctx, p) => {
        const r = await gh<any[]>(ctx, '/user/repos', {
          query: { sort: 'pushed', direction: 'desc', per_page: clamp(p.limit, 20, 50), affiliation: 'owner,collaborator,organization_member' },
        });
        return {
          repos: (Array.isArray(r) ? r : []).map((x) => ({
            full_name: x.full_name,
            private: Boolean(x.private),
            description: x.description ? clip(x.description, 160) : null,
            language: x.language,
            default_branch: x.default_branch,
            open_issues: x.open_issues_count,
            archived: Boolean(x.archived),
            pushed_at: x.pushed_at,
            url: x.html_url,
          })),
        };
      },
    },
    {
      key: 'list_issues',
      title: 'List issues',
      description: 'List issues in a repository (pull requests are excluded; use list_pull_requests for those). Filter by state; newest activity first. Returns number, title, labels, author and a short body excerpt.',
      risk: 'read',
      params: S.object(
        {
          repo: S.string('Repository as "owner/name"'),
          state: S.enum(['open', 'closed', 'all'], 'Which issues to list (default open)'),
          limit: S.integer('How many issues (1-30, default 20)'),
        },
        ['repo'],
      ),
      run: async (ctx, p) => {
        const base = repoPath(p.repo);
        const state = oneOf(p.state, ['open', 'closed', 'all'] as const, 'open', 'state');
        const r = await gh<any[]>(ctx, `${base}/issues`, { query: { state, sort: 'updated', direction: 'desc', per_page: clamp(p.limit, 20, 30) } });
        const issues = (Array.isArray(r) ? r : []).filter((i) => !i.pull_request).map((i) => issueRow(i, 200));
        return { issues };
      },
    },
    {
      key: 'get_issue',
      title: 'Get an issue',
      description: 'Read one issue (or pull request) by number: full description, labels, assignees and, if include_comments is true, the first comments of the discussion.',
      risk: 'read',
      params: S.object(
        {
          repo: S.string('Repository as "owner/name"'),
          issue_number: S.integer('Issue number (the #123 shown on GitHub)'),
          include_comments: S.boolean('Also return up to 20 comments (default false)'),
        },
        ['repo', 'issue_number'],
      ),
      run: async (ctx, p) => {
        const base = repoPath(p.repo);
        const n = issueNumber(p.issue_number);
        const i = await gh<any>(ctx, `${base}/issues/${n}`);
        const out: Record<string, unknown> = { ...issueRow(i, 4000), is_pull_request: Boolean(i.pull_request), closed_at: i.closed_at ?? null };
        if (p.include_comments === true && i.comments > 0) {
          const cs = await gh<any[]>(ctx, `${base}/issues/${n}/comments`, { query: { per_page: 20 } });
          out.comment_list = (Array.isArray(cs) ? cs : []).map((c) => ({ author: c.user?.login, created_at: c.created_at, body: clip(c.body ?? '', 1500) }));
        }
        return out;
      },
    },
    {
      key: 'create_issue',
      title: 'Create an issue',
      description: 'Open a new issue in a repository with a title, optional description (Markdown) and optional labels. Labels that do not exist yet are created by GitHub if the account has push access.',
      risk: 'write',
      params: S.object(
        {
          repo: S.string('Repository as "owner/name"'),
          title: S.string('Issue title'),
          body: S.string('Issue description in Markdown'),
          labels: S.array({ type: 'string' }, 'Label names to apply'),
        },
        ['repo', 'title'],
      ),
      summarize: (p) => `Create GitHub issue in ${p.repo}: “${clip(p.title, 120)}”`,
      run: async (ctx, p) => {
        const base = repoPath(p.repo);
        const title = String(p.title ?? '').trim();
        if (!title) throw new AppError(400, 'bad_request', 'title is required.');
        const labels = Array.isArray(p.labels) ? p.labels.map((l: unknown) => String(l).trim()).filter(Boolean) : [];
        const i = await gh<any>(ctx, `${base}/issues`, {
          method: 'POST',
          json: { title, ...(p.body ? { body: String(p.body) } : {}), ...(labels.length ? { labels } : {}) },
        });
        return { created: true, number: i.number, url: i.html_url, state: i.state };
      },
    },
    {
      key: 'comment_on_issue',
      title: 'Comment on an issue',
      description: 'Add a comment (Markdown) to an existing issue or pull request conversation. The comment is posted publicly as the connected GitHub account.',
      risk: 'write',
      params: S.object(
        {
          repo: S.string('Repository as "owner/name"'),
          issue_number: S.integer('Issue or pull request number'),
          body: S.string('Comment text in Markdown'),
        },
        ['repo', 'issue_number', 'body'],
      ),
      summarize: (p) => `Comment on ${p.repo}#${p.issue_number}: “${clip(p.body, 160)}”`,
      run: async (ctx, p) => {
        const base = repoPath(p.repo);
        const n = issueNumber(p.issue_number);
        const body = String(p.body ?? '').trim();
        if (!body) throw new AppError(400, 'bad_request', 'body is required.');
        const c = await gh<any>(ctx, `${base}/issues/${n}/comments`, { method: 'POST', json: { body } });
        return { created: true, comment_id: c.id, url: c.html_url };
      },
    },
    {
      key: 'list_pull_requests',
      title: 'List pull requests',
      description: 'List pull requests in a repository, most recently updated first, with author, branches, draft flag and merge time.',
      risk: 'read',
      params: S.object(
        {
          repo: S.string('Repository as "owner/name"'),
          state: S.enum(['open', 'closed', 'all'], 'Which pull requests to list (default open)'),
          limit: S.integer('How many pull requests (1-30, default 20)'),
        },
        ['repo'],
      ),
      run: async (ctx, p) => {
        const base = repoPath(p.repo);
        const state = oneOf(p.state, ['open', 'closed', 'all'] as const, 'open', 'state');
        const r = await gh<any[]>(ctx, `${base}/pulls`, { query: { state, sort: 'updated', direction: 'desc', per_page: clamp(p.limit, 20, 30) } });
        return {
          pull_requests: (Array.isArray(r) ? r : []).map((x) => ({
            number: x.number,
            title: x.title,
            state: x.state,
            draft: Boolean(x.draft),
            author: x.user?.login,
            head: x.head?.ref,
            base: x.base?.ref,
            labels: labelNames(x.labels),
            created_at: x.created_at,
            updated_at: x.updated_at,
            merged_at: x.merged_at ?? null,
            url: x.html_url,
          })),
        };
      },
    },
  ],
};
