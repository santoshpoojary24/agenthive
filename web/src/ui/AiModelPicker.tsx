import { useState } from 'react';
import { useWQuery } from '../lib/query';
import { Field, Input, Select } from './kit';

export interface AiModelProviderOption {
  id: string;
  name: string;
  configured: boolean;
  locked?: boolean;
  isExternal?: boolean;
  defaultModel: string;
  workingModels?: string[];
  models: string[];
  unavailableCount?: number;
}

export interface AiModelCatalogResponse {
  preferredProvider: string | null;
  preferredModel: string | null;
  providers: AiModelProviderOption[];
}

const CUSTOM_SENTINEL = '__custom__';

export function useAiModelCatalog(enabled = true) {
  return useWQuery<AiModelCatalogResponse>('/ai/models', { enabled, staleTime: 60_000 });
}

export function AiModelPicker({
  provider,
  model,
  onChange,
  autoLabel = 'Auto (fallback)',
  disabled = false,
  compact = false,
  providerLabel = 'AI provider',
  modelLabel = 'AI model',
  providerHint = 'Prefer a provider. Auto-falls back if limit exceeded.',
  modelHint = 'Only verified working models are listed here.',
}: {
  provider: string;
  model: string;
  onChange: (next: { provider: string; model: string }) => void;
  autoLabel?: string;
  disabled?: boolean;
  compact?: boolean;
  providerLabel?: string;
  modelLabel?: string;
  providerHint?: string;
  modelHint?: string;
}) {
  const catalog = useAiModelCatalog();
  const credits = useWQuery<{ balancePaise: number }>('/credits', { poll: 20_000 });
  const [customMode, setCustomMode] = useState(false);
  const providers = catalog.data?.providers ?? [];
  const selectedProvider = providers.find((p) => p.id === provider);
  const selectedProviderLocked =
    selectedProvider?.locked ||
    (credits.isError || (credits.data !== undefined && credits.data.balancePaise <= 0)) && provider !== 'google';
  const knownModels = selectedProvider?.models ?? [];
  const workingSet = new Set(selectedProvider?.workingModels ?? []);
  const modelOptions = model && !knownModels.includes(model) ? [model, ...knownModels] : knownModels;
  const labelForModel = (m: string) => (workingSet.has(m) ? `✓ ${m}` : m);

  const handleProviderChange = (nextProvider: string) => {
    setCustomMode(false);
    onChange({ provider: nextProvider, model: '' });
  };

  const handleModelChange = (nextModel: string) => {
    if (nextModel === CUSTOM_SENTINEL) {
      setCustomMode(true);
      return;
    }
    setCustomMode(false);
    onChange({ provider, model: nextModel });
  };

  if (compact) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          value={provider}
          disabled={disabled || catalog.isLoading}
          onChange={(e) => handleProviderChange(e.target.value)}
          aria-label={providerLabel}
          title="AI provider (auto-falls back when quota/limit is exceeded)"
          className="max-w-[10.5rem] rounded-md border border-line bg-panel px-2 py-1 text-xs text-muted focus:outline-none focus:ring-1 focus:ring-brand"
        >
          <option value="">{autoLabel}</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.configured || p.locked}>
              {p.locked ? `${p.name} (locked · top up)` : p.configured ? `${p.name}${p.isExternal ? ' (External)' : ''}` : `${p.name} (no key)`}
            </option>
          ))}
        </select>
        {provider && (
          customMode ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={model}
                disabled={disabled || selectedProviderLocked}
                onChange={(e) => onChange({ provider, model: e.target.value })}
                placeholder={selectedProvider?.defaultModel || 'model-id'}
                aria-label={modelLabel}
                className="w-44 rounded-md border border-line bg-panel px-2 py-1 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
              />
              <button
                type="button"
                onClick={() => setCustomMode(false)}
                className="rounded px-1.5 py-0.5 text-[11px] text-muted hover:text-ink"
              >
                List
              </button>
            </div>
          ) : (
            <select
              value={model}
              disabled={disabled || catalog.isLoading || selectedProviderLocked}
              onChange={(e) => handleModelChange(e.target.value)}
              aria-label={modelLabel}
              title="Working AI models for the selected provider"
              className="max-w-[14rem] rounded-md border border-line bg-panel px-2 py-1 text-xs text-muted focus:outline-none focus:ring-1 focus:ring-brand"
            >
              {selectedProviderLocked ? (
                <option value="">Locked · top up to use this provider</option>
              ) : modelOptions.length === 0 && selectedProvider?.configured ? (
                <option value="">No working models found</option>
              ) : (
                <option value="">
                  Default{selectedProvider?.defaultModel ? ` (${selectedProvider.defaultModel})` : ''}
                </option>
              )}
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {labelForModel(m)}
                </option>
              ))}
              <option value={CUSTOM_SENTINEL}>Custom model ID…</option>
            </select>
          )
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label={providerLabel} hint={providerHint}>
        <Select value={provider} onChange={(e) => handleProviderChange(e.target.value)} disabled={disabled || catalog.isLoading}>
          <option value="">{autoLabel}</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.configured || p.locked}>
              {p.locked ? `${p.name} (locked · top up)` : p.configured ? `${p.name}${p.isExternal ? ' (External)' : ''}` : `${p.name} (key not configured)`}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={modelLabel} hint={modelHint}>
        {!provider ? (
          <Select value="" disabled>
            <option value="">Follows active provider</option>
          </Select>
        ) : customMode ? (
          <div className="flex gap-2">
            <Input
              value={model}
              onChange={(e) => onChange({ provider, model: e.target.value })}
              disabled={disabled || selectedProviderLocked}
              placeholder={selectedProvider?.defaultModel || 'e.g. meta/llama-3.3-70b-instruct'}
            />
            <button
              type="button"
              onClick={() => setCustomMode(false)}
              className="shrink-0 rounded-lg border border-line px-2.5 text-xs text-muted hover:text-ink"
            >
              List
            </button>
          </div>
        ) : (
          <Select value={model} onChange={(e) => handleModelChange(e.target.value)} disabled={disabled || catalog.isLoading || selectedProviderLocked}>
            {selectedProviderLocked ? (
              <option value="">Locked · top up to use this provider</option>
            ) : modelOptions.length === 0 && selectedProvider?.configured ? (
              <option value="">No working models found (test in Settings → AI)</option>
            ) : (
              <option value="">
                Provider default{selectedProvider?.defaultModel ? ` (${selectedProvider.defaultModel})` : ''}
              </option>
            )}
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {labelForModel(m)}
              </option>
            ))}
            <option value={CUSTOM_SENTINEL}>Custom model ID…</option>
          </Select>
        )}
      </Field>
    </div>
  );
}
