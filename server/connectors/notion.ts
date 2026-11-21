import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { clip, S, type ActionContext, type ConnectorDef } from './types.ts';

const NOTION_VERSION = '2022-06-28';
/** Notion limits: 2000 chars per rich-text item, 100 children per append request. */
const RICH_TEXT_MAX = 2000;
const CHILDREN_PER_REQUEST = 100;
/** Reading a page is bounded so a huge workspace page cannot flood the model. */
const MAX_READ_REQUESTS = 15;
const MAX_READ_CHARS = 20000;

type Ctx = Pick<ActionContext, 'fetch' | 'endpoints' | 'credentials'>;

const clamp = (v: unknown, def: number, max: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};

function friendly(e: unknown): Error {
  if (!(e instanceof UpstreamError)) return e as Error;
  if (e.status === 401) return new AppError(401, 'notion_token_invalid', 'Notion rejected the access token. Reconnect Notion in Apps.');
  if (e.status === 403) return new AppError(403, 'notion_forbidden', 'The Notion integration is not allowed to do that. Check its capabilities (read / update / insert content) in Notion → Settings → Connections.');
  if (e.status === 404) {
    return new AppError(
      404,
      'notion_not_found',
      'Notion could not find that page or database, or it has not been shared with the integration. In Notion open the page, click ••• → Connections and add the AgentHive integration.',
    );
  }
  if (e.status === 429) return new AppError(429, 'notion_rate_limited', `Notion is rate limiting this workspace${e.retryAfterSec ? ` (retry in ${e.retryAfterSec}s)` : ''}. It will retry shortly.`);
  if (e.status === 400) return new AppError(400, 'notion_rejected', `Notion rejected the request: ${e.message}`);
  return new AppError(502, 'notion_error', `Notion error: ${e.message}`);
}

async function notionCall<T = any>(ctx: Ctx, path: string, req: Parameters<typeof api>[2] = {}): Promise<T> {
  try {
    return await api<T>(ctx.fetch, `${ctx.endpoints.notionApi}${path}`, {
      ...req,
      headers: { authorization: `Bearer ${ctx.credentials.accessToken}`, 'notion-version': NOTION_VERSION, ...(req.headers || {}) },
    });
  } catch (e) {
    throw friendly(e);
  }
}

/* --------------------------------- helpers --------------------------------- */

const richText = (arr: unknown): string => (Array.isArray(arr) ? arr.map((t: any) => t?.plain_text ?? t?.text?.content ?? '').join('') : '');

/** Accept a bare page/database id (with or without dashes) or a notion.so URL and return the dashed UUID. */
function notionId(v: unknown, field: string): string {
  const raw = String(v ?? '').trim();
  const cleaned = raw.split(/[?#]/)[0]!.replace(/-/g, '');
  const m = cleaned.match(/[0-9a-f]{32}$/i);
  if (!m) throw new AppError(400, 'bad_request', `${field} must be a Notion id (32 characters) or a notion.so link to the page.`);
  const h = m[0].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function titleOf(o: any): string {
  if (o?.object === 'database') return richText(o.title);
  for (const p of Object.values<any>(o?.properties ?? {})) if (p?.type === 'title') return richText(p.title);
  return '';
}

function toRichText(text: string) {
  const out: any[] = [];
  for (let i = 0; i < text.length; i += RICH_TEXT_MAX) out.push({ type: 'text', text: { content: text.slice(i, i + RICH_TEXT_MAX) } });
  return out;
}

/** Plain text -> Notion blocks. One block per non-empty line; `# `, `## `, `### ` become headings and `- ` / `* ` bullets. */
function textToBlocks(text: string): any[] {
  const blocks: any[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw.trim()) continue;
    const h = raw.match(/^(#{1,3})\s+(.+)$/);
    const li = raw.match(/^\s*[-*]\s+(.+)$/);
    if (h) {
      const type = `heading_${h[1]!.length}`;
      blocks.push({ object: 'block', type, [type]: { rich_text: toRichText(h[2]!.trim()) } });
    } else if (li) {
      blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: toRichText(li[1]!.trim()) } });
    } else {
      blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: toRichText(raw.trim()) } });
    }
  }
  return blocks;
}

