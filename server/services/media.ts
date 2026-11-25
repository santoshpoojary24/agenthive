import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { nowIso, type Db } from '../db/index.ts';
import { AppError } from '../lib/errors.ts';
import { randomToken } from '../lib/crypto.ts';
import type { Fetcher } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import type { MediaAccess } from '../connectors/types.ts';
import type { LlmGateway } from './llm/index.ts';

interface Row {
  id: string;
  workspace_id: string;
  kind: string;
  mime: string;
  size: number;
  file: string;
  label: string | null;
  created_at: string;
  expires_at: string;
}

/** Files made inside AgentHive (videos, mostly). They sit on disk, belong to one workspace, and are deleted after a few days. */
export class MediaService {
  private readonly dir: string;
  private bucketReady?: Promise<void>;

  constructor(private readonly db: Db, private readonly config: Config, private readonly log: Logger) {
    this.dir = path.join(config.dataDir, 'media');
    if (db.kind === 'sqlite') fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  async put(workspaceId: string, bytes: Buffer, mime: string, opts: { kind: string; label?: string; ttlDays?: number }): Promise<{ id: string; size: number }> {
    const id = `med_${randomToken(12)}`;
    const ext = mime === 'video/mp4' ? 'mp4' : mime === 'video/webm' ? 'webm' : 'bin';
    const file = this.db.kind === 'postgres' ? `${workspaceId}/${id}.${ext}` : `${id}.${ext}`;
    if (this.db.kind === 'postgres') await this.upload(file, bytes, mime);
    else fs.writeFileSync(path.join(this.dir, file), bytes, { mode: 0o600 });
    const now = new Date();
    try {
      this.db.run(
        'INSERT INTO media_files (id, workspace_id, kind, mime, size, file, label, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
        id,
        workspaceId,
        opts.kind,
        mime,
        bytes.length,
        file,
        opts.label ?? null,
        nowIso(),
        new Date(now.getTime() + (opts.ttlDays ?? 7) * 86_400_000).toISOString(),
      );
    } catch (error) {
      if (this.db.kind === 'postgres') {
        try {
          await this.removeObject(file);
        } catch (cleanupError) {
          this.log.error('could not remove an untracked Supabase media object', { id, error: (cleanupError as Error).message });
        }
      } else {
        fs.rmSync(path.join(this.dir, file), { force: true });
      }
      throw error;
    }
    return { id, size: bytes.length };
  }

  /** The file, only for the workspace that owns it. */
  async get(workspaceId: string, id: string): Promise<{ bytes: Buffer; mime: string; label: string | null } | null> {
    const r = this.db.get<Row>('SELECT * FROM media_files WHERE id = ? AND workspace_id = ? AND expires_at > ?', id, workspaceId, nowIso());
    if (!r) return null;
    if (this.db.kind === 'postgres') {
      const bytes = await this.download(r.file);
      return bytes ? { bytes, mime: r.mime, label: r.label } : null;
    }
    try {
      return { bytes: fs.readFileSync(path.join(this.dir, path.basename(r.file))), mime: r.mime, label: r.label };
    } catch {
      return null;
    }
  }

  async countSince(workspaceId: string, kind: string, sinceIso: string): Promise<number> {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM media_files WHERE workspace_id = ? AND kind = ? AND created_at >= ?', workspaceId, kind, sinceIso)?.n ?? 0;
  }

  /** Deletes files whose time is up. Safe to run often. */
  async purgeExpired(): Promise<number> {
    const rows = this.db.all<Row>('SELECT * FROM media_files WHERE expires_at <= ?', nowIso());
    for (const r of rows) {
      if (this.db.kind === 'postgres') {
        await this.removeObject(r.file);
      } else {
        try {
          fs.rmSync(path.join(this.dir, path.basename(r.file)), { force: true });
        } catch (e) {
          this.log.warn('could not delete a media file', { id: r.id, error: (e as Error).message });
        }
      }
      this.db.run('DELETE FROM media_files WHERE id = ?', r.id);
    }
    return rows.length;
  }

  /** Deletes every media file belonging to a workspace (used when deleting a workspace or account). */
  async purgeWorkspace(workspaceId: string): Promise<number> {
    const rows = this.db.all<Row>('SELECT * FROM media_files WHERE workspace_id = ?', workspaceId);
    for (const r of rows) {
      if (this.db.kind === 'postgres') {
        try {
          await this.removeObject(r.file);
        } catch (e) {
          this.log.warn('could not delete Supabase media object during workspace cleanup', { id: r.id, error: (e as Error).message });
        }
      } else {
        try {
          fs.rmSync(path.join(this.dir, path.basename(r.file)), { force: true });
        } catch (e) {
          this.log.warn('could not delete media file during workspace cleanup', { id: r.id, error: (e as Error).message });
        }
      }
      this.db.run('DELETE FROM media_files WHERE id = ?', r.id);
    }
    return rows.length;
  }

  /** What a connector action sees: only this workspace's files, by `media:<id>`. */
  accessFor(workspaceId: string): MediaAccess {
    return { read: async (ref) => this.get(workspaceId, ref.replace(/^media:/i, '')) };
  }

  private async ensureBucket(): Promise<void> {
    if (this.bucketReady) return this.bucketReady;
    this.bucketReady = (async () => {
      const { url, key, bucket } = this.storageConfig();
      const headers = { authorization: `Bearer ${key}`, apikey: key, 'content-type': 'application/json' };
      const response = await fetch(`${url}/storage/v1/bucket/${encodeURIComponent(bucket)}`, { headers });
      if (response.ok) {
        const info = await response.json() as { public?: boolean };
        if (info.public) throw new Error(`Supabase Storage bucket "${bucket}" must be private.`);
        return;
      }
      if (response.status !== 404) {
        throw new Error(`Could not check Supabase Storage bucket "${bucket}" (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
      }
      const created = await fetch(`${url}/storage/v1/bucket`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: bucket, name: bucket, public: false, file_size_limit: 52_428_800 }),
      });
      if (created.status === 409) {
        const existing = await fetch(`${url}/storage/v1/bucket/${encodeURIComponent(bucket)}`, { headers });
        if (!existing.ok) throw new Error(`Could not verify Supabase Storage bucket "${bucket}" (HTTP ${existing.status}).`);
        const info = await existing.json() as { public?: boolean };
        if (info.public) throw new Error(`Supabase Storage bucket "${bucket}" must be private.`);
      } else if (!created.ok) {
        throw new Error(`Could not create private Supabase Storage bucket "${bucket}" (HTTP ${created.status}): ${(await created.text()).slice(0, 300)}`);
      }
    })().catch((error) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  private storageConfig() {
    const url = this.config.supabaseUrl;
    const key = this.config.supabaseServiceRoleKey;
    if (!url || !key) throw new Error('Supabase Storage is not configured.');
    return { url, key, bucket: this.config.supabaseStorageBucket };
  }

  private async upload(objectPath: string, bytes: Buffer, mime: string): Promise<void> {
    await this.uploadObject(objectPath, bytes, mime, false);
  }

  async importObject(objectPath: string, bytes: Buffer, mime: string): Promise<void> {
    await this.uploadObject(objectPath, bytes, mime, true);
  }

  private async uploadObject(objectPath: string, bytes: Buffer, mime: string, upsert: boolean): Promise<void> {
    await this.ensureBucket();
    const { url, key, bucket } = this.storageConfig();
    const response = await fetch(this.objectUrl(url, bucket, objectPath), {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': mime, 'x-upsert': String(upsert) },
      body: new Uint8Array(bytes),
    });
    if (!response.ok) throw new Error(`Supabase Storage upload failed (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
  }

  private async download(objectPath: string): Promise<Buffer | null> {
    const { url, key, bucket } = this.storageConfig();
    const response = await fetch(this.objectUrl(url, bucket, objectPath), {
      headers: { authorization: `Bearer ${key}`, apikey: key },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Supabase Storage download failed (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
    return Buffer.from(await response.arrayBuffer());
  }

  private async removeObject(objectPath: string): Promise<void> {
    const { url, key, bucket } = this.storageConfig();
    const response = await fetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': 'application/json' },
      body: JSON.stringify({ prefixes: [objectPath] }),
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Supabase Storage delete failed (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
  }

  private objectUrl(url: string, bucket: string, objectPath: string): string {
    const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
    return `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encoded}`;
  }
}

export interface VideoRequest {
  prompt: string;
  aspect: '9:16' | '16:9';
  resolution: '720p' | '1080p';
}

/**
 * Text-to-video with Gemini Omni, written from Google's published documentation ("Interactions API"). It has been
 * exercised against a stand-in server only, not against Google's live service, so failures are reported verbatim.
 */
export class VideoService {
  constructor(private readonly config: Config, private readonly llm: LlmGateway, private readonly media: MediaService, private readonly fetcher: Fetcher) {}

  /** How many videos this workspace may still make today (video is the costliest thing the AI does). */
  async remainingToday(workspaceId: string): Promise<number> {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    return Math.max(0, this.config.videoMaxPerDay - await this.media.countSince(workspaceId, 'video', start.toISOString()));
  }

  async generate(workspaceId: string, req: VideoRequest): Promise<{ mediaId: string; size: number; mime: string; model: string }> {
    const prompt = req.prompt.trim();
    if (!prompt) throw new AppError(400, 'bad_request', 'Describe the video first.');
    if (prompt.length > 4000) throw new AppError(400, 'bad_request', 'The video description is too long (4000 characters at most).');
    const key = this.llm.keyFor(workspaceId);
    if (!key) throw new AppError(503, 'ai_not_configured', 'No Gemini API key is configured. Add one in Settings → AI so videos can be made.');
    if (await this.remainingToday(workspaceId) <= 0) {
      throw new AppError(429, 'video_limit', `Today’s limit of ${this.config.videoMaxPerDay} AI videos for this workspace has been reached. Video is the most expensive thing the AI does, so it is capped (the owner of the server can raise VIDEO_MAX_PER_DAY).`);
    }
    const model = this.config.gemini.videoModel;
    let res: Response;
    try {
      res = await this.fetcher(`${this.config.endpoints.gemini.replace(/\/$/, '')}/v1beta/interactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ model, input: prompt, response_format: { type: 'video', aspect_ratio: req.aspect, resolution: req.resolution } }),
        signal: AbortSignal.timeout(8 * 60_000),
      });
    } catch (e) {
      throw new AppError(502, 'video_unreachable', `Could not reach Google to make the video: ${e instanceof Error ? e.message : 'network error'}`);
    }
    const raw = await res.text();
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      /* not JSON: reported below */
    }
    if (!res.ok) {
      const msg = String(body?.error?.message ?? raw.slice(0, 300) ?? res.status);
      if (res.status === 429) throw new AppError(429, 'video_quota', `Google says the video quota for this key is used up (${msg.slice(0, 200)}). Try later, or use a key with billing turned on.`);
      if (res.status === 403 || res.status === 404) throw new AppError(res.status, 'video_not_available', `Google would not make a video with ${model} on this key: ${msg.slice(0, 240)}. Video models may need a paid Google AI plan.`);
      throw new AppError(502, 'video_failed', `Google could not make the video: ${msg.slice(0, 300)}`);
    }
    const steps: any[] = Array.isArray(body?.steps) ? body.steps : [];
    const part = steps
      .filter((s) => s?.type === 'model_output')
      .flatMap((s) => (Array.isArray(s.content) ? s.content : []))
      .find((c: any) => c?.type === 'video');
    if (!part) throw new AppError(502, 'video_failed', 'Google answered, but there was no video in the answer. Try a different description.');
    if (!part.data) throw new AppError(502, 'video_failed', 'Google returned the video as a file link instead of the video itself. That way of receiving videos is not supported yet.');
    const bytes = Buffer.from(String(part.data), 'base64');
    if (bytes.length < 100) throw new AppError(502, 'video_failed', 'Google returned an empty video.');
    const mime = String(part.mime_type || 'video/mp4');
    const saved = await this.media.put(workspaceId, bytes, mime, { kind: 'video', label: prompt.slice(0, 120) });
    return { mediaId: saved.id, size: saved.size, mime, model };
  }
}
