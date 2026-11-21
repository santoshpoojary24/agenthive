import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink, Send, Smartphone } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { timeAgo } from '../../lib/format';
import { Button, Notice } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';
import { useToast } from '../../ui/toast';
import { Card } from './shared';

export interface PhoneAlertStatus {
  bots: { id: string; username: string }[];
  linksWork: boolean;
  link: { id: string; chatName: string | null; botUsername: string; linkedAt: string } | null;
}

/** Whether this person could get approval requests on their phone but has not set it up yet (the Approvals page offers it). */
export function usePhoneAlerts(enabled = true) {
  const { can } = useWs();
  return useWQuery<PhoneAlertStatus>('/phone-alerts', { enabled: enabled && can('member') });
}

/**
 * "Approve from your phone": link your own Telegram chat once, then every request that needs you arrives there with an
 * Approve / Reject link. The code that links the chat works once and only for ten minutes.
 */
export function PhoneAlertsCard() {
  const { api, to, can } = useWs();
  const toast = useToast();
  const confirm = useConfirm();
  const [code, setCode] = useState<{ deepLink: string; expiresAt: string; botUsername: string } | null>(null);
  const q = usePhoneAlerts();
  const status = q.data;
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#phone' && status) document.getElementById('phone')?.scrollIntoView({ block: 'start' });
  }, [hash, !!status]); // eslint-disable-line react-hooks/exhaustive-deps

  // While waiting for the person to press Start in Telegram, look again every couple of seconds.
  useEffect(() => {
    if (!code) return;
    if (status?.link) {
      setCode(null);
      toast.show('Phone linked.', 'ok');
      return;
    }
    const t = setInterval(() => void q.refetch(), 2000);
    const stop = setTimeout(() => setCode(null), Math.max(1000, Date.parse(code.expiresAt) - Date.now()));
    return () => {
      clearInterval(t);
      clearTimeout(stop);
    };
  }, [code, status?.link]); // eslint-disable-line react-hooks/exhaustive-deps

  const makeCode = useAction(() => api.post<{ deepLink: string; expiresAt: string; botUsername: string }>('/phone-alerts/code', {}), { onSuccess: (r) => setCode(r) });
  const test = useAction(() => api.post('/phone-alerts/test', {}), { success: 'Test sent. Look at your phone.' });
  const unlink = useAction(() => api.del('/phone-alerts'), { invalidate: ['/phone-alerts'], success: 'Phone unlinked. Old links no longer work.' });

  if (!can('member') || !status) return null;
  const noBot = status.bots.length === 0;

  return (
    <Card
      id="phone"
      title="Approve from your phone"
      hint="When your AI team needs your OK, the request is sent to your Telegram with an Approve and Reject link. One tap, no sign-in, and the link works once."
    >
      {status.link ? (
        <div className="space-y-3">
          <div className="flex items-start gap-3 rounded-lg border border-line bg-panel2 p-3.5">
            <Smartphone size={18} className="mt-0.5 shrink-0 text-ok" aria-hidden />
            <div className="min-w-0 text-[14.5px]">
              <div className="font-medium">Linked{status.link.chatName ? ` to ${status.link.chatName}` : ''}</div>
              <div className="text-[13px] text-muted">
                Through {status.link.botUsername ? `@${status.link.botUsername}` : 'your Telegram bot'} · {timeAgo(status.link.linkedAt)}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button icon={<Send size={14} />} loading={test.isPending} onClick={() => test.mutate()}>
              Send me a test
            </Button>
            <Button
              variant="danger"
              loading={unlink.isPending}
              onClick={async () => {
                if (await confirm({ title: 'Unlink your phone?', body: 'You will stop getting requests there, and any links already sent stop working. You can link again any time.', confirm: 'Unlink', danger: true })) unlink.mutate();
              }}
            >
              Unlink
            </Button>
          </div>
        </div>
      ) : noBot ? (
        <Notice tone="info" title="Connect Telegram first">
          Your alerts travel through your own Telegram bot.{' '}
          <Link className="underline" to={to('apps')}>
            Connect it in Apps
          </Link>
          , then come back here.
        </Notice>
      ) : code ? (
        <div className="space-y-3">
          <ol className="list-decimal space-y-1.5 pl-5 text-[14.5px]">
            <li>
              Open Telegram with this button{' '}
              <a href={code.deepLink} target="_blank" rel="noopener noreferrer" className="btn-press inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-brand-ink hover:bg-brand-hover">
                Open @{code.botUsername} <ExternalLink size={13} aria-hidden />
              </a>
            </li>
            <li>Press <b>Start</b> in the chat.</li>
          </ol>
          <p className="text-[13px] text-muted" aria-live="polite">
            Waiting for you to press Start… This link works once and stops working in 10 minutes. Using your computer? Copy it and open it on your phone:
          </p>
          <input readOnly value={code.deepLink} onFocus={(e) => e.currentTarget.select()} aria-label="Link to open on your phone" className="w-full rounded-md border border-line2 bg-panel px-3 py-2 text-[13px]" />
          <Button size="sm" onClick={() => setCode(null)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button variant="primary" icon={<Smartphone size={16} />} loading={makeCode.isPending} onClick={() => makeCode.mutate()}>
          Link my phone
        </Button>
      )}
      {!status.linksWork && (
        <Notice tone="signal" title="Approve links will not open on a phone yet">
          AgentHive does not have a public https address (APP_URL), so a phone cannot reach it. You will still get an alert, telling you to open AgentHive.
        </Notice>
      )}
    </Card>
  );
}