async function appendBlocks(ctx: Ctx, blockId: string, blocks: any[]): Promise<void> {
  for (let i = 0; i < blocks.length; i += CHILDREN_PER_REQUEST) {
    await notionCall(ctx, `/v1/blocks/${blockId}/children`, { method: 'PATCH', json: { children: blocks.slice(i, i + CHILDREN_PER_REQUEST) } });
  }
}

interface ReadState {
  requests: number;
  chars: number;
  truncated: boolean;
  lines: string[];
}

function blockLine(b: any, n: number): string | null {
  const t: string = b?.type;
  const d = b?.[t] ?? {};
  switch (t) {
    case 'paragraph':
      return richText(d.rich_text);
    case 'heading_1':
      return `# ${richText(d.rich_text)}`;
    case 'heading_2':
      return `## ${richText(d.rich_text)}`;
    case 'heading_3':
      return `### ${richText(d.rich_text)}`;
    case 'bulleted_list_item':
      return `- ${richText(d.rich_text)}`;
    case 'numbered_list_item':
      return `${n}. ${richText(d.rich_text)}`;
    case 'to_do':
      return `[${d.checked ? 'x' : ' '}] ${richText(d.rich_text)}`;
    case 'quote':
      return `> ${richText(d.rich_text)}`;
    case 'callout':
    case 'toggle':
      return richText(d.rich_text);
    case 'code':
      return `\`\`\`${d.language && d.language !== 'plain text' ? d.language : ''}\n${richText(d.rich_text)}\n\`\`\``;
    case 'divider':
      return '---';
    case 'child_page':
      return `[Page: ${d.title ?? ''}] (id ${b.id})`;
    case 'child_database':
      return `[Database: ${d.title ?? ''}] (id ${b.id})`;
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return d.url ?? null;
    default:
      return Array.isArray(d.rich_text) ? richText(d.rich_text) : null;
  }
}

async function readBlocks(ctx: Ctx, blockId: string, depth: number, st: ReadState): Promise<void> {
  let cursor: string | undefined;
  let numbered = 0;
  do {
    if (st.requests >= MAX_READ_REQUESTS || st.chars >= MAX_READ_CHARS) {
      st.truncated = true;
      return;
    }
    st.requests++;
    const r = await notionCall<any>(ctx, `/v1/blocks/${blockId}/children`, { query: { page_size: 100, start_cursor: cursor } });
    for (const b of Array.isArray(r.results) ? r.results : []) {
      numbered = b.type === 'numbered_list_item' ? numbered + 1 : 0;
      const line = blockLine(b, numbered);
      if (line !== null) {
        const text = `${'  '.repeat(depth)}${line}`;
        st.lines.push(text);
        st.chars += text.length + 1;
      }
      if (b.has_children && depth < 2 && b.type !== 'child_page' && b.type !== 'child_database') await readBlocks(ctx, b.id, depth + 1, st);
      if (st.chars >= MAX_READ_CHARS) {
        st.truncated = true;
        return;
      }
    }
    cursor = r.has_more ? (r.next_cursor ?? undefined) : undefined;
  } while (cursor);
}

