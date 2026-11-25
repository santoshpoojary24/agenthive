import { useCallback, useEffect, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { store } from '../lib/storage';
import { Button } from './kit';
import { Modal } from './overlay';

export interface GuidedTourStep {
  title: string;
  description: string;
  details: string[];
  icon: LucideIcon;
}

export function useGuidedTour(storageKey: string, enabled = true) {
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

export function GuidedTour({
  open,
  onClose,
  title,
  description,
  steps,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  steps: GuidedTourStep[];
}) {
  const [index, setIndex] = useState(0);
  const step = steps[index];
  const StepIcon = step.icon;

  useEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  if (!step) return null;

  return (
    <Modal open={open} onClose={onClose} title={title} description={description} width="max-w-xl">
      <div className="space-y-5">
        <div className="flex items-center justify-between gap-3">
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
              <span
                key={item.title}
                className={`h-1.5 w-7 rounded-full transition-colors ${stepIndex === index ? 'bg-brand' : 'bg-line2'}`}
                aria-hidden="true"
              />
            ))}
          </div>
        </div>

        <section key={step.title} className="guided-step-enter rounded-xl border border-line bg-panel2/60 p-5" aria-live="polite">
          <div className="mb-4 grid size-12 place-items-center rounded-xl bg-brand-tint text-brand">
            <StepIcon size={24} aria-hidden="true" />
          </div>
          <h3 className="text-lg font-semibold">{step.title}</h3>
          <p className="mt-1 text-sm leading-relaxed text-muted">{step.description}</p>
          <ul className="mt-4 space-y-2">
            {step.details.map((detail) => (
              <li key={detail} className="flex items-start gap-2 text-sm leading-relaxed">
                <span className="mt-[0.55rem] size-1.5 shrink-0 rounded-full bg-brand" aria-hidden="true" />
                <span>{detail}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" onClick={onClose}>
          Skip tour
        </Button>
        <div className="ml-auto flex gap-2">
          {index > 0 && (
            <Button variant="secondary" icon={<ArrowLeft size={15} />} onClick={() => setIndex((current) => current - 1)}>
              Back
            </Button>
          )}
          {index < steps.length - 1 ? (
            <Button variant="primary" icon={<ArrowRight size={15} />} onClick={() => setIndex((current) => current + 1)}>
              Next
            </Button>
          ) : (
            <Button variant="primary" onClick={onClose}>
              Get started
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
