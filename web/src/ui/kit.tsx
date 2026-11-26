import { forwardRef, useId, useState, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import clsx from 'clsx';
import { Check, Copy, Loader2 } from 'lucide-react';
import { useToast } from './toast';

/* ---------------------------------- buttons ---------------------------------- */
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'signal';
type Size = 'sm' | 'md';
interface BtnProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
}
const variants: Record<Variant, string> = {
  primary: 'bg-brand text-brand-ink hover:bg-brand-hover border-transparent',
  secondary: 'bg-panel text-text border-line2 hover:bg-panel2 hover:border-faint',
  ghost: 'bg-transparent text-muted border-transparent hover:bg-panel2 hover:text-text',
  danger: 'bg-danger text-white border-transparent hover:opacity-90',
  signal: 'bg-signal text-[#2b1c00] border-transparent hover:brightness-95',
};
export const Button = forwardRef<HTMLButtonElement, BtnProps>(function Button({ variant = 'secondary', size = 'md', loading, icon, children, className, disabled, type = 'button', ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={clsx(
        'btn-press inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border font-medium disabled:opacity-55',
        size === 'sm' ? 'h-8 px-2.5 text-[13px]' : 'min-h-[var(--ctl-h)] px-3.5 text-sm',
        variants[variant],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 size={15} className="animate-spin" /> : icon}
      {children}
    </button>
  );
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; size?: Size }>(function IconButton({ label, size = 'md', className, children, type = 'button', ...rest }, ref) {
  return (
    <button ref={ref} type={type} aria-label={label} title={label} className={clsx('btn-press inline-grid shrink-0 place-items-center rounded-md text-muted hover:bg-panel2 hover:text-text disabled:opacity-50', size === 'sm' ? 'size-7' : 'size-9', className)} {...rest}>
      {children}
    </button>
  );
});

/* ---------------------------------- fields ---------------------------------- */
export function Field({ label, hint, error, children, className, optional }: { label?: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string; optional?: boolean }) {
  return (
    <label className={clsx('block', className)}>
      {label && (
        <span className="mb-1 flex items-baseline justify-between gap-2 text-[13px] font-medium">
          <span>{label}</span>
          {optional && <span className="font-normal text-faint">Optional</span>}
        </span>
      )}
      {children}
      {error ? <span className="mt-1 block text-[13px] text-danger">{error}</span> : hint ? <span className="mt-1 block text-[13px] text-muted">{hint}</span> : null}
    </label>
  );
}
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={clsx('field-input', className)} {...rest} />;
});
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, rows = 4, ...rest }, ref) {
  return <textarea ref={ref} rows={rows} className={clsx('field-input resize-y py-2 leading-relaxed', className)} {...rest} />;
});
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, children, ...rest }, ref) {
  return (
    <select ref={ref} className={clsx('field-input appearance-none bg-no-repeat pr-8', className)} style={{ backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%238a949e' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`, backgroundPosition: 'right 0.65rem center' }} {...rest}>
      {children}
    </select>
  );
});

export function Switch({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={clsx('relative inline-flex h-[22px] w-[40px] shrink-0 items-center rounded-full border transition-colors disabled:opacity-50', checked ? 'border-transparent bg-brand' : 'border-line2 bg-panel2')}
    >
      <span className={clsx('inline-block size-4 rounded-full shadow transition-transform', checked ? 'translate-x-[20px] bg-brand-ink' : 'translate-x-[2px] bg-faint')} />
    </button>
  );
}

/** A switch with its words next to it, for settings that need a sentence of explanation. */
export function ToggleRow({ checked, onChange, title, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; title: string; hint?: ReactNode; disabled?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[14.5px] font-medium">{title}</p>
        {hint && <p className="mt-0.5 text-[13px] text-muted">{hint}</p>}
      </div>
      <Switch checked={checked} onChange={onChange} label={title} disabled={disabled} />
    </div>
  );
}

export function Check2({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <label htmlFor={id} className={clsx('flex cursor-pointer items-start gap-2.5 text-sm', disabled && 'opacity-60')}>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 accent-[var(--brand)]" />
      <span>{label}</span>
    </label>
  );
}

export function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode }[]; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-line2 bg-panel2 p-0.5">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)} className={clsx('rounded px-2.5 py-1 text-[13px] font-medium transition-colors', value === o.value ? 'bg-panel text-text shadow-sm' : 'text-muted hover:text-text')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ---------------------------------- display ---------------------------------- */
type Tone = 'neutral' | 'brand' | 'signal' | 'danger' | 'ok' | 'info';
const tones: Record<Tone, string> = {
  neutral: 'bg-panel2 text-muted border-line',
  brand: 'bg-brand-tint text-brand border-transparent',
  signal: 'bg-signal-tint text-signal-ink border-transparent',
  danger: 'bg-danger-tint text-danger border-transparent',
  ok: 'bg-ok-tint text-ok border-transparent',
  info: 'bg-info-tint text-info border-transparent',
};
export function Pill({ tone = 'neutral', children, className, dot, title, ...rest }: { tone?: Tone; children: ReactNode; className?: string; dot?: boolean; title?: string } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...rest} title={title} className={clsx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium', tones[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={clsx('animate-spin text-faint', className)} size={18} aria-label="Loading" />;
}
export const Skeleton = ({ className }: { className?: string }) => <div className={clsx('skeleton', className)} aria-hidden />;

