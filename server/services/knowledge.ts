import type { Config } from '../config.ts';
import { type Db, nowIso } from '../db/index.ts';
import { newId, sha256Hex } from '../lib/crypto.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import { safeFetch } from '../lib/ssrf.ts';
import type { LlmGateway } from './llm/index.ts';

export interface KnowledgeHit {
  docId: string;
  docName: string;
  chunkId: string;
  text: string;
  score: number;
}

const MAX_DOC_CHARS = 400_000;

/** Split text into ~900-char chunks on paragraph/sentence boundaries with a small overlap. */
export function chunkText(text: string, target = 900, overlap = 120): string[] {
  const clean = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n\n+/);
  const chunks: string[] = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = '';
  };
  const pushLong = (p: string) => {
    const sentences = p.match(/[^.!?\n]+[.!?]*\s*|\n/g) ?? [p];
    for (const s of sentences) {
      if (s.length > target * 1.5) {
        for (let i = 0; i < s.length; i += target) {
          if (cur.length + Math.min(target, s.length - i) > target) flush();
          cur += s.slice(i, i + target);
        }
        continue;
      }
      if (cur.length + s.length > target) {
        const tail = cur.slice(-overlap);
        flush();
        cur = tail && /\s/.test(tail) ? tail.slice(tail.indexOf(' ') + 1) : '';
      }
      cur += s;
    }
  };
  for (const p of paras) {
    if (p.length > target) {
      pushLong(p);
      cur += '\n\n';
      continue;
    }
    if (cur.length + p.length + 2 > target) {
      const tail = cur.slice(-overlap);
      flush();
      cur = tail && /\s/.test(tail) ? tail.slice(tail.indexOf(' ') + 1) + '\n\n' : '';
    }
    cur += p + '\n\n';
  }
  flush();
  return chunks;
}

function htmlToText(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim() ?? '';
  const text = html
    .replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
  return { title, text };
}

