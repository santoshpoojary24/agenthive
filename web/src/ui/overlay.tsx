import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { Button, IconButton } from './kit';

const FOCUSABLE = 'a[href],button:not([disabled]),textarea,input,select,[tabindex]:not([tabindex="-1"])';

function useDialogBehavior(open: boolean, onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const first = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab' && el) {
        const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!items.length) return;
        const a = items[0]!;
        const z = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === a) {
          e.preventDefault();
          z.focus();
        } else if (!e.shiftKey && document.activeElement === z) {
          e.preventDefault();
          a.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = overflow;
      prev?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

/** Closing plays a short exit animation first (skipped for people who prefer reduced motion), then tells the parent. */
function useGracefulClose(onClose: () => void) {
  const [closing, setClosing] = useState(false);
  const busy = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const close = useCallback(() => {
    if (busy.current) return;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return latest.current();
    busy.current = true;
    setClosing(true);
    timer.current = window.setTimeout(() => {
      busy.current = false;
      setClosing(false);
      latest.current();
    }, 140);
  }, []);
  return { closing, close };
}

/**
 * `locked` keeps the dialog open while something that must not be interrupted is happening (a payment, say):
 * Escape, the backdrop and the close button then do nothing at all, instead of playing the exit animation and snapping back.
 */
export function Modal({ open, onClose, title, children, footer, width = 'max-w-lg', description, locked = false }: { open: boolean; onClose: () => void; title: ReactNode; description?: ReactNode; children: ReactNode; footer?: ReactNode; width?: string; locked?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const { closing, close: graceful } = useGracefulClose(onClose);
  // The key handler is set up once when the dialog opens and keeps the function it was given, so it must read the
  // lock as it is now, not as it was then.
  const lockedNow = useRef(locked);
  lockedNow.current = locked;
  const close = () => {
    if (!lockedNow.current) graceful();
  };
  useDialogBehavior(open, close, ref);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center p-4">
      <div className={clsx('backdrop-in absolute inset-0 bg-[#0b0e12]/55', closing && 'is-closing')} onClick={close} aria-hidden />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className={clsx(closing && 'is-closing pointer-events-none', 'pop-in relative flex max-h-[calc(100dvh-2rem)] w-full flex-col rounded-xl border border-line bg-panel shadow-panel', width)}>
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-xl font-semibold">
              {title}
            </h2>
            {description && <p className="mt-1 text-sm text-muted">{description}</p>}
          </div>
          <IconButton label="Close" onClick={close} disabled={locked} className="-mr-2 -mt-1">
            <X size={18} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** A panel that slides in from the right: for details you open from a list. */
export function Sheet({ open, onClose, title, children, footer, width = 'max-w-xl' }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; width?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const { closing, close } = useGracefulClose(onClose);
  useDialogBehavior(open, close, ref);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className={clsx('backdrop-in absolute inset-0 bg-[#0b0e12]/45', closing && 'is-closing')} onClick={close} aria-hidden />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className={clsx(closing && 'is-closing pointer-events-none', 'sheet-in relative flex h-full w-full flex-col border-l border-line bg-panel shadow-panel', width)}>
        <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3.5">
          <h2 id={titleId} className="min-w-0 truncate text-lg font-semibold">
            {title}
          </h2>
          <IconButton label="Close" onClick={close} className="-mr-2">
            <X size={18} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/* ---------------------------------- menu ---------------------------------- */
export function Menu({ trigger, children, align = 'right', width = 'w-56' }: { trigger: (p: { open: boolean; toggle: () => void; props: Record<string, any> }) => ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; width?: string }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={wrap} className="relative">
      {trigger({ open, toggle: () => setOpen((o) => !o), props: { 'aria-haspopup': 'menu', 'aria-expanded': open } })}
      {open && (
        <div role="menu" className={clsx('pop-in absolute z-40 mt-1.5 rounded-lg border border-line bg-panel py-1 shadow-panel', width, align === 'right' ? 'right-0' : 'left-0')}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
export function MenuItem({ children, onClick, icon, danger, active, href }: { children: ReactNode; onClick?: () => void; icon?: ReactNode; danger?: boolean; active?: boolean; href?: string }) {
  const cls = clsx('flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-panel2', danger && 'text-danger', active && 'font-semibold');
  if (href)
    return (
      <a role="menuitem" href={href} className={cls}>
        {icon}
        {children}
      </a>
    );
  return (
    <button role="menuitem" type="button" onClick={onClick} className={cls}>
      {icon}
      {children}
    </button>
  );
}
export const MenuDivider = () => <div className="my-1 border-t border-line" role="separator" />;

/* -------------------------------- confirm -------------------------------- */
interface ConfirmOpts {
  title: string;
  body?: ReactNode;
  confirm: string;
  danger?: boolean;
}
const ConfirmCtx = createContext<((o: ConfirmOpts) => Promise<boolean>) | null>(null);
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const ask = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setState({ ...o, resolve })), []);
  const done = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  const value = useMemo(() => ask, [ask]);
  return (
    <ConfirmCtx.Provider value={value}>
      {children}
      <Modal
        open={!!state}
        onClose={() => done(false)}
        title={state?.title ?? ''}
        width="max-w-md"
        footer={
          <>
            <Button onClick={() => done(false)}>Cancel</Button>
            <Button variant={state?.danger ? 'danger' : 'primary'} onClick={() => done(true)} data-autofocus>
              {state?.confirm}
            </Button>
          </>
        }
      >
        <div className="text-sm text-muted">{state?.body}</div>
      </Modal>
    </ConfirmCtx.Provider>
  );
}
export const useConfirm = () => {
  const v = useContext(ConfirmCtx);
  if (!v) throw new Error('ConfirmProvider missing');
  return v;
};

/** Run a layout effect only in the browser. */
export const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