/** What shows while a page's data is on its way: the shape of the page, shimmering, so nothing jumps when it arrives. A custom label shows a small spinner instead. */
export function Loading({ label, variant = 'list', inline }: { label?: string; variant?: 'list' | 'cards' | 'detail'; inline?: boolean }) {
  if (inline)
    return (
      <div className="space-y-2.5 py-2" role="status" aria-busy="true" aria-label="Loading">
        <Skeleton className="h-14" />
        <Skeleton className="h-14" />
        <Skeleton className="h-14 opacity-70" />
      </div>
    );
  if (label)
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted" role="status">
        <Spinner /> {label}
      </div>
    );
  return (
    <div className="mx-auto w-full max-w-[72rem] px-3 py-6 sm:px-6" role="status" aria-busy="true" aria-label="Loading">
      <div className="mb-7 space-y-2.5">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      {variant === 'cards' ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="space-y-3 rounded-[10px] border border-line bg-panel p-4">
              <div className="flex items-center gap-3">
                <Skeleton className="size-10 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              </div>
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          ))}
        </div>
      ) : variant === 'detail' ? (
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <Skeleton className="size-16 rounded-2xl" />
            <div className="flex-1 space-y-2.5">
              <Skeleton className="h-7 w-40" />
              <Skeleton className="h-4 w-64 max-w-full" />
            </div>
          </div>
          <Skeleton className="h-9 w-full max-w-md" />
          <Skeleton className="h-56" />
        </div>
      ) : (
        <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-3.5 px-4 py-4">
              <Skeleton className="size-10 shrink-0 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-3 w-2/3" />
              </div>
              <Skeleton className="hidden h-4 w-14 sm:block" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Empty({ icon, art, title, children, action }: { icon?: ReactNode; art?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-4 py-14 text-center">
      {art && <div className="mb-2">{art}</div>}
      {!art && icon && <div className="mb-3 grid size-11 place-items-center rounded-full bg-brand-tint text-brand">{icon}</div>}
      <h3 className="text-lg font-semibold">{title}</h3>
      {children && <p className="mt-1.5 text-sm text-muted">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const msg = error instanceof Error ? error.message : 'Something went wrong.';
  return (
    <div className="mx-auto max-w-md py-14 text-center">
      <h3 className="text-lg font-semibold">This did not load</h3>
      <p className="mt-1.5 text-sm text-muted">{msg}</p>
      {retry && (
        <Button className="mt-4" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Notice({ tone = 'info', title, children, action, className, ...rest }: { tone?: 'info' | 'signal' | 'danger' | 'ok'; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLDivElement>, 'title'>) {
  const bar = { info: 'bg-info', signal: 'bg-signal', danger: 'bg-danger', ok: 'bg-ok' }[tone];
  const bg = { info: 'bg-info-tint', signal: 'bg-signal-tint', danger: 'bg-danger-tint', ok: 'bg-ok-tint' }[tone];
  return (
    <div {...rest} className={clsx('relative flex flex-wrap items-center gap-x-4 gap-y-2 overflow-hidden rounded-lg py-2.5 pl-5 pr-3.5 text-sm', bg, className)} role={tone === 'danger' ? 'alert' : undefined}>
      <span className={clsx('absolute inset-y-0 left-0 w-1', bar)} />
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold">{title}</div>}
        {children && <div className={clsx(title && 'mt-0.5', 'text-[13.5px] opacity-90')}>{children}</div>}
      </div>
      {action}
    </div>
  );
}

/** A bordered surface. Not every block should be one; use sparingly. */
export function Panel({ children, className, pad = true }: { children: ReactNode; className?: string; pad?: boolean }) {
  return <section className={clsx('rounded-[10px] border border-line bg-panel', pad && 'p-4 sm:p-5', className)}>{children}</section>;
}

export function PageHeader({ title, subtitle, actions, back }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; back?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        {back}
        <h1 className="text-[1.75rem] font-semibold sm:text-[2rem]">{title}</h1>
        {subtitle && <p className="mt-1 max-w-[62ch] text-[15px] text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function SectionTitle({ children, count, actions }: { children: ReactNode; count?: number; actions?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        {children}
        {count !== undefined && <span className="rounded-full bg-line/70 px-2 py-0.5 text-xs font-medium text-muted">{count}</span>}
      </h2>
      {actions}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs, label }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: ReactNode; badge?: number }[]; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="-mb-px flex gap-1 overflow-x-auto border-b border-line">
      {tabs.map((t) => (
        <button
          key={t.value}
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={clsx('relative flex items-center gap-1.5 whitespace-nowrap px-3 py-2.5 text-sm font-medium transition-colors', value === t.value ? 'tab-on text-text after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-brand' : 'text-muted hover:text-text')}
        >
          {t.label}
          {!!t.badge && <span className="rounded-full bg-signal px-1.5 text-[11px] font-semibold text-[#2b1c00]">{t.badge}</span>}
        </button>
      ))}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy', size = 'sm' }: { text: string; label?: string; size?: Size }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  return (
    <Button
      size={size}
      variant="secondary"
      icon={done ? <Check size={14} /> : <Copy size={14} />}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast.show('Copy failed. Select the text and copy it manually.', 'error');
        }
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

export function Meter({ value, max, tone }: { value: number; max: number; tone?: 'brand' | 'signal' | 'danger' }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const t = tone ?? (pct >= 100 ? 'danger' : pct >= 80 ? 'signal' : 'brand');
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={clsx('h-full rounded-full', t === 'brand' ? 'bg-brand' : t === 'signal' ? 'bg-signal' : 'bg-danger')} style={{ width: `${pct}%` }} />
    </div>
  );
}

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="rounded border border-line2 bg-panel2 px-1.5 py-px font-sans text-[11px] text-muted">{children}</kbd>;

export function Json({ value, max = 4000 }: { value: unknown; max?: number }) {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text.length > max) text = text.slice(0, max) + '\n… (shortened)';
  return <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-panel2 p-2.5 text-xs leading-relaxed">{text}</pre>;
}

/** Standard page container. Full-bleed pages (Inbox, editor) skip it. */
export function Page({ children, className, narrow }: { children: ReactNode; className?: string; narrow?: boolean }) {
  return <div className={clsx('mx-auto w-full px-4 pb-24 pt-6 sm:px-8 sm:pt-8', narrow ? 'max-w-3xl' : 'max-w-[1160px]', className)}>{children}</div>;
}

export function Radio({ checked, onChange, title, hint, disabled }: { checked: boolean; onChange: () => void; title: ReactNode; hint?: ReactNode; disabled?: boolean }) {
  return (
    <label className={clsx('flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors', checked ? 'border-brand bg-brand-tint/40' : 'border-line hover:border-line2', disabled && 'cursor-not-allowed opacity-60')}>
      <input type="radio" checked={checked} onChange={onChange} disabled={disabled} className="mt-1 size-4 accent-[var(--brand)]" />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        {hint && <span className="mt-0.5 block text-[13px] text-muted">{hint}</span>}
      </span>
    </label>
  );
}
