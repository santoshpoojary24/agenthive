import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Eye, EyeOff, ExternalLink, LifeBuoy } from 'lucide-react';
import { api as rootApi, errorText } from '../../lib/api';
import { useSession, useWs } from '../../lib/session';
import { useInvalidate } from '../../lib/query';
import type { AppDef, Connection } from '../../lib/types';
import { Button, Field, Input, Notice } from '../../ui/kit';
import { Modal } from '../../ui/overlay';
import { useToast } from '../../ui/toast';
import { AppIcon } from '../../ui/badge';

void rootApi;

/** Renders **bold** and *italic* inside a plain string, so guides can emphasise the exact button to press. */
export function Rich({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).filter(Boolean);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('**') ? (
          <strong key={i} className="font-semibold text-text">{p.slice(2, -2)}</strong>
        ) : p.startsWith('*') ? (
          <em key={i}>{p.slice(1, -1)}</em>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/** The paste-a-token path. Used when one-click sign-in is not available (or the person prefers a token). */
export function ConnectModal({ def, onClose, onConnected }: { def: AppDef; onClose: () => void; onConnected: (c: Connection) => void }) {
  const { api, to } = useWs();
  const { user } = useSession();
  const toast = useToast();
  const invalidate = useInvalidate();
  const token = def.connect.token;
  const oauthMissing = def.connect.oauth && !def.connect.oauth.ready;
  const [values, setValues] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { main, required, optional } = useMemo(() => {
    const f = token?.fields ?? [];
    return {
      main: f.filter((x) => !x.optional || x.prominent),
      required: f.filter((x) => !x.optional),
      optional: f.filter((x) => x.optional && !x.prominent),
    };
  }, [token]);
  const ready = required.every((f) => (values[f.key] ?? '').trim());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      const fields: Record<string, string> = {};
      for (const f of token.fields) {
        const v = (values[f.key] ?? '').trim();
        if (v) fields[f.key] = v;
      }
      const out = await api.post<{ connection: Connection }>(`/apps/${def.key}/token`, { fields });
      await invalidate('/apps', '');
      toast.show(`Connected as ${out.connection.accountName || out.connection.label}.`, 'ok');
      onConnected(out.connection);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const renderField = (f: NonNullable<typeof token>['fields'][number]) => {
    const isShown = !!shown[f.key];
    return (
      <Field key={f.key} label={f.label} hint={f.help} optional={f.optional}>
        <div className="relative">
          <Input
            type={f.secret && !isShown ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            value={values[f.key] ?? ''}
            placeholder={f.placeholder}
            onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
            className={f.secret ? 'pr-10' : undefined}
            data-autofocus={f === main[0] ? '' : undefined}
          />
          {f.secret && (
            <button type="button" onClick={() => setShown((s) => ({ ...s, [f.key]: !isShown }))} className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded text-faint hover:text-text" aria-label={isShown ? `Hide ${f.label}` : `Show ${f.label}`}>
              {isShown ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          )}
        </div>
      </Field>
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-xl"
      title={
        <span className="flex items-center gap-3">
          <AppIcon provider={def.key} color={def.color} size={34} />
          Connect {def.name}
        </span>
      }
      footer={
        token ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" form="connect-form" variant="primary" loading={busy} disabled={!ready}>
              Connect {def.name}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>Close</Button>
        )
      }
    >
      <div className="space-y-5">
        {oauthMissing && (
          <Notice tone="signal" title="One-click sign-in is not set up on this server yet">
            {user?.isPlatformAdmin ? (
              <>
                You can set it up once for everyone in <Link className="font-medium underline" to={to('settings/platform')} onClick={onClose}>Settings, Platform</Link>.{token ? ' Until then, paste a token below.' : ''}
              </>
            ) : (
              <>Ask the person who runs this installation to set it up.{token ? ' Meanwhile you can paste a token below.' : ''}</>
            )}
          </Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        {!token ? (
          <p className="text-sm text-muted">{def.name} can only be connected with one-click sign-in, which is not available yet.</p>
        ) : (
          <>
            {(token.notes ?? []).map((n, i) => (
              <Notice key={i} tone={n.tone} title={n.title}>
                <Rich text={n.body} />
              </Notice>
            ))}
            {token.instructions.length > 0 && (
              <div>
                <h3 className="mb-2 text-sm font-semibold">How to get it</h3>
                <ol className="list-decimal space-y-2 pl-5 text-sm text-muted marker:font-medium marker:text-faint">
                  {token.instructions.map((s, i) => (
                    <li key={i} className="pl-1">
                      <Rich text={s} />
                    </li>
                  ))}
                </ol>
                {token.helpUrl && (
                  <a href={token.helpUrl} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
                    Open the official guide <ExternalLink size={13} />
                  </a>
                )}
              </div>
            )}
            <form id="connect-form" onSubmit={submit} className="space-y-4">
              {main.map(renderField)}
              {optional.length > 0 && (
                <details className="group rounded-lg border border-line px-3 py-2">
                  <summary className="cursor-pointer select-none text-sm font-medium text-muted group-open:mb-3 hover:text-text">More options</summary>
                  <div className="space-y-4 pb-1">{optional.map(renderField)}</div>
                </details>
              )}
            </form>
            {(token.troubleshooting ?? []).length > 0 && (
              <details className="group rounded-lg border border-line px-3 py-2">
                <summary className="flex cursor-pointer select-none items-center gap-2 text-sm font-medium text-muted group-open:mb-3 hover:text-text">
                  <LifeBuoy size={15} /> If something goes wrong
                </summary>
                <dl className="space-y-3 pb-1 text-sm">
                  {(token.troubleshooting ?? []).map((t, i) => (
                    <div key={i}>
                      <dt className="font-medium">{t.problem}</dt>
                      <dd className="mt-0.5 text-muted">
                        <Rich text={t.fix} />
                      </dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