function ftsQuery(q: string): string | null {
  const tokens = (q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).slice(0, 24);
  if (!tokens.length) return null;
  return [...new Set(tokens)].map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export class KnowledgeService {
  constructor(
    private readonly db: Db,
    private readonly llm: LlmGateway,
    private readonly config: Config,
    private readonly log: Logger,
  ) {}

  list(workspaceId: string) {
    return this.db
      .all<any>(
        `SELECT id, name, source, source_url, char_count, chunk_count, embedded, created_at, updated_at,
                (content LIKE '%[[%]]%') AS has_blanks
         FROM knowledge_docs WHERE workspace_id = ? ORDER BY created_at DESC`,
        workspaceId,
      )
      .map((d) => ({ id: d.id, name: d.name, source: d.source, sourceUrl: d.source_url, charCount: d.char_count, chunkCount: d.chunk_count, embedded: Boolean(d.embedded), hasBlanks: Boolean(d.has_blanks), createdAt: d.created_at, updatedAt: d.updated_at }));
  }

  get(workspaceId: string, docId: string) {
    const doc = this.db.get<any>('SELECT * FROM knowledge_docs WHERE id = ? AND workspace_id = ?', docId, workspaceId);
    if (!doc) throw notFound('Document');
    return doc;
  }

  async addText(workspaceId: string, input: { name: string; content: string; source?: 'text' | 'upload' | 'url'; sourceUrl?: string; userId?: string }) {
    const content = input.content.replace(/\u0000/g, '').trim();
    if (content.length < 3) throw badRequest('The document is empty.');
    if (content.length > MAX_DOC_CHARS) throw badRequest(`Documents can be up to ${MAX_DOC_CHARS.toLocaleString()} characters.`);
    const hash = sha256Hex(content);
    const dup = this.db.get<{ id: string }>('SELECT id FROM knowledge_docs WHERE workspace_id = ? AND content_hash = ?', workspaceId, hash);
    if (dup) return { id: dup.id, duplicate: true };
    const id = newId('doc');
    const chunks = chunkText(content);
    const now = nowIso();
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO knowledge_docs (id, workspace_id, name, source, source_url, content, content_hash, char_count, chunk_count, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        workspaceId,
        input.name.slice(0, 200),
        input.source ?? 'text',
        input.sourceUrl ?? null,
        content,
        hash,
        content.length,
        chunks.length,
        input.userId ?? null,
        now,
        now,
      );
      chunks.forEach((text, idx) => {
        const cid = newId('chk');
        this.db.run('INSERT INTO knowledge_chunks (id, doc_id, workspace_id, idx, text) VALUES (?,?,?,?,?)', cid, id, workspaceId, idx, text);
        this.db.run('INSERT INTO knowledge_fts (text, chunk_id, doc_id, workspace_id) VALUES (?,?,?,?)', text, cid, id, workspaceId);
      });
    });
    // Best-effort semantic indexing in the background; keyword search works immediately.
    void this.embedDoc(workspaceId, id).catch((e) => this.log.warn('embedding skipped', { docId: id, error: String(e?.message || e) }));
    return { id, duplicate: false, chunks: chunks.length };
  }

  /** Changes a document's title and/or text in place (same id), and re-indexes it. */
  async update(workspaceId: string, docId: string, input: { name?: string; content?: string }) {
    const doc = this.get(workspaceId, docId);
    const name = (input.name ?? doc.name).trim().slice(0, 200);
    if (!name) throw badRequest('Give the document a title.');
    const content = (input.content ?? String(doc.content)).replace(/\u0000/g, '').trim();
    if (content.length < 3) throw badRequest('The document is empty.');
    if (content.length > MAX_DOC_CHARS) throw badRequest(`Documents can be up to ${MAX_DOC_CHARS.toLocaleString()} characters.`);
    const hash = sha256Hex(content);
    const dup = this.db.get<{ id: string; name: string }>('SELECT id, name FROM knowledge_docs WHERE workspace_id = ? AND content_hash = ? AND id != ?', workspaceId, hash, docId);
    if (dup) throw badRequest(`“${dup.name}” already says exactly this.`);
    const textChanged = content !== String(doc.content).trim();
    const now = nowIso();
    if (!textChanged) {
      this.db.run('UPDATE knowledge_docs SET name = ?, updated_at = ? WHERE id = ?', name, now, docId);
      return { id: docId, chunks: doc.chunk_count as number };
    }
    const chunks = chunkText(content);
    this.db.tx(() => {
      this.db.run('DELETE FROM knowledge_fts WHERE doc_id = ?', docId);
      this.db.run('DELETE FROM knowledge_chunks WHERE doc_id = ?', docId);
      this.db.run('UPDATE knowledge_docs SET name = ?, content = ?, content_hash = ?, char_count = ?, chunk_count = ?, embedded = 0, updated_at = ? WHERE id = ?', name, content, hash, content.length, chunks.length, now, docId);
      chunks.forEach((text, idx) => {
        const cid = newId('chk');
        this.db.run('INSERT INTO knowledge_chunks (id, doc_id, workspace_id, idx, text) VALUES (?,?,?,?,?)', cid, docId, workspaceId, idx, text);
        this.db.run('INSERT INTO knowledge_fts (text, chunk_id, doc_id, workspace_id) VALUES (?,?,?,?)', text, cid, docId, workspaceId);
      });
    });
    void this.embedDoc(workspaceId, docId).catch((e) => this.log.warn('embedding skipped', { docId, error: String(e?.message || e) }));
    return { id: docId, chunks: chunks.length };
  }

  /** Adds a paragraph to a named document of ours (made if it does not exist yet). Used for "Answers from the team". */
  async appendToDoc(workspaceId: string, name: string, addition: string, userId?: string | null) {
    const doc = this.db.get<{ id: string; content: string }>(`SELECT id, content FROM knowledge_docs WHERE workspace_id = ? AND name = ? AND source = 'text' ORDER BY created_at LIMIT 1`, workspaceId, name);
    if (!doc) return this.addText(workspaceId, { name, content: addition, source: 'text', userId: userId ?? undefined });
    const content = `${doc.content.trim()}\n\n${addition.trim()}`;
    if (content.length > MAX_DOC_CHARS) throw badRequest(`“${name}” is full. Move some of it into other documents first.`);
    this.remove(workspaceId, doc.id);
    return this.addText(workspaceId, { name, content, source: 'text', userId: userId ?? undefined });
  }

  async addUrl(workspaceId: string, url: string, userId?: string) {
    const res = await safeFetch(url, { allowPrivate: this.config.allowPrivateNetwork, allowHttp: this.config.allowPrivateNetwork, maxBytes: 3_000_000 });
    if (res.status >= 400) throw badRequest(`Could not fetch that page (HTTP ${res.status}).`);
    const ct = res.headers['content-type'] || '';
    let name = new URL(url).hostname + new URL(url).pathname;
    let text = res.text;
    if (/html/i.test(ct) || /^\s*<(!doctype|html)/i.test(text)) {
      const parsed = htmlToText(text);
      text = parsed.text;
      if (parsed.title) name = parsed.title;
    }
    return this.addText(workspaceId, { name: name.slice(0, 160), content: text, source: 'url', sourceUrl: url, userId });
  }

  remove(workspaceId: string, docId: string): void {
    this.get(workspaceId, docId);
    this.db.tx(() => {
      this.db.run('DELETE FROM knowledge_fts WHERE doc_id = ?', docId);
      this.db.run('DELETE FROM knowledge_docs WHERE id = ? AND workspace_id = ?', docId, workspaceId);
    });
  }

  async embedDoc(workspaceId: string, docId: string): Promise<void> {
    if (!this.llm.supportsEmbeddings(workspaceId)) return;
    const chunks = this.db.all<{ id: string; text: string }>('SELECT id, text FROM knowledge_chunks WHERE doc_id = ? AND embedding IS NULL ORDER BY idx', docId);
    if (!chunks.length) return;
    const out = await this.llm.embed({ workspaceId, purpose: 'knowledge.embed' }, chunks.map((c) => c.text), 'document');
    if (!out) return;
    this.db.tx(() => {
      chunks.forEach((c, i) => {
        const buf = Buffer.from(new Float32Array(out.vectors[i]).buffer);
        this.db.run('UPDATE knowledge_chunks SET embedding = ?, embedding_model = ? WHERE id = ?', buf, out.model, c.id);
      });
      this.db.run('UPDATE knowledge_docs SET embedded = 1 WHERE id = ?', docId);
    });
  }

  private keywordSearch(workspaceId: string, query: string, limit: number): KnowledgeHit[] {
    const q = ftsQuery(query);
    if (!q) return [];
    const rows = this.db.kind === 'postgres'
      ? this.db.all<any>(
          `SELECT f.chunk_id, f.doc_id, f.text, d.name,
                  ts_rank(to_tsvector('simple', f.text), websearch_to_tsquery('simple', ?)) AS rank
           FROM knowledge_fts f JOIN knowledge_docs d ON d.id = f.doc_id
           WHERE to_tsvector('simple', f.text) @@ websearch_to_tsquery('simple', ?) AND f.workspace_id = ?
           ORDER BY rank DESC LIMIT ?`,
          q,
          q,
          workspaceId,
          limit,
        )
      : this.db.all<any>(
          `SELECT f.chunk_id, f.doc_id, f.text, d.name, bm25(knowledge_fts) AS rank
           FROM knowledge_fts f JOIN knowledge_docs d ON d.id = f.doc_id
           WHERE knowledge_fts MATCH ? AND f.workspace_id = ? ORDER BY rank LIMIT ?`,
          q,
          workspaceId,
          limit,
        );
    return rows.map((r) => ({ docId: r.doc_id, docName: r.name, chunkId: r.chunk_id, text: r.text, score: -r.rank }));
  }

  private async semanticSearch(workspaceId: string, query: string, limit: number, meta: { agentId?: string | null }): Promise<KnowledgeHit[]> {
    if (!this.llm.supportsEmbeddings(workspaceId)) return [];
    const rows = this.db.all<{ id: string; doc_id: string; text: string; embedding: Uint8Array; name: string }>(
      `SELECT c.id, c.doc_id, c.text, c.embedding, d.name FROM knowledge_chunks c JOIN knowledge_docs d ON d.id = c.doc_id
       WHERE c.workspace_id = ? AND c.embedding IS NOT NULL LIMIT 20000`,
      workspaceId,
    );
    if (!rows.length) return [];
    const q = await this.llm.embed({ workspaceId, agentId: meta.agentId, purpose: 'knowledge.query' }, [query.slice(0, 1000)], 'query');
    if (!q) return [];
    const qv = new Float32Array(q.vectors[0]);
    return rows
      .map((r) => {
        const buf = Buffer.from(r.embedding);
        const v = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
        return { docId: r.doc_id, docName: r.name, chunkId: r.id, text: r.text, score: cosine(qv, v) };
      })
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** Hybrid retrieval: BM25 keyword + (when available) embeddings, merged with reciprocal-rank fusion. */
  async search(workspaceId: string, query: string, opts: { topK?: number; agentId?: string | null } = {}): Promise<KnowledgeHit[]> {
    const topK = Math.min(Math.max(opts.topK ?? 4, 1), 12);
    const kw = this.keywordSearch(workspaceId, query, topK * 3);
    let sem: KnowledgeHit[] = [];
    try {
      sem = await this.semanticSearch(workspaceId, query, topK * 3, { agentId: opts.agentId });
    } catch (e) {
      this.log.warn('semantic search unavailable, using keywords only', { error: String((e as Error)?.message || e) });
    }
    if (!sem.length) return kw.slice(0, topK);
    const fused = new Map<string, KnowledgeHit & { rrf: number }>();
    const add = (list: KnowledgeHit[]) =>
      list.forEach((h, i) => {
        const cur = fused.get(h.chunkId);
        const s = 1 / (60 + i + 1);
        if (cur) cur.rrf += s;
        else fused.set(h.chunkId, { ...h, rrf: s });
      });
    add(kw);
    add(sem);
    return [...fused.values()]
      .sort((a, b) => b.rrf - a.rrf)
      .slice(0, topK)
      .map(({ rrf, ...h }) => ({ ...h, score: rrf }));
  }

  stats(workspaceId: string) {
    return this.db.get<{ docs: number; chunks: number; chars: number }>(
      `SELECT COUNT(*) AS docs, COALESCE(SUM(chunk_count),0) AS chunks, COALESCE(SUM(char_count),0) AS chars FROM knowledge_docs WHERE workspace_id = ?`,
      workspaceId,
    )!;
  }
}
