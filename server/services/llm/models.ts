import type { AiProviderConfig, AiProviderId, Config } from '../../config.ts';
import { describeNetworkError, type Fetcher } from '../../lib/http.ts';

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

/** Enough for the largest hosted catalogues (OpenRouter lists a few hundred). */
const MAX_DISCOVERED_MODELS = 1000;
const LISTING_TIMEOUT_MS = 6_000;

/** The models this app itself is set up to use on a provider (its defaults per tier). */
export function configuredModelsFor(provider: Omit<AiProviderConfig, 'id'> & { id: string }, gemini?: Config['gemini']): string[] {
  const configured = provider.id === 'google' && gemini
    ? [gemini.models.smart, gemini.models.balanced, gemini.models.economy, ...gemini.fallbackModels]
    : [provider.model, provider.models.smart, provider.models.balanced, provider.models.economy];
  return [...new Set(configured.map((m) => m.trim()).filter((m) => Boolean(m) && isUsefulChatModel(m)))];
}

/** Built-in list: what the app is set up to use plus a curated list. Used when a provider's own list cannot be read. */
export function staticModelsFor(provider: Omit<AiProviderConfig, 'id'> & { id: string }, gemini?: Config['gemini']): string[] {
  const curated = ((CURATED_MODELS as Record<string, string[]>)[provider.id] ?? []).map((m) => m.trim()).filter((m) => Boolean(m) && isUsefulChatModel(m));
  return [...new Set([...configuredModelsFor(provider, gemini), ...curated])];
}

function isUsefulChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower) return false;
  if (/(embed|embedding|whisper|tts|dall-e|imagen|veo|rerank|guard|shield|moderation|nemoretriever|neva|deplot|kosmos|paligemma|reward|riva|parse|translate|ocr|asr|aqa|bge-|computer-use|deep-research|antigravity-|robotics|native-audio|flash-image|pro-image|-image\b|-live\b|exp-03-25)/i.test(lower)) {
    return false;
  }
  return true;
}

export interface ModelListing {
  /** Chat models, the app's own defaults first, then the rest A to Z. */
  models: string[];
  /** True when this is the provider's own current list; false when the built-in list is shown instead. */
  live: boolean;
  /** Plain-words reason the provider's own list could not be read (only when live is false). */
  error?: string;
}

/** Google says a wrong key with HTTP 400 (API key not valid); the others say 401 or 403. */
function whyNotListed(status: number, opts: { google?: boolean } = {}): string {
  if (status === 401 || status === 403 || (opts.google && status === 400)) return 'the provider did not accept the API key';
  if (status === 404 || status === 405 || status === 501) return 'this provider does not publish a model list';
  if (status === 429) return 'the provider is rate-limiting requests right now';
  return `the provider answered with HTTP ${status}`;
}

/**
 * The models a provider offers right now, read from the provider itself (one cheap request, no chat messages sent).
 * When that cannot be done the built-in list is returned and says why, so a person still has something to pick from.
 */
export async function listProviderModels(
  provider: Omit<AiProviderConfig, 'id'> & { id: string },
  fetcher: Fetcher = fetch,
  gemini?: Config['gemini'],
  opts: { googleKey?: string; geminiBaseUrl?: string } = {},
): Promise<ModelListing> {
  const builtin = staticModelsFor(provider, gemini);
  const configured = configuredModelsFor(provider, gemini);
  const fallback = (error: string): ModelListing => ({ models: builtin, live: false, error });
  // The provider's own list, plus the curated models this app knows a provider accepts even when its list leaves them out
  // (NVIDIA's /models does); the configured defaults come first.
  const combine = (remote: string[]): ModelListing => {
    const first = new Set(configured);
    const rest = [...new Set([...remote, ...builtin])].filter((id) => !first.has(id)).sort((a, b) => a.localeCompare(b));
    return { models: [...configured, ...rest].slice(0, MAX_DISCOVERED_MODELS), live: true };
  };
  const key = provider.id === 'google' ? opts.googleKey || provider.apiKey || gemini?.apiKey : provider.apiKey;
  if (!key) return fallback('no API key is set');
  const host = (() => {
    try {
      return new URL(provider.baseUrl).host;
    } catch {
      return provider.id;
    }
  })();

  try {
    if (provider.id === 'google') {
      const root = (opts.geminiBaseUrl || provider.baseUrl).replace(/\/+$/, '');
      const remote: string[] = [];
      let pageToken = '';
      // Gemini lists its models a page at a time; the first page alone holds only part of them.
      for (let page = 0; page < 4; page++) {
        const url = `${root}/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const res = await fetcher(url, { method: 'GET', headers: { 'x-goog-api-key': key, accept: 'application/json' }, signal: AbortSignal.timeout(LISTING_TIMEOUT_MS) });
        if (!res.ok) return fallback(whyNotListed(res.status, { google: true }));
        const json = (await res.json()) as Record<string, unknown>;
        for (const item of Array.isArray(json?.models) ? json.models : []) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const methods = Array.isArray(rec.supportedGenerationMethods) ? rec.supportedGenerationMethods : [];
          if (methods.length && !methods.includes('generateContent')) continue;
          const id = (typeof rec.name === 'string' ? rec.name : '').replace(/^models\//, '').trim();
          if (id && isUsefulChatModel(id)) remote.push(id);
        }
        pageToken = typeof json?.nextPageToken === 'string' ? json.nextPageToken : '';
        if (!pageToken) break;
      }
      return remote.length ? combine(remote) : fallback('the provider returned an empty model list');
    }

    const res = await fetcher(`${provider.baseUrl.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
    });
    if (!res.ok) return fallback(whyNotListed(res.status));
    const json = (await res.json()) as Record<string, unknown>;
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const remote: string[] = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as Record<string, unknown>).id : undefined;
      if (typeof id === 'string' && isUsefulChatModel(id)) remote.push(id.trim());
    }
    return remote.length ? combine(remote) : fallback('the provider returned an empty model list');
  } catch (e) {
    return fallback(describeNetworkError(e, host, LISTING_TIMEOUT_MS).reason);
  }
}

/** Models to try when testing a provider: the live list when it can be read, otherwise the built-in one. */
export async function discoverRemoteModels(
  provider: Omit<AiProviderConfig, 'id'> & { id: string },
  fetcher: Fetcher = fetch,
  gemini?: Config['gemini'],
  opts: { googleKey?: string; geminiBaseUrl?: string } = {},
): Promise<string[]> {
  return (await listProviderModels(provider, fetcher, gemini, opts)).models;
}
