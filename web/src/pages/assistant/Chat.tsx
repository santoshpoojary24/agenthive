import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowUp, Sparkles } from 'lucide-react';
import type { AssistantConversationSummary, AssistantMessage, AssistantSuggestion } from '../../lib/types';
import { Kbd, Notice } from '../../ui/kit';
import { Markdown } from './Markdown';
import { ArtifactCard, Progress } from './Cards';

export interface ConversationData {
  conversation: AssistantConversationSummary;
  messages: AssistantMessage[];
}
export interface Status {
  aiConfigured: boolean;
  suggestions: AssistantSuggestion[];
}

export const isWorking = (d?: ConversationData) => d?.messages.at(-1)?.status === 'working';

/* ------------------------------------------------------------- composer */
export function Composer({ onSend, disabled, busy, placeholder, big, autoFocus, label = 'Tell the Assistant what to build or ask a question', minLength = 1, maxLength = 4000 }: { onSend: (text: string) => void; disabled?: boolean; busy?: boolean; placeholder: string; big?: boolean; autoFocus?: boolean; label?: string; minLength?: number; maxLength?: number }) {
  const inputId = useId();
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, []);
  useLayoutEffect(() => {
    fit();
  }, [text, fit]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  const submit = () => {
    const t = text.trim();
    if (t.length < minLength || disabled || busy) return;
    onSend(t);
    setText('');
  };
  return (
    <div className={clsx('rounded-2xl border bg-panel shadow-sm transition-shadow focus-within:border-brand focus-within:shadow-md', disabled ? 'border-line opacity-70' : 'border-line2')}>
      <label htmlFor={inputId} className="sr-only">
        {label}
      </label>
      <textarea
        id={inputId}
        ref={ref}
        value={text}
        rows={big ? 3 : 1}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        className={clsx('block w-full resize-none rounded-2xl bg-transparent px-4 pt-3.5 text-[15px] outline-none placeholder:text-faint', big ? 'min-h-[84px]' : 'min-h-[48px]')}
      />
      <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
        <span className="hidden text-xs text-faint sm:inline">
          <Kbd>Enter</Kbd> to send · <Kbd>Shift</Kbd> + <Kbd>Enter</Kbd> for a new line
        </span>
        <button type="button" aria-label="Send" onClick={submit} disabled={disabled || busy || text.trim().length < minLength} className="ml-auto grid size-9 place-items-center rounded-full bg-brand text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35">
          <ArrowUp size={18} />
        </button>
      </div>
    </div>
  );
}

export function AssistantBubble({ m }: { m: AssistantMessage }) {
  const working = m.status === 'working';
  return (
    <div className="flex gap-3" data-testid="assistant-message" data-status={m.status}>
      <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-brand text-white">
        <Sparkles size={16} />
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <Progress steps={m.steps} working={working} />
        {m.status === 'error' ? (
          <Notice tone="danger" title="I could not finish that">
            {m.text}
          </Notice>
        ) : m.text ? (
          <Markdown text={m.text} />
        ) : null}
        {m.artifacts.length > 0 && (
          <div className="space-y-2.5">
            {m.artifacts.map((a) => (
              <ArtifactCard key={a.type === 'workflow' ? a.automationId : a.agentId} a={a} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