/** Reduce a Notion property value to something an LLM can read. Returns undefined for empty values. */
function propValue(p: any): unknown {
  if (!p) return undefined;
  const v = p[p.type];
  switch (p.type) {
    case 'title':
    case 'rich_text':
      return richText(v) || undefined;
    case 'number':
    case 'checkbox':
    case 'url':
    case 'email':
    case 'phone_number':
    case 'created_time':
    case 'last_edited_time':
      return v ?? undefined;
    case 'select':
    case 'status':
      return v?.name;
    case 'multi_select':
      return Array.isArray(v) && v.length ? v.map((o: any) => o.name) : undefined;
    case 'date':
      return v?.start ? (v.end ? `${v.start} → ${v.end}` : v.start) : undefined;
    case 'people':
      return Array.isArray(v) && v.length ? v.map((u: any) => u.name || u.id) : undefined;
    case 'files':
      return Array.isArray(v) && v.length ? v.map((f: any) => f.name) : undefined;
    case 'relation':
      return Array.isArray(v) && v.length ? v.map((r: any) => r.id) : undefined;
    case 'unique_id':
      return v ? `${v.prefix ? `${v.prefix}-` : ''}${v.number}` : undefined;
    case 'created_by':
    case 'last_edited_by':
      return v?.name || v?.id;
    case 'formula':
      return v ? (v[v.type] ?? undefined) : undefined;
    case 'rollup':
      return v?.type === 'number' ? v.number : v?.type === 'date' ? v.date?.start : v?.type === 'array' ? `${v.array?.length ?? 0} items` : undefined;
    default:
      return undefined;
  }
}

/* -------------------------------- connector -------------------------------- */

