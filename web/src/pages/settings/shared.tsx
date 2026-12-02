import type { ReactNode } from 'react';
import { Notice } from '../../ui/kit';
import { useWs } from '../../lib/session';

/**
 * One settings card: a title, a line of explanation, the controls, and a footer for the save button.
 * `id` is the address of the card (a link or the Settings search can scroll to it). The card is deliberately not a named
 * region: ten of those on one page are noise for a screen reader, and a region named after the card would also match
 * every field label that contains the card's title.
 */
export function Card({ title, hint, children, footer, danger, id }: { title: ReactNode; hint?: ReactNode; children: ReactNode; footer?: ReactNode; danger?: boolean; id?: string }) {
  return (
    <section id={id} className={`scroll-mt-6 rounded-[10px] border bg-panel ${danger ? 'border-danger/40' : 'border-line'}`}>
      <div className="p-4 sm:p-5">
        <h2 id={id ? `${id}-t` : undefined} className={`text-lg font-semibold ${danger ? 'text-danger' : ''}`}>
          {title}
        </h2>
        {hint && <p className="mt-0.5 max-w-[62ch] text-sm text-muted">{hint}</p>}
        <div className="mt-4 space-y-4">{children}</div>
      </div>
      {footer && <div className="flex flex-wrap items-center justify-end gap-2 rounded-b-[10px] border-t border-line bg-panel2 px-4 py-3 sm:px-5">{footer}</div>}
    </section>
  );
}

/** Shown on tabs a person can read but not change. */
export function ReadOnlyNotice() {
  const { role } = useWs();
  return (
    <Notice tone="info" title="You can look, but not change">
      You are a {role} in this workspace. Ask an admin if something here needs to change.
    </Notice>
  );
}
