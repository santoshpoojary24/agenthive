/** Largest single file the AI Engineer will keep, and the most files and bytes in one session. */
export const MAX_FILE_BYTES = 200_000;
export const MAX_SESSION_FILES = 40;
export const MAX_SESSION_BYTES = 1_500_000;

const BLOCKED_SEGMENTS = new Set(['.git', 'node_modules', '.ssh', '.aws', '.gnupg', '.kube']);

/**
 * A file path the AI proposes is only ever a path *inside the developer's project folder*. This returns the cleaned
 * path, or null when it could point outside the project (absolute, "..", drive letters), at secrets (.env, keys), or at
 * version-control and dependency folders. The editor extension checks again before it writes anything.
 */
export function safeRelPath(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let p = input.trim().replace(/\\/g, '/');
  if (!p || p.length > 200) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return null;
  if (p.startsWith('/') || p.startsWith('~') || /^[a-zA-Z]:/.test(p)) return null;
  if (/[<>:"|?*]/.test(p)) return null; // not valid on Windows, so not a path we want to create anywhere
  p = p.replace(/^(\.\/)+/, '');
  const segs = p.split('/');
  if (segs.length > 8) return null;
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s !== s.trim() || /[. ]$/.test(s))) return null;
  if (segs.some((s) => BLOCKED_SEGMENTS.has(s.toLowerCase()))) return null;
  const base = segs[segs.length - 1]!.toLowerCase();
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return null;
  if (/^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/.test(base) || /\.(pem|key|p12|pfx|keystore)$/.test(base)) return null;
  return segs.join('/');
}
