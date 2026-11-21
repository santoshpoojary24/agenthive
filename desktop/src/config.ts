import fs from 'node:fs';
import path from 'node:path';
import { parseServerUrl } from './urls';

export type Mode = 'cloud' | 'local';
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface DesktopConfig {
  version: 1;
  /** null until the person has chosen on first run */
  mode: Mode | null;
  cloudUrl: string | null;
  localPort: number;
  launchAtLogin: boolean;
  closeToTray: boolean;
  keepAwake: boolean;
  bounds: Bounds | null;
  maximized: boolean;
  trayHintShown: boolean;
}

export const DEFAULT_PORT = 38417;
export const DEFAULTS: DesktopConfig = { version: 1, mode: null, cloudUrl: null, localPort: DEFAULT_PORT, launchAtLogin: false, closeToTray: true, keepAwake: true, bounds: null, maximized: false, trayHintShown: false };

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const int = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : d);

/** Reads whatever is in the file and returns a safe config: a wrong or missing field falls back to its default, and nothing throws. */
export function normalizeConfig(raw: unknown): DesktopConfig {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cloud = typeof r.cloudUrl === 'string' ? parseServerUrl(r.cloudUrl) : null;
  const b = r.bounds as Record<string, unknown> | null | undefined;
  const bounds = b && typeof b === 'object' && [b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n)) ? { x: Math.round(b.x as number), y: Math.round(b.y as number), width: Math.round(b.width as number), height: Math.round(b.height as number) } : null;
  const cloudUrl = cloud?.ok ? cloud.origin : null;
  let mode: Mode | null = r.mode === 'cloud' || r.mode === 'local' ? r.mode : null;
  if (mode === 'cloud' && !cloudUrl) mode = null; // cloud without a usable address means the person has to choose again
  return {
    version: 1,
    mode,
    cloudUrl,
    localPort: int(r.localPort, 1024, 65535, DEFAULT_PORT),
    launchAtLogin: bool(r.launchAtLogin, DEFAULTS.launchAtLogin),
    closeToTray: bool(r.closeToTray, DEFAULTS.closeToTray),
    keepAwake: bool(r.keepAwake, DEFAULTS.keepAwake),
    bounds,
    maximized: bool(r.maximized, false),
    trayHintShown: bool(r.trayHintShown, false),
  };
}

/** The settings file. Written all at once (never half-written) and readable only by the person who owns it. */
export class ConfigStore {
  private cache: DesktopConfig | null = null;
  constructor(private readonly file: string) {}

  load(): DesktopConfig {
    if (this.cache) return this.cache;
    let text: string | null = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      /* first run */
    }
    if (text === null) return (this.cache = { ...DEFAULTS });
    try {
      this.cache = normalizeConfig(JSON.parse(text));
    } catch {
      // A damaged file is kept aside for inspection and the app starts from the defaults.
      try {
        fs.renameSync(this.file, `${this.file}.damaged`);
      } catch {
        /* ignore */
      }
      this.cache = { ...DEFAULTS };
    }
    return this.cache;
  }

  update(patch: Partial<DesktopConfig>): DesktopConfig {
    const next = normalizeConfig({ ...this.load(), ...patch });
    this.cache = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return next;
  }
}