export const notion: ConnectorDef = {
  key: 'notion',
  name: 'Notion',
  category: 'Productivity',
  description: 'Search your Notion workspace, read pages, create pages and add notes, and read database rows.',
  color: '#000000',
  icon: 'BookOpen',

  oauth: {
    family: 'notion',
    platformKeys: { id: 'notion.client_id', secret: 'notion.client_secret' },
    scopes: [],
    buildAuthUrl: ({ env, clientId, redirectUri, state }) => {
      const u = new URL(env.endpoints.notionAuth);
      u.searchParams.set('owner', 'user');
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      return u.toString();
    },
    exchange: async ({ env, clientId, clientSecret, redirectUri, code }) => {
      let r: any;
      try {
        r = await api<any>(env.fetch, `${env.endpoints.notionApi}/v1/oauth/token`, {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
            'notion-version': NOTION_VERSION,
          },
          json: { grant_type: 'authorization_code', code, redirect_uri: redirectUri },
        });
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 400) {
          const b: any = e.body;
          throw new AppError(400, 'bad_request', `Notion did not accept the authorization: ${b?.error_description || b?.error || e.message}.`);
        }
        if (e instanceof UpstreamError && e.status === 401) {
          throw new AppError(400, 'bad_request', 'Notion rejected the OAuth client id/secret. Check them in Settings → Server.');
        }
        throw friendly(e);
      }
      const accessToken: string | undefined = r?.access_token;
      const workspaceId: string | undefined = r?.workspace_id;
      if (!accessToken || !workspaceId) throw new AppError(502, 'notion_error', 'Notion did not return an access token for this workspace.');
      const extra: Record<string, string> = {};
      if (r.bot_id) extra.botId = String(r.bot_id);
      return {
        // Notion access tokens do not expire, so there is no refresh flow.
        credentials: { accessToken, extra },
        account: { id: String(workspaceId), name: String(r.workspace_name || workspaceId), meta: { botId: r.bot_id, icon: r.workspace_icon } },
      };
    },
  },

  token: {
    helpUrl: 'https://www.notion.so/profile/integrations',
    instructions: [
      'Open notion.so/profile/integrations and create a new internal integration for your workspace.',
      'Copy its “Internal Integration Secret” (starts with ntn_ or secret_) and paste it here.',
      'In Notion, open each page or database you want AgentHive to use, click ••• → Connections and add the integration. It can only see what you share with it.',
    ],
    fields: [{ key: 'accessToken', label: 'Internal integration secret', secret: true, placeholder: 'ntn_… or secret_…' }],
    verify: async (env, input) => {
      const token = (input.accessToken || '').trim();
      if (!token || /\s/.test(token)) throw new AppError(400, 'bad_request', 'Paste your Notion internal integration secret.');
      let me: any;
      try {
        me = await notionCall<any>({ fetch: env.fetch, endpoints: env.endpoints, credentials: { accessToken: token } }, '/v1/users/me');
      } catch (e) {
        if (e instanceof AppError && e.code === 'notion_token_invalid') {
          throw new AppError(400, 'bad_request', 'Notion rejected that secret. Copy the full “Internal Integration Secret” from your integration page.');
        }
        throw e;
      }
      const bot = me?.bot ?? {};
      const id = String(bot.workspace_id || me?.id || '');
      if (!id) throw new AppError(502, 'notion_error', 'Notion did not return an id for this integration.');
      const extra: Record<string, string> = {};
      if (me?.id) extra.botId = String(me.id);
      return {
        credentials: { accessToken: token, extra },
        account: { id, name: String(bot.workspace_name || me?.name || 'Notion workspace'), meta: { botId: me?.id, botName: me?.name } },
      };
    },
  },

  triggers: [],

  actions: [
    {
      key: 'search',
      title: 'Search Notion',
      description:
        'Search the pages and databases that are shared with the integration, by title. Returns id, type (page or database), title and url. Use it first to find the id of a page or database before reading or editing it. Leave query empty to list the most recently edited items.',
      risk: 'read',
      params: S.object({
        query: S.string('Text to look for in titles (empty = most recently edited)'),
        filter: S.enum(['page', 'database'], 'Only return pages or only databases'),
        limit: S.integer('How many results (1-20, default 10)'),
      }),
      run: async (ctx, p) => {
        const query = String(p.query ?? '').trim();
        const filter = p.filter === 'page' || p.filter === 'database' ? p.filter : undefined;
        if (p.filter && !filter) throw new AppError(400, 'bad_request', 'filter must be "page" or "database".');
        const r = await notionCall<any>(ctx, '/v1/search', {
          method: 'POST',
          json: {
            ...(query ? { query } : { sort: { direction: 'descending', timestamp: 'last_edited_time' } }),
            ...(filter ? { filter: { property: 'object', value: filter } } : {}),
            page_size: clamp(p.limit, 10, 20),
          },
        });
        return {
          results: (Array.isArray(r.results) ? r.results : []).map((o: any) => ({
            id: o.id,
            type: o.object,
            title: titleOf(o) || '(untitled)',
            url: o.url,
            last_edited_time: o.last_edited_time,
          })),
        };
      },
    },
    {
      key: 'get_page_content',
      title: 'Read a page',
      description:
        'Read the text content of a Notion page (headings, paragraphs, lists, to-dos, quotes, code, nested blocks) as plain text. Pass the page id from search, or a notion.so link. Long pages are cut off at about 20,000 characters.',
      risk: 'read',
      params: S.object({ page_id: S.string('Notion page id or notion.so link') }, ['page_id']),
      run: async (ctx, p) => {
        const id = notionId(p.page_id, 'page_id');
        const st: ReadState = { requests: 0, chars: 0, truncated: false, lines: [] };
        await readBlocks(ctx, id, 0, st);
        return { page_id: id, text: st.lines.join('\n'), truncated: st.truncated };
      },
    },
    {
      key: 'create_page',
      title: 'Create a page',
      description:
        'Create a new Notion page. Give exactly one parent: parent_page_id (creates a sub-page) or database_id (adds a row to that database, using its title column). The optional content becomes the page body, one paragraph per line ("# " makes a heading, "- " a bullet).',
      risk: 'write',
      params: S.object(
        {
          parent_page_id: S.string('Id of the page to create the new page under'),
          database_id: S.string('Id of the database to add the new page to'),
          title: S.string('Page title'),
          content: S.string('Optional body text; each line becomes its own block'),
        },
        ['title'],
      ),
      summarize: (p) => `Create Notion page “${clip(p.title, 100)}” in ${p.database_id ? `database ${clip(p.database_id, 40)}` : `page ${clip(p.parent_page_id, 40)}`}`,
      run: async (ctx, p) => {
        const title = String(p.title ?? '').trim();
        if (!title) throw new AppError(400, 'bad_request', 'title is required.');
        const hasPage = Boolean(p.parent_page_id);
        const hasDb = Boolean(p.database_id);
        if (hasPage === hasDb) throw new AppError(400, 'bad_request', 'Provide exactly one of parent_page_id or database_id.');
        const blocks = typeof p.content === 'string' ? textToBlocks(p.content) : [];
        let parent: Record<string, string>;
        let properties: Record<string, unknown>;
        if (hasDb) {
          const dbId = notionId(p.database_id, 'database_id');
          const db = await notionCall<any>(ctx, `/v1/databases/${dbId}`);
          const titleProp = Object.entries<any>(db.properties ?? {}).find(([, v]) => v?.type === 'title')?.[0];
          if (!titleProp) throw new AppError(502, 'notion_error', 'That database has no title column, so a page cannot be added to it.');
          parent = { database_id: dbId };
          properties = { [titleProp]: { title: toRichText(title) } };
        } else {
          parent = { page_id: notionId(p.parent_page_id, 'parent_page_id') };
          properties = { title: { title: toRichText(title) } };
        }
        const page = await notionCall<any>(ctx, '/v1/pages', {
          method: 'POST',
          json: { parent, properties, ...(blocks.length ? { children: blocks.slice(0, CHILDREN_PER_REQUEST) } : {}) },
        });
        if (blocks.length > CHILDREN_PER_REQUEST) await appendBlocks(ctx, page.id, blocks.slice(CHILDREN_PER_REQUEST));
        return { created: true, id: page.id, url: page.url, title };
      },
    },
    {
      key: 'append_to_page',
      title: 'Add text to a page',
      description: 'Append text to the end of an existing Notion page (for example a meeting note or a log entry). Each line becomes its own block; "# " makes a heading and "- " a bullet. Existing content is not changed.',
      risk: 'write',
      params: S.object({ page_id: S.string('Notion page id or notion.so link'), text: S.string('Text to append') }, ['page_id', 'text']),
      summarize: (p) => `Append to Notion page ${clip(p.page_id, 40)}: “${clip(p.text, 140)}”`,
      run: async (ctx, p) => {
        const id = notionId(p.page_id, 'page_id');
        const blocks = textToBlocks(String(p.text ?? ''));
        if (!blocks.length) throw new AppError(400, 'bad_request', 'text is required.');
        await appendBlocks(ctx, id, blocks);
        return { appended: true, page_id: id, blocks: blocks.length };
      },
    },
    {
      key: 'query_database',
      title: 'Read database rows',
      description:
        'Read rows from a Notion database in Notion\'s default order. Each row has id, url and its non-empty properties as simple values. Get the database id from search with filter "database".',
      risk: 'read',
      params: S.object({ database_id: S.string('Notion database id or link'), limit: S.integer('How many rows (1-25, default 10)') }, ['database_id']),
      run: async (ctx, p) => {
        const id = notionId(p.database_id, 'database_id');
        const r = await notionCall<any>(ctx, `/v1/databases/${id}/query`, { method: 'POST', json: { page_size: clamp(p.limit, 10, 25) } });
        const rows = (Array.isArray(r.results) ? r.results : []).map((row: any) => {
          const props: Record<string, unknown> = {};
          for (const [name, val] of Object.entries<any>(row.properties ?? {})) {
            const v = propValue(val);
            if (v !== undefined && v !== null && v !== '') props[name] = typeof v === 'string' ? clip(v, 300) : v;
          }
          return { id: row.id, url: row.url, properties: props };
        });
        return { rows, has_more: Boolean(r.has_more) };
      },
    },
  ],
};
