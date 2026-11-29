import fs from 'node:fs';
import path from 'node:path';
import type { RequestHandler } from 'express';

const TYPES: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.html': 'text/html; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/**
 * Serves the .br / .gz copy that the build made next to each app file, when the browser accepts it. The smaller copy is
 * made once at build time, so a small server spends no CPU compressing the same script for every visitor.
 * Anything that has no pre-made copy falls through to the normal static handler.
 */
export function servePrecompressed(root: string, cacheControl: string): RequestHandler {
  const resolvedRoot = path.resolve(root);
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const type = TYPES[path.extname(req.path).toLowerCase()];
    if (!type) return next();
    const accept = String(req.headers['accept-encoding'] ?? '');
    const choice = /\bbr\b/.test(accept) ? { enc: 'br', ext: '.br' } : /\bgzip\b/.test(accept) ? { enc: 'gzip', ext: '.gz' } : null;
    if (!choice) return next();
    let decoded: string;
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    const file = path.resolve(resolvedRoot, '.' + path.sep + decoded);
    if (!file.startsWith(resolvedRoot + path.sep)) return next();
    const packed = file + choice.ext;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(packed);
      if (!stat.isFile()) return next();
    } catch {
      return next();
    }
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Encoding', choice.enc);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${choice.ext}"`);
    if (req.headers['if-none-match'] === res.getHeader('ETag')) {
      res.status(304).end();
      return;
    }
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(packed).on('error', next).pipe(res);
  };
}
