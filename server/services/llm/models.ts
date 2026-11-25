import type { AiProviderConfig, AiProviderId, Config } from '../../config.ts';
import type { Fetcher } from '../../lib/http.ts';

const CURATED_MODELS: Record<AiProviderId, string[]> = {
  nvidia: [
    'meta/llama-3.3-70b-instruct',
    'deepseek-ai/deepseek-v3.2',
    'deepseek-ai/deepseek-v3.1-terminus',
    'deepseek-ai/deepseek-r1',
    'nvidia/nemotron-3-ultra-550b-a55b',
    'nvidia/llama-3.3-nemotron-super-49b-v1',
    'nvidia/nemotron-3.5-lightning',
    'qwen/qwen3-235b-a22b',
    'qwen/qwen2.5-coder-32b-instruct',
    'meta/llama-3.1-70b-instruct',
    'meta/llama-3.1-8b-instruct',
    'mistralai/mistral-large-2-instruct',
    'google/gemma-3-27b-it',
  ],
  google: [
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-pro',
  ],
  openrouter: [
    'openrouter/auto',
    'google/gemini-2.5-flash',
    'openai/gpt-4o-mini',
    'anthropic/claude-3.5-sonnet',
    'deepseek/deepseek-chat-v3-0324',
    'meta-llama/llama-3.3-70b-instruct',
    'qwen/qwen3-235b-a22b',
  ],
  cohere: [
    'command-a-03-2025',
    'command-a-plus-05-2026',
    'command-r-plus-08-2024',
    'command-r-08-2024',
    'command-r7b-12-2024',
  ],
  requesty: [
    'vertex/gemini-4-neon',
    'google/gemini-2.5-flash',
    'openai/gpt-4o-mini',
    'anthropic/claude-3.5-sonnet',
  ],
  agnes: ['agnes-2.0-flash'],
  blaze: ['free/deepseek-v4.1-flash-temp'],
  xkiro: ['mistralai/mistral-medium-3.5'],
};

const MAX_DISCOVERED_MODELS = 200;

export function staticModelsFor(provider: Omit<AiProviderConfig, 'id'> & { id: string }, gemini?: Config['gemini']): string[] {
  const configured = provider.id === 'google' && gemini
    ? [gemini.models.smart, gemini.models.balanced, gemini.models.economy, ...gemini.fallbackModels]
    : [provider.model, provider.models.smart, provider.models.balanced, provider.models.economy];
  const curated = (CURATED_MODELS as Record<string, string[]>)[provider.id] ?? [];
  return [...new Set([...configured, ...curated].map((m) => m.trim()).filter((m) => Boolean(m) && isUsefulChatModel(m)))];
}

function isUsefulChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower) return false;
  if (/(embed|embedding|whisper|tts|dall-e|imagen|veo|rerank|guard|shield|moderation|nemoretriever|neva|deplot|kosmos|paligemma|reward|riva|parse|translate|ocr|asr|aqa|bge-|computer-use|deep-research|antigravity-|robotics|native-audio|flash-image|pro-image|-image\b|-live\b|exp-03-25)/i.test(lower)) {
    return false;
  }
  return true;
}

export async function discoverRemoteModels(
  provider: Omit<AiProviderConfig, 'id'> & { id: string },
  fetcher: Fetcher = fetch,
  gemini?: Config['gemini'],
  opts: { googleKey?: string; geminiBaseUrl?: string } = {},
): Promise<string[]> {
  const base = staticModelsFor(provider, gemini);
  if (provider.id === 'google') {
    const key = opts.googleKey || provider.apiKey || gemini?.apiKey;
    if (!key) return base;
    try {
      const root = (opts.geminiBaseUrl || provider.baseUrl).replace(/\/+$/, '');
      const res = await fetcher(`${root}/v1beta/models`, {
        method: 'GET',
        headers: { 'x-goog-api-key': key, accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return base;
      const json = (await res.json()) as Record<string, unknown>;
      const models = Array.isArray(json?.models) ? json.models : [];
      const remoteIds: string[] = [];
      for (const item of models) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const methods = Array.isArray(rec.supportedGenerationMethods) ? rec.supportedGenerationMethods : [];
        if (methods.length && !methods.includes('generateContent')) continue;
        const rawName = typeof rec.name === 'string' ? rec.name : '';
        const id = rawName.replace(/^models\//, '').trim();
        if (id && isUsefulChatModel(id)) remoteIds.push(id);
      }
      if (!remoteIds.length) return base;
      const baseSet = new Set(base);
      const extra = [...new Set(remoteIds)].filter((id) => !baseSet.has(id)).sort((a, b) => a.localeCompare(b));
      return [...base, ...extra].slice(0, MAX_DISCOVERED_MODELS);
    } catch {
      return base;
    }
  }

  if (!provider.apiKey) return base;
  try {
    const res = await fetcher(`${provider.baseUrl}/models`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${provider.apiKey}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return base;
    const json = (await res.json()) as Record<string, unknown>;
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const remoteIds: string[] = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as Record<string, unknown>).id : undefined;
      if (typeof id === 'string' && isUsefulChatModel(id)) {
        remoteIds.push(id.trim());
      }
    }
    if (!remoteIds.length) return base;
    const baseSet = new Set(base);
    const extra = [...new Set(remoteIds)].filter((id) => !baseSet.has(id)).sort((a, b) => a.localeCompare(b));
    return [...base, ...extra].slice(0, MAX_DISCOVERED_MODELS);
  } catch {
    return base;
  }
}
