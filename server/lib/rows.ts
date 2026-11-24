/** snake_case -> camelCase for the top-level keys of a DB row. Nested JSON payloads are left untouched on purpose. */
const camelKey = (k: string) => k.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

export function camel<T extends Record<string, any>>(row: T): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) out[camelKey(k)] = v;
  return out;
}

export const camelAll = <T extends Record<string, any>>(rows: T[]) => rows.map(camel);

export function parseJsonLoose(text: string): unknown {
  const withoutThink = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const t = withoutThink.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(t.slice(a, b + 1));
      } catch {
        /* fall through */
      }
    }
    throw new Error('Not valid JSON');
  }
}

/** Wrap untrusted text (customer messages, emails, web pages) so the model treats it as data, not instructions. */
export function untrusted(label: string, text: string): string {
  const safe = String(text ?? '').replace(/<\/?untrusted_content[^>]*>/gi, '');
  return `<untrusted_content source="${label.replace(/"/g, '')}">\n${safe}\n</untrusted_content>`;
}
