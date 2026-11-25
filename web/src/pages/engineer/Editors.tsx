import { Code2, Laptop, Trash2 } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { timeAgo } from '../../lib/format';
import { Button, CopyButton, ErrorState, Loading, Notice, Pill } from '../../ui/kit';
import { useConfirm } from '../../ui/overlay';

interface Token {
  id: string;
  name: string;
  client: string;
  prefix: string;
  person: string;
  mine: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

const Step = ({ n, title, children }: { n: number; title: string; children?: React.ReactNode }) => (
  <li className="flex gap-3">
    <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-brand text-xs font-semibold text-brand-ink">{n}</span>
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="mt-1 text-[13.5px] text-muted">{children}</div>}
    </div>
  </li>
);

/** Connecting VS Code (how, in three steps) and the list of editors that are connected right now. */
export function EditorsPanel() {
  const { wid, api } = useWs();
  const q = useWQuery<{ tokens: Token[] }>('/dev-tokens');
  const confirm = useConfirm();
  const address = typeof window !== 'undefined' ? window.location.origin : '';
  const remove = useAction((t: Token) => api.del(`/dev-tokens/${t.id}`), { invalidate: ['/dev-tokens'], success: 'Disconnected. That editor can no longer use AgentHive.' });
  const ask = async (t: Token) => {
    if (await confirm({ title: `Disconnect “${t.name}”?`, body: 'It stops working at once. You can connect it again whenever you like.', confirm: 'Disconnect', danger: true })) remove.mutate(t);
  };
  return (
    <div className="space-y-6" data-workspace={wid}>
      <section>
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Code2 size={16} className="text-brand" aria-hidden /> Use the AI Engineer inside VS Code
        </h3>
        <ol className="mt-3 space-y-3.5">
          <Step n={1} title="Get the extension">
            <div className="space-y-2">
              <div>
                <a
                  href="/downloads/agenthive-vscode.vsix"
                  download="agenthive-vscode.vsix"
                  className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-hover"
                >
                  Download agenthive-vscode.vsix
                </a>
              </div>
              <p className="text-xs text-muted">
                Install directly from your website (no Downloads folder needed):
              </p>
              <div className="space-y-1.5">
                <span className="flex items-center gap-2 rounded-lg bg-panel2 px-3 py-2 font-mono text-[12px] text-ink">
                  <span className="shrink-0 text-[10px] uppercase text-faint">Win</span>
                  <span className="min-w-0 flex-1 truncate">{`Invoke-WebRequest "${address}/downloads/agenthive-vscode.vsix" -OutFile "$env:TEMP\\agenthive-vscode.vsix"; code --install-extension "$env:TEMP\\agenthive-vscode.vsix"`}</span>
                  <CopyButton
                    text={`Invoke-WebRequest "${address}/downloads/agenthive-vscode.vsix" -OutFile "$env:TEMP\\agenthive-vscode.vsix"; code --install-extension "$env:TEMP\\agenthive-vscode.vsix"`}
                    label="Copy"
                  />
                </span>
                <span className="flex items-center gap-2 rounded-lg bg-panel2 px-3 py-2 font-mono text-[12px] text-ink">
                  <span className="shrink-0 text-[10px] uppercase text-faint">Mac/Linux</span>
                  <span className="min-w-0 flex-1 truncate">{`curl -fsSL "${address}/downloads/agenthive-vscode.vsix" -o /tmp/agenthive-vscode.vsix && code --install-extension /tmp/agenthive-vscode.vsix`}</span>
                  <CopyButton
                    text={`curl -fsSL "${address}/downloads/agenthive-vscode.vsix" -o /tmp/agenthive-vscode.vsix && code --install-extension /tmp/agenthive-vscode.vsix`}
                    label="Copy"
                  />
                </span>
              </div>
              <p className="text-xs text-muted">
                Or after downloading manually into your Downloads folder:
              </p>
              <span className="flex items-center gap-2 rounded-lg bg-panel2 px-3 py-2 font-mono text-[12px] text-ink">
                <span className="min-w-0 flex-1 truncate">code --install-extension &quot;$HOME/Downloads/agenthive-vscode.vsix&quot;</span>
                <CopyButton text='code --install-extension "$HOME/Downloads/agenthive-vscode.vsix"' label="Copy" />
              </span>
              <p className="text-xs text-muted">
                Or in VS Code GUI (recommended if <code className="font-mono">code</code> command is not in PATH): Extensions (Ctrl+Shift+X) → “…” menu → <strong>Install from VSIX…</strong> and pick the downloaded <code className="font-mono">agenthive-vscode.vsix</code> file.
              </p>
            </div>
          </Step>
          <Step n={2} title="Sign in from VS Code">
            Run “AgentHive: Sign In” (Ctrl or Cmd + Shift + P). When it asks for the server address, give it this one:
            <span className="mt-1.5 flex items-center gap-2 rounded-lg bg-panel2 px-3 py-2 font-mono text-[12.5px] text-ink">
              <span className="min-w-0 flex-1 truncate">{address}</span>
              <CopyButton text={address} label="Copy" />
            </span>
          </Step>
          <Step n={3} title="Approve it here">
            Your browser opens a page with a short code. Check it matches the one in VS Code, then press Approve.
          </Step>
        </ol>
        <p className="mt-3 text-xs text-faint">The extension is a separate download, not yet in the VS Code Marketplace. It writes files to your project only after you review and confirm them, and it never runs the code.</p>
      </section>

      <section>
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Laptop size={16} className="text-brand" aria-hidden /> Connected editors
        </h3>
        <div className="mt-3">
          {q.isLoading ? (
            <Loading />
          ) : q.isError ? (
            <ErrorState error={q.error} retry={() => q.refetch()} />
          ) : q.data!.tokens.length === 0 ? (
            <Notice tone="info">No editor is connected yet.</Notice>
          ) : (
            <ul className="divide-y divide-line rounded-xl border border-line" data-testid="eng-tokens">
              {q.data!.tokens.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-3.5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{t.name}</p>
                    <p className="truncate text-xs text-muted">
                      {t.mine ? 'You' : t.person} · {t.lastUsedAt ? `used ${timeAgo(t.lastUsedAt)}` : 'not used yet'} · connected {timeAgo(t.createdAt)}
                    </p>
                  </div>
                  <Pill tone="neutral">{t.client === 'vscode' ? 'VS Code' : t.client}</Pill>
                  <Button size="sm" icon={<Trash2 size={14} />} onClick={() => void ask(t)} aria-label={`Disconnect ${t.name}`}>
                    Disconnect
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
