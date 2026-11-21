import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, CircleAlert, Info, X } from 'lucide-react';

type Kind = 'ok' | 'error' | 'info';
interface T {
  id: number;
  text: string;
  kind: Kind;
  closing?: boolean;
}
const Ctx = createContext<{ show: (text: string, kind?: Kind) => void } | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<T[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => {
    setItems((l) => l.map((x) => (x.id === id ? { ...x, closing: true } : x)));
    setTimeout(() => setItems((l) => l.filter((x) => x.id !== id)), 160);
  }, []);
  const show = useCallback(
    (text: string, kind: Kind = 'info') => {
      const id = ++seq.current;
      setItems((l) => [...l.slice(-3), { id, text, kind }]);
      setTimeout(() => dismiss(id), kind === 'error' ? 7000 : 3800);
    },
    [dismiss],
  );
  const value = useMemo(() => ({ show }), [show]);
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] flex flex-col items-center gap-2 px-4" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`pop-in pointer-events-auto${t.closing ? ' is-closing' : ''} flex max-w-[34rem] items-start gap-2.5 rounded-lg border border-line2 bg-panel px-3.5 py-2.5 text-sm shadow-panel`}>
            {t.kind === 'ok' ? <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-ok" /> : t.kind === 'error' ? <CircleAlert size={18} className="mt-0.5 shrink-0 text-danger" /> : <Info size={18} className="mt-0.5 shrink-0 text-info" />}
            <span className="min-w-0 break-words">{t.text}</span>
            <button className="-mr-1 ml-1 rounded p-0.5 text-faint hover:text-text" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
export const useToast = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error('ToastProvider missing');
  return v;
};
