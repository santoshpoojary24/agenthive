import fs from 'node:fs';
import path from 'node:path';

const BLOCKED = new Set(['.git', 'node_modules', '.ssh', '.aws', '.gnupg', '.kube']);

export type PathCheck = { ok: true; rel: string } | { ok: false; reason: string };
export type Resolved = { ok: true; abs: string } | { ok: false; reason: string };

const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/**
 * Is this a path the AI may create inside the person's project? The server already filters, but the server is not
 * trusted here: every path is checked again, on the person's own machine, before anything is read or written.
 */
export function cleanRelPath(input: unknown): PathCheck {
  if (typeof input !== 'string') return no('The file name is missing.');
  let p = input.trim().replace(/\\/g, '/');
  if (!p) return no('The file name is empty.');
  if (p.length > 200) return no('The file name is too long.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return no('The file name has hidden characters in it.');
  if (p.startsWith('/') || p.startsWith('~') || /^[a-zA-Z]:/.test(p)) return no('It points outside your project (an absolute path).');
  if (/[<>:"|?*]/.test(p)) return no('The file name has characters that are not allowed on every system.');
  p = p.replace(/^(\.\/)+/, '');
  const segs = p.split('/');
  if (segs.length > 8) return no('The folder is nested too deeply.');
  if (segs.some((s) => s === '..')) return no('It points outside your project (“..”).');
  if (segs.some((s) => s === '' || s === '.' || s !== s.trim() || /[. ]$/.test(s))) return no('The file name is not a normal path.');
  if (segs.some((s) => BLOCKED.has(s.toLowerCase()))) return no('It is inside a folder that is never written to (.git, node_modules, keys).');
  const base = segs[segs.length - 1]!.toLowerCase();
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return no('Secret files like .env are never written.');
  if (/^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/.test(base) || /\.(pem|key|p12|pfx|keystore)$/.test(base)) return no('Key files are never written.');
  return { ok: true, rel: segs.join('/') };
}

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Turns a clean relative path into a real location inside `root`, refusing anything that would end up elsewhere,
 * including through a symbolic link (a link inside the project that points outside it).
 */
export function resolveInside(root: string, rel: string): Resolved {
  const checked = cleanRelPath(rel);
  if (!checked.ok) return checked;
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return no('The project folder cannot be read.');
  }
  const abs = path.resolve(rootReal, checked.rel);
  if (abs === rootReal || !inside(rootReal, abs)) return no('It would end up outside your project.');
  // Walk up to the nearest thing that exists and make sure the real location (after following links) is still inside.
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  try {
    const real = fs.realpathSync(probe);
    if (!inside(rootReal, real)) return no('A link inside your project leads outside it.');
    if (probe === abs && fs.statSync(abs).isDirectory()) return no('A folder with that name already exists.');
  } catch {
    return no('That location cannot be read.');
  }
  return { ok: true, abs };
}
