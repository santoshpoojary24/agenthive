import { Link, useLocation } from 'react-router-dom';
import { Cookie, ShieldCheck } from 'lucide-react';
import { isGpcEnabled, useConsentState, useRecordConsent } from '../lib/consent';
import { errorText } from '../lib/api';
import { Button } from './kit';
import { useToast } from './toast';

const HIDDEN_PATHS = ['/cookies', '/consent', '/privacy', '/terms', '/book/', '/login', '/signup', '/forgot-password', '/welcome', '/invite', '/connect/'];

export function ConsentBanner() {
  const { pathname } = useLocation();
  const toast = useToast();
  const q = useConsentState();
  const save = useRecordConsent();
  const gpc = isGpcEnabled();

  if (HIDDEN_PATHS.some((p) => pathname.startsWith(p))) return null;
  if (q.isLoading || !q.data || !(q.data.needsCookieBanner ?? q.data.needsUpdate)) return null;

  const choose = async (action: 'accept_all' | 'reject_non_essential') => {
    try {
      await save.mutateAsync({ action, source: 'banner', language: 'en' });
      toast.show(action === 'accept_all' ? 'Preferences saved with timestamped consent receipt.' : 'Non-essential storage & tracking rejected. Essential security cookies remain active.');
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  return (
    <aside
      role="dialog"
      aria-label="Cookie and privacy consent notice"
      data-testid="consent-banner"
      className="fixed inset-x-3 bottom-3 z-[60] rounded-xl border border-line2 bg-panel p-3.5 shadow-lg sm:left-auto sm:right-4 sm:max-w-lg sm:p-4"
    >
      <div className="flex flex-col gap-3.5">
        <div className="space-y-1.5 text-sm">
          <div className="flex flex-wrap items-center gap-2 font-semibold text-ink">
            <ShieldCheck size={18} className="shrink-0 text-brand" aria-hidden />
            <span>Your Privacy &amp; Cookies Choices</span>
          </div>
          <p className="text-[13px] leading-relaxed text-muted">
            We use strictly necessary cookies for sign-in and CSRF security. Optional UI preference storage, service diagnostics, and email alerts remain off until you accept. No third-party ad pixels or data sales.{' '}
            {gpc && <span className="font-medium text-ink">Global Privacy Control (GPC) detected and honored. </span>}
            <Link to="/cookies" className="inline-flex items-center gap-1 font-medium text-brand hover:underline">
              <Cookie size={12} aria-hidden />
              Cookies &amp; Opt-Out
            </Link>
            {' · '}
            <Link to="/privacy" className="font-medium text-brand hover:underline">
              Privacy Policy
            </Link>
            {' · '}
            <Link to="/consent" className="font-medium text-brand hover:underline">
              Privacy Rights
            </Link>
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/cookies">
            <Button size="sm" variant="ghost">
              Manage preferences
            </Button>
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" loading={save.isPending} onClick={() => void choose('reject_non_essential')} data-testid="consent-reject">
              Reject non-essential
            </Button>
            <Button size="sm" variant="primary" loading={save.isPending} onClick={() => void choose('accept_all')} data-testid="consent-accept">
              Accept all
            </Button>
          </div>
        </div>
      </div>
    </aside>
  );
}
