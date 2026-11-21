// Small network helpers: who may talk to the gateway, and how often.

export function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

/** "10.0.0.5", "10.0.0.0/8". Throws a message that says what is wrong, because this comes from a person's settings. */
export function parseAllow(list: string[]): { base: number; mask: number }[] {
  return list.map((raw) => {
    const [ip, bits = '32'] = raw.trim().split('/');
    const base = ipToInt(ip ?? '');
    const n = Number(bits);
    if (base === null || !Number.isInteger(n) || n < 0 || n > 32) throw new Error(`"${raw}" is not an IPv4 address or range such as 203.0.113.7 or 10.0.0.0/8.`);
    const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
    return { base: (base & mask) >>> 0, mask };
  });
}

export class Allow {
  private readonly rules: { base: number; mask: number }[];
  constructor(list: string[]) {
    this.rules = parseAllow(list);
  }
  has(ip: string): boolean {
    const v = ipToInt(ip.replace(/^::ffff:/i, ''));
    return v !== null && this.rules.some((r) => ((v & r.mask) >>> 0) === r.base);
  }
}

/** At most `limit` hits per `windowMs` for each key. */
export class RateWindow {
  private hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  take(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    return true;
  }
}

/** Replaces the secret at the end of a line address so it can be logged. */
export const maskLineUrl = (url: string) => url.replace(/(\/voice\/in\/[^/]+\/)[^/?#]+/, '$1…');
