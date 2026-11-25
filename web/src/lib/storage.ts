const OPTIONAL_KEY_RE = /^(ah\.|agenthive\.|agenthive:)/;
const memory = new Map<string, string>();
let optionalAllowed = false;

export function isOptionalStorageAllowed(): boolean {
  return optionalAllowed;
}

export function setOptionalStorageAllowed(allowed: boolean): void {
  optionalAllowed = allowed;
  if (!allowed) {
    clearOptionalStorage();
    return;
  }
  try {
    if (typeof localStorage === 'undefined') return;
    for (const [k, v] of memory.entries()) {
      if (OPTIONAL_KEY_RE.test(k)) localStorage.setItem(k, v);
    }
  } catch {
    /* ignore */
  }
}

export function clearOptionalStorage(): void {
  for (const k of [...memory.keys()]) {
    if (OPTIONAL_KEY_RE.test(k)) memory.delete(k);
  }
  try {
    if (typeof localStorage === 'undefined') return;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && OPTIONAL_KEY_RE.test(k)) localStorage.removeItem(k);
    }
  } catch {
    /* ignore */
  }
}

/** Browser storage that respects cookie/preferences consent and never throws (private windows, blocked storage). */
export const store = {
  get(key: string): string | null {
    if (memory.has(key)) return memory.get(key) ?? null;
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    memory.set(key, value);
    if (OPTIONAL_KEY_RE.test(key) && !optionalAllowed) return;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
    } catch {
      /* ignore */
    }
  },
  del(key: string) {
    memory.delete(key);
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
  json<T>(key: string, fallback: T): T {
    try {
      const v = this.get(key);
      return v ? (JSON.parse(v) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  setJson(key: string, value: unknown) {
    this.set(key, JSON.stringify(value));
  },
};
