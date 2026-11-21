import { useEffect, useMemo, useState } from 'react';
import { ExternalLink, Globe, RefreshCw } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { Button, CopyButton, Field, Input, Loading, Notice, Segmented, Tabs, Textarea, ToggleRow } from '../../ui/kit';
import { Modal, useConfirm } from '../../ui/overlay';

interface Share {
  configured: boolean;
  enabled: boolean;
  pageToken: string | null;
  feedKey: string | null;
  origins: string[];
  bookingEnabled: boolean;
}
interface Resp {
  share: Share;
  baseUrl: string;
}

function Code({ text, label }: { text: string; label: string }) {
  return (
    <div>
      <pre aria-label={label} className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-panel2 p-3 font-mono text-xs leading-relaxed">{text}</pre>
      <div className="mt-2">
        <CopyButton text={text} label="Copy code" />
      </div>
    </div>
  );
}

/** "Use on your website": the booking page link, the snippet to paste into a website, and the read-only feed of taken times. */
export function ShareDialog({ onClose }: { onClose: () => void }) {
  const { api, to } = useWs();
  const confirm = useConfirm();
  const q = useWQuery<Resp>('/booking-share');
  const [tab, setTab] = useState<'page' | 'embed' | 'feed' | 'safety'>('page');
  const [style, setStyle] = useState<'script' | 'iframe'>('script');
  const [origins, setOrigins] = useState('');
  const save = useAction((body: object) => api.put('/booking-share', body), { invalidate: ['/booking-share'], success: 'Saved.' });
  const rotate = useAction((which: 'page' | 'feed') => api.post('/booking-share/rotate', { which }), { invalidate: ['/booking-share'], success: 'Replaced. The old link no longer works.' });

  const share = q.data?.share;
  useEffect(() => setOrigins((share?.origins ?? []).join('\n')), [share?.origins.join('|')]);

  const base = q.data?.baseUrl ?? '';
  const pageUrl = share?.pageToken ? `${base}/book/${share.pageToken}` : '';
  const feedUrl = share?.feedKey ? `${base}/api/public/booking-feed/${share.feedKey}` : '';
  const snippets = useMemo(
    () => ({
      script: `<script src="${base}/embed.js" data-token="${share?.pageToken ?? ''}" async></script>`,
      iframe: `<iframe src="${pageUrl}?embed=1" title="Book an appointment" style="width:100%;max-width:560px;height:640px;border:0" loading="lazy"></iframe>`,
      feed: `fetch("${feedUrl}")\n  .then((r) => r.json())\n  .then((d) => {\n    // d.bookings = [{ service, start, end }, ...]  (times that are taken; never names)\n    console.log(d.bookings);\n  });`,
    }),
    [base, share?.pageToken, pageUrl, feedUrl],
  );

  return (
    <Modal open onClose={onClose} title="Use on your website" width="max-w-2xl" description="Let visitors on your own website see free times and book, without signing in to anything.">
      {q.isLoading || !share ? (
        <Loading />
      ) : !share.configured || !share.enabled ? (
        <div className="space-y-4">
          <p className="text-sm text-muted">
            Turning this on creates a booking page at a private link. Visitors pick a service and a free time and leave their name and a phone or email. You see each booking here and get a notification. Customer details are never shown on the page or in the feed.
          </p>
          {!share.bookingEnabled && (
            <Notice tone="signal" title="Booking itself is switched off">
              Turn it on in <a className="font-medium underline" href={to('settings/features#booking')}>Settings → Features → Booking</a> and set your opening hours first, or the page will say it is not available.
            </Notice>
          )}
          <Button variant="primary" icon={<Globe size={16} />} loading={save.isPending} onClick={() => save.mutate({ enabled: true })}>
            Turn on online booking
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {!share.bookingEnabled && (
            <Notice tone="signal" title="Booking itself is switched off">
              The page is closed to visitors until you turn booking back on in Settings → Features → Booking.
            </Notice>
          )}
          <Tabs<'page' | 'embed' | 'feed' | 'safety'>
            label="Website options"
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'page', label: 'Booking page' },
              { value: 'embed', label: 'Add to your website' },
              { value: 'feed', label: 'Taken times (data)' },
              { value: 'safety', label: 'Safety' },
            ]}
          />

          {tab === 'page' && (
            <div className="space-y-3">
              <p className="text-sm text-muted">Share this link anywhere: your Instagram bio, a WhatsApp message, a QR code, an email.</p>
              <div className="flex gap-2">
                <Input readOnly value={pageUrl} aria-label="Booking page link" onFocus={(e) => e.currentTarget.select()} />
                <CopyButton text={pageUrl} />
                <a href={pageUrl} target="_blank" rel="noreferrer">
                  <Button variant="secondary" icon={<ExternalLink size={14} />}>
                    Open
                  </Button>
                </a>
              </div>
            </div>
          )}

          {tab === 'embed' && (
            <div className="space-y-3">
              <p className="text-sm text-muted">Paste this where the booking form should appear on your website. It works on any site that lets you add HTML (WordPress, Wix, Webflow, Shopify, plain pages).</p>
              <Segmented<'script' | 'iframe'> label="Code style" value={style} onChange={setStyle} options={[{ value: 'script', label: 'One line (fits itself)' }, { value: 'iframe', label: 'Frame (fixed height)' }]} />
              <Code text={snippets[style]} label={`Embed code: ${style}`} />
              <p className="text-xs text-muted">
                {style === 'script' ? 'The one-line version makes the form exactly as tall as it needs to be.' : 'Use the frame version if your website does not allow scripts.'} To limit which websites may show your booking form, add them under Safety.
              </p>
            </div>
          )}

          {tab === 'feed' && (
            <div className="space-y-3">
              <p className="text-sm text-muted">
                A link that returns the appointments that are already taken for the next 60 days, as data your website can read, for example to grey out times on your own calendar. It contains times and services only: no names, phone numbers or emails.
              </p>
              <div className="flex gap-2">
                <Input readOnly value={feedUrl} aria-label="Data link" onFocus={(e) => e.currentTarget.select()} />
                <CopyButton text={feedUrl} />
              </div>
              <Code text={snippets.feed} label="Example code for the data link" />
              <p className="text-xs text-muted">Anyone who has this link can read those times, so only put it in places you control.</p>
            </div>
          )}

          {tab === 'safety' && (
            <div className="space-y-5">
              <Field label="Websites allowed to show the booking form" hint="One per line, like https://www.mysalon.com (or https://*.mysalon.com). Leave empty to let any website show it.">
                <Textarea rows={3} value={origins} onChange={(e) => setOrigins(e.target.value)} placeholder="https://www.example.com" />
              </Field>
              <Button variant="secondary" loading={save.isPending} onClick={() => save.mutate({ origins: origins.split('\n').map((x) => x.trim()).filter(Boolean) })}>
                Save websites
              </Button>
              <div className="space-y-2 border-t border-line pt-4">
                <p className="text-sm font-medium">If a link got somewhere it should not</p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" icon={<RefreshCw size={14} />} onClick={async () => (await confirm({ title: 'Replace the booking link?', body: 'The old link and any website using it stop working at once. You will need to paste the new code.', confirm: 'Replace link' })) && rotate.mutate('page')}>
                    Replace booking link
                  </Button>
                  <Button variant="secondary" icon={<RefreshCw size={14} />} onClick={async () => (await confirm({ title: 'Replace the data link?', body: 'Anything reading the old data link stops working at once.', confirm: 'Replace link' })) && rotate.mutate('feed')}>
                    Replace data link
                  </Button>
                </div>
              </div>
              <div className="border-t border-line pt-4">
                <ToggleRow checked={share.enabled} onChange={(v) => save.mutate({ enabled: v })} title="Online booking is on" hint="Turn this off to close the booking page and the data link right away. Your links are kept." />
              </div>
              <p className="text-xs text-muted">Built in: a hidden trap for bots, limits on how often one address can book, at most a few upcoming online appointments per phone or email, and a daily ceiling.</p>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
