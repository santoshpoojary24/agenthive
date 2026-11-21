/**
 * Small, dependency-free cron support (5 fields: minute hour day-of-month month day-of-week)
 * with IANA timezone awareness. Supports *, lists, ranges, steps and 3-letter names.
 */
export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOWS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseField(raw: string, min: number, max: number, names?: string[], nameOffset = 0): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in "${raw}"`);
    let lo: number;
    let hi: number;
    const val = (s: string) => {
      const idx = names ? names.indexOf(s.toLowerCase()) : -1;
      return idx >= 0 ? idx + nameOffset : Number(s);
    };
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = val(a);
      hi = val(b);
    } else {
      lo = val(rangePart);
      hi = stepPart !== undefined ? max : lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`Value out of range in "${raw}" (allowed ${min}-${max})`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error('A schedule needs 5 parts: minute hour day month weekday');
  const dow = parseField(f[4], 0, 7, DOWS);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: parseField(f[0], 0, 59),
    hour: parseField(f[1], 0, 23),
    dom: parseField(f[2], 1, 31),
    month: parseField(f[3], 1, 12, MONTHS, 1),
    dow,
    domStar: f[2].startsWith('*'),
    dowStar: f[4].startsWith('*'),
  };
}

export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoned(ts: number, tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
  return {
    year: Number(o.year),
    month: Number(o.month),
    day: Number(o.day),
    hour: Number(o.hour) % 24,
    minute: Number(o.minute),
    second: Number(o.second),
    dow: DOWS.indexOf(o.weekday.toLowerCase().slice(0, 3)),
  };
}

/** Next time strictly after `after` that matches the cron expression in the given timezone. */
export function nextCronRun(expr: string, after: Date, tz = 'UTC'): Date | null {
  const spec = parseCron(expr);
  let t = Math.floor(after.getTime() / 60000) * 60000 + 60000;
  for (let i = 0; i < 30000; i++) {
    const p = zoned(t, tz);
    if (!spec.month.has(p.month)) {
      t += (24 * 60 - (p.hour * 60 + p.minute)) * 60000;
      continue;
    }
    const domOk = spec.dom.has(p.day);
    const dowOk = spec.dow.has(p.dow);
    // Standard cron semantics: if both day fields are restricted, either may match.
    const dayOk = spec.domStar || spec.dowStar ? domOk && dowOk : domOk || dowOk;
    if (!dayOk) {
      t += (24 * 60 - (p.hour * 60 + p.minute)) * 60000;
      continue;
    }
    if (!spec.hour.has(p.hour)) {
      t += (60 - p.minute) * 60000;
      continue;
    }
    if (!spec.minute.has(p.minute)) {
      t += 60000;
      continue;
    }
    return new Date(t);
  }
  return null;
}

export function describeCron(expr: string): string {
  const presets: Record<string, string> = {
    '* * * * *': 'Every minute',
    '*/5 * * * *': 'Every 5 minutes',
    '*/15 * * * *': 'Every 15 minutes',
    '*/30 * * * *': 'Every 30 minutes',
    '0 * * * *': 'Every hour',
    '0 9 * * *': 'Every day at 09:00',
    '0 9 * * 1-5': 'Weekdays at 09:00',
    '0 9 * * 1': 'Every Monday at 09:00',
    '0 0 1 * *': 'First day of every month',
  };
  return presets[expr.trim()] || `Cron: ${expr}`;
}
