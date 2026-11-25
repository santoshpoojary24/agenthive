import { Link, useLocation } from 'react-router-dom';
import { Cookie, ShieldCheck } from 'lucide-react';
import { useConsentState, useRecordConsent } from '../lib/consent';
import { errorText } from '../lib/api';
import { Button } from './kit';
import { useToast } from './toast';

const HIDDEN_PATHS = ['/cookies', '/consent', '/privacy', '/terms', '/book/', '/login', '/signup', '/welcome', '/invite', '/connect/'];

export function ConsentBanner() {
  const { pathname } = useLocation();
  const toast = useToast();
  const q = useConsentState();
  const save = useRecordConsent();

  if (HIDDEN_PATHS.some((p) => pathname.startsWith(p))) return null;
  if (q.isLoading || !q.data || !q.data.needsUpdate) return null;

  const choose = async (action: 'accept_all' | 'reject_non_essential') => {
    try {
      await save.mutateAsync({ action, source: 'banner', language: 'en' });
      toast.show(action === 'accept_all' ? 'Preferences saved with timestamped consent receipt.' : 'Non-essential cookies rejected. Essential security cookies remain active.');
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };

  return (
    <aside
      role="dialog"
      aria-label="Cookie and DPDP consent notice"
      className="fixed inset-x-3 bottom-3 z-50 rounded-xl border border-line2 bg-panel p-3.5 shadow-lg sm:left-auto sm:right-4 sm:max-w-md sm:p-4"
    >
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="space-y-1.5 text-sm">
          <div className="flex items-center gap-2 font-semibold text-ink">
            <ShieldCheck size={18} className="shrink-0 text-brand" aria-hidden />
            <span>Your Privacy & Cookies Notice (India DPDP Act, 2023)</span>
          </div>
          <p className="text-[13px] leading-relaxed text-muted">
            AgentHive uses strictly necessary cookies for sign-in and CSRF security, plus optional storage/processing for UI preferences, analytics, AI workflows, and alerts. Your choice is timestamped on our server and can be withdrawn at any time.{' '}
            <Link to="/cookies" className="inline-flex items-center gap-1 font-medium text-brand hover:underline">
              <Cookie size={12} aria-hidden />
              Cookies Policy
            </Link>
            {' · '}
            <Link to="/consent" className="font-medium text-brand hover:underline">
              DPDP Consent & Rights
            </Link>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 md:shrink-0">
          <Link to="/cookies">
            <Button size="sm" variant="ghost">
              Manage preferences
            </Button>
          </Link>
          <Button size="sm" variant="secondary" loading={save.isPending} onClick={() => void choose('reject_non_essential')}>
            Reject non-essential
          </Button>
          <Button size="sm" variant="primary" loading={save.isPending} onClick={() => void choose('accept_all')}>
            Accept all
          </Button>
        </div>
      </div>
    </aside>
  );
}
