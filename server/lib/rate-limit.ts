import type { NextFunction, Request, Response } from 'express';
import { tooMany } from './errors.ts';

/** In-memory sliding-window limiter. Suitable for a single instance (documented in README). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private timer: NodeJS.Timeout;

  constructor(private readonly windowMs: number, private readonly max: number) {
    this.timer = setInterval(() => this.sweep(), Math.max(10_000, windowMs)).unref();
  }

  /** @returns true if allowed */
  take(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) || []).filter((t) => t > cutoff);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }

  private sweep() {
    const cutoff = Date.now() - this.windowMs;
    for (const [k, v] of this.hits) {
      const kept = v.filter((t) => t > cutoff);
      if (kept.length) this.hits.set(k, kept);
      else this.hits.delete(k);
    }
  }

  stop() {
    clearInterval(this.timer);
  }

  middleware(keyFn: (req: Request) => string = (r) => r.ip || 'unknown') {
    return (req: Request, _res: Response, next: NextFunction) => {
      if (!this.take(keyFn(req))) return next(tooMany());
      next();
    };
  }
}
