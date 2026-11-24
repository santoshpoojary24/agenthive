import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import clsx from 'clsx';
import { ArrowLeft, Cookie, FileText, Lock, ShieldCheck } from 'lucide-react';
import { useSession } from '../../lib/session';

const NAV = [
  { to: '/cookies', label: 'Cookies Policy', icon: Cookie },
  { to: '/consent', label: 'Consent & DPDP Rights', icon: ShieldCheck },
  { to: '/privacy', label: 'Privacy Notice', icon: Lock },
  { to: '/terms', label: 'Terms of Service', icon: FileText },
];

export function LegalFrame({ title, subtitle, badge, children }: { title: string; subtitle: string; badge?: string; children: ReactNode }) {
  const { pathname } = useLocation();
  const { user, workspaces } = useSession();
  const backTo = user ? (workspaces[0] ? `/w/${workspaces[0].id}` : '/welcome') : '/login';

  return (
    <div className="min-h-dvh bg-bg text-ink">
      <header className="sticky top-0 z-20 border-b border-line bg-bg/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link to={backTo} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs font-medium text-muted transition-colors hover:border-line2 hover:text-ink">
              <ArrowLeft size={14} aria-hidden />
              {user ? 'Back to workspace' : 'Back to sign in'}
            </Link>
            <span className="font-display text-base font-semibold">AgentHive Legal & Compliance</span>
          </div>
          <nav className="flex flex-wrap gap-1" aria-label="Legal sections">
            {NAV.map((item) => {
              const Icon = item.icon;
              const active = pathname === item.to;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
                    active ? 'bg-brand text-white' : 'text-muted hover:bg-panel2 hover:text-ink',
                  )}
                >
                  <Icon size={13} aria-hidden />
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <div className="mb-7 space-y-2 border-b border-line pb-5">
          {badge && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-tint px-3 py-0.5 text-xs font-medium text-brand">
              {badge}
            </span>
          )}
          <h1 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
          <p className="max-w-3xl text-sm text-muted">{subtitle}</p>
        </div>
        <div className="space-y-6">{children}</div>
        <footer className="mt-12 border-t border-line pt-6 text-xs text-muted">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Governed by the Laws of India (DPDP Act, 2023 & Information Technology Act, 2000).</span>
            <div className="flex flex-wrap gap-4">
              {NAV.map((item) => (
                <Link key={item.to} to={item.to} className="hover:text-ink hover:underline">
                  {item.label}
                </Link>
              ))}
            </div>
          </div>
        </footer>
      </main>
    </div>
  );
}
