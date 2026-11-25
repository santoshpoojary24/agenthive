import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { store } from '../lib/storage';
import { useWs } from '../lib/session';
import { Button } from './kit';

const FOCUSABLE = 'button:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';
const GUTTER = 12;

export interface SpotlightTourStep {
  path: string;
  target: string;
  title: string;
  description: string;
}

interface SpotlightTourProps {
  open: boolean;
  steps: SpotlightTourStep[];
  onClose: () => void;
  initialIndex?: number;
  onProgress?: (index: number) => void;
}

interface TargetRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

export function useSpotlightTour(storageKey: string, enabled = true) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(enabled && store.get(storageKey) !== 'done');
  }, [enabled, storageKey]);

  const dismiss = useCallback(() => {
    store.set(storageKey, 'done');
    setOpen(false);
  }, [storageKey]);

  const replay = useCallback(() => setOpen(true), []);

  return { open, dismiss, replay };
}

export function SpotlightTour({ open, steps, onClose, initialIndex = 0, onProgress }: SpotlightTourProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { to } = useWs();
  const titleId = useId();
  const descriptionId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [index, setIndex] = useState(initialIndex);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [rect, setRect] = useState<TargetRect | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const step = steps[index];
  const stepPath = step ? to(step.path) : '';
  const routeReady = !!step && location.pathname === stepPath;

  useEffect(() => {
    if (open) setIndex(Math.min(Math.max(initialIndex, 0), Math.max(steps.length - 1, 0)));
  }, [open, initialIndex, steps.length]);

  useEffect(() => {
    if (!open || !step) return;
    if (location.pathname !== stepPath) {
      setTarget(null);
      setRect(null);
      setPosition(null);
      navigate(stepPath, { replace: true });
      return;
    }

    setTarget(null);
    setRect(null);
    setPosition(null);
    const selector = `[data-tour="${step.target}"]`;
    const findTarget = () => {
      const next = document.querySelector<HTMLElement>(selector);
      setTarget((current) => (current === next ? current : next));
    };
    findTarget();
    const observer = new MutationObserver(findTarget);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    return () => observer.disconnect();
  }, [index, location.pathname, navigate, open, step, stepPath]);

  useLayoutEffect(() => {
    if (!open || !routeReady || !target) return;
    target.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });

    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = target.getBoundingClientRect();
        const nextRect = {
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
          left: bounds.left,
          width: bounds.width,
          height: bounds.height,
        };
        setRect((current) => {
          if (
            current &&
            Math.abs(current.top - nextRect.top) < 0.5 &&
            Math.abs(current.right - nextRect.right) < 0.5 &&
            Math.abs(current.bottom - nextRect.bottom) < 0.5 &&
            Math.abs(current.left - nextRect.left) < 0.5 &&
            Math.abs(current.width - nextRect.width) < 0.5 &&
            Math.abs(current.height - nextRect.height) < 0.5
          ) return current;
          return nextRect;
        });

        const cardHeight = cardRef.current?.getBoundingClientRect().height ?? 300;
        const cardWidth = Math.min(360, window.innerWidth - 32);
        const below = bounds.bottom + GUTTER + cardHeight <= window.innerHeight - 16;
        let top = below ? bounds.bottom + GUTTER : bounds.top - cardHeight - GUTTER;
        if (top < 16 || top + cardHeight > window.innerHeight - 16) {
          top = Math.max(16, (window.innerHeight - cardHeight) / 2);
        }
        const left = Math.max(16, Math.min(bounds.left + bounds.width / 2 - cardWidth / 2, window.innerWidth - cardWidth - 16));
        setPosition((current) => (current && Math.abs(current.left - left) < 0.5 && Math.abs(current.top - top) < 0.5 ? current : { left, top }));
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [index, open, routeReady, target]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
      } else if (event.key === 'Tab') {
        const items = [...(cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
        if (!items.length) return;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (open && routeReady) nextRef.current?.focus({ preventScroll: true });
  }, [index, open, routeReady]);

  const changeStep = useCallback(
    (next: number) => {
      setIndex(next);
      onProgress?.(next);
    },
    [onProgress],
  );

  if (!open || !step || !routeReady) return null;

  const dimColor = 'rgba(7, 11, 19, 0.72)';
  const top = rect ? Math.max(0, rect.top - GUTTER) : 0;
  const left = rect ? Math.max(0, rect.left - GUTTER) : 0;
  const right = rect ? Math.min(window.innerWidth, rect.right + GUTTER) : window.innerWidth;
  const bottom = rect ? Math.min(window.innerHeight, rect.bottom + GUTTER) : window.innerHeight;
  const dimmer = { position: 'fixed' as const, background: dimColor, zIndex: 80 };
  const blockers = rect
    ? [
        { ...dimmer, inset: `0 0 ${window.innerHeight - top}px 0` },
        { ...dimmer, inset: `${bottom}px 0 0 0` },
        { ...dimmer, inset: `${top}px ${window.innerWidth - left}px ${window.innerHeight - bottom}px 0` },
        { ...dimmer, inset: `${top}px 0 ${window.innerHeight - bottom}px ${window.innerWidth - right}px` },
        { position: 'fixed' as const, top, left, width: right - left, height: bottom - top, zIndex: 81, background: 'transparent' },
      ]
    : [{ ...dimmer, inset: 0 }];
  const cardWidth = Math.min(360, window.innerWidth - 32);
  const cardPosition = position ?? { left: Math.max(16, (window.innerWidth - cardWidth) / 2), top: Math.max(16, (window.innerHeight - 320) / 2) };
  const finish = index === steps.length - 1;

  return createPortal(
    <>
      {blockers.map((style, blockerIndex) => (
        <div key={blockerIndex} aria-hidden="true" className="spotlight-dim" style={style} />
      ))}
      {rect && (
        <div
          aria-hidden="true"
          className="spotlight-outline"
          style={{
            position: 'fixed',
            top: rect.top - GUTTER,
            left: rect.left - GUTTER,
            width: rect.width + GUTTER * 2,
            height: rect.height + GUTTER * 2,
            zIndex: 82,
            pointerEvents: 'none',
          }}
        />
      )}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="spotlight-card"
        style={{ position: 'fixed', left: cardPosition.left, top: cardPosition.top, width: cardWidth, zIndex: 83 }}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <span className="text-xs font-semibold uppercase tracking-wide text-muted">
            Step {index + 1} of {steps.length}
          </span>
          <div
            className="flex gap-1.5"
            role="progressbar"
            aria-label="Tour progress"
            aria-valuemin={1}
            aria-valuemax={steps.length}
            aria-valuenow={index + 1}
            aria-valuetext={`Step ${index + 1} of ${steps.length}`}
          >
            {steps.map((item, stepIndex) => (
              <span key={item.title} className={`h-1.5 w-6 rounded-full ${stepIndex === index ? 'bg-brand' : 'bg-line2'}`} aria-hidden="true" />
            ))}
          </div>
        </div>
        <div key={step.title} className="spotlight-step-enter" aria-live="polite">
          <h2 id={titleId} className="text-lg font-semibold">{step.title}</h2>
          <p id={descriptionId} className="mt-1 text-sm leading-relaxed text-muted">{step.description}</p>
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>Skip tour</Button>
          <div className="ml-auto flex gap-2">
            {index > 0 && (
              <Button variant="secondary" size="sm" icon={<ArrowLeft size={14} />} onClick={() => changeStep(index - 1)}>
                Back
              </Button>
            )}
            <Button
              ref={nextRef}
              variant="primary"
              size="sm"
              icon={finish ? undefined : <ArrowRight size={14} />}
              onClick={() => (finish ? onClose() : changeStep(index + 1))}
            >
              {finish ? 'Finish' : 'Next'}
            </Button>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
