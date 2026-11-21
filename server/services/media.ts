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
  constructor(private readonly db: Db, config: Config, private readonly log: Logger) {
    this.dir = path.join(config.dataDir, 'media');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  put(workspaceId: string, bytes: Buffer, mime: string, opts: { kind: string; label?: string; ttlDays?: number }): { id: string; size: number } {
    const id = `med_${randomToken(12)}`;
    const ext = mime === 'video/mp4' ? 'mp4' : mime === 'video/webm' ? 'webm' : 'bin';
    const file = `${id}.${ext}`;
    fs.writeFileSync(path.join(this.dir, file), bytes, { mode: 0o600 });
    const now = new Date();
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
    return { id, size: bytes.length };
  }

  /** The file, only for the workspace that owns it. */
  get(workspaceId: string, id: string): { bytes: Buffer; mime: string; label: string | null } | null {
    const r = this.db.get<Row>('SELECT * FROM media_files WHERE id = ? AND workspace_id = ? AND expires_at > ?', id, workspaceId, nowIso());
    if (!r) return null;
    try {
      return { bytes: fs.readFileSync(path.join(this.dir, path.basename(r.file))), mime: r.mime, label: r.label };
    } catch {
      return null;
    }
  }

  countSince(workspaceId: string, kind: string, sinceIso: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM media_files WHERE workspace_id = ? AND kind = ? AND created_at >= ?', workspaceId, kind, sinceIso)?.n ?? 0;
  }

  /** Deletes files whose time is up. Safe to run often. */
  purgeExpired(): number {
    const rows = this.db.all<Row>('SELECT * FROM media_files WHERE expires_at <= ?', nowIso());
    for (const r of rows) {
      try {
        fs.rmSync(path.join(this.dir, path.basename(r.file)), { force: true });
      } catch (e) {
        this.log.warn('could not delete a media file', { id: r.id, error: (e as Error).message });
      }
      this.db.run('DELETE FROM media_files WHERE id = ?', r.id);
    }
    return rows.length;
  }

  /** What a connector action sees: only this workspace's files, by `media:<id>`. */
  accessFor(workspaceId: string): MediaAccess {
    return { read: async (ref) => this.get(workspaceId, ref.replace(/^media:/i, '')) };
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
  remainingToday(workspaceId: string): number {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    return Math.max(0, this.config.videoMaxPerDay - this.media.countSince(workspaceId, 'video', start.toISOString()));
  }

  async generate(workspaceId: string, req: VideoRequest): Promise<{ mediaId: string; size: number; mime: string; model: string }> {
    const prompt = req.prompt.trim();
    if (!prompt) throw new AppError(400, 'bad_request', 'Describe the video first.');
    if (prompt.length > 4000) throw new AppError(400, 'bad_request', 'The video description is too long (4000 characters at most).');
    const key = this.llm.keyFor(workspaceId);
    if (!key) throw new AppError(503, 'ai_not_configured', 'No Gemini API key is configured. Add one in Settings → AI so videos can be made.');
    if (this.remainingToday(workspaceId) <= 0) {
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
    const saved = this.media.put(workspaceId, bytes, mime, { kind: 'video', label: prompt.slice(0, 120) });
    return { mediaId: saved.id, size: saved.size, mime, model };
  }
}
