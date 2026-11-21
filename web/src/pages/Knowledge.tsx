import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FileText, Globe, Plus, Search, Trash2, Upload } from 'lucide-react';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import { errorText } from '../lib/api';
import type { Doc } from '../lib/types';
import { count, plural, timeAgo } from '../lib/format';
import { Button, Empty, ErrorState, Field, Input, Loading, Notice, Page, PageHeader, Pill, Tabs, Textarea } from '../ui/kit';
import { GapsTab } from './knowledge/GapsTab';
import { LessonsTab } from './knowledge/LessonsTab';
import { Modal, Sheet, useConfirm } from '../ui/overlay';
import { useToast } from '../ui/toast';
import { ArtDoc } from '../ui/art';

const SOURCE: Record<string, string> = { text: 'Typed in', upload: 'Uploaded', url: 'From a web page' };
const MAX_CHARS = 400_000;
const TEXT_TYPES = /\.(txt|md|markdown|csv|json|html?|log)$/i;

type AddTab = 'write' | 'file' | 'url';
function AddModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { api } = useWs();
  const toast = useToast();
  const [tab, setTab] = useState<AddTab>('write');
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [fileInfo, setFileInfo] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setTab('write');
      setName('');
      setContent('');
      setUrl('');
      setFileInfo(null);
    }
  }, [open]);
  const done = { invalidate: ['/knowledge', '/overview', ''], success: 'Added. Your employees can use it now.', onSuccess: onClose };
  const addText = useAction((source: 'text' | 'upload') => api.post('/knowledge', { name: name.trim(), content, source }), done);
  const addUrl = useAction(() => api.post('/knowledge/url', { url: url.trim() }), { ...done, success: 'Page read and added.' });

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    if (!TEXT_TYPES.test(f.name)) {
      toast.show('Only text files work for now (.txt, .md, .csv, .json, .html). For a PDF or Word file, copy the text and paste it instead.', 'error');
      return;
    }
    try {
      const text = await f.text();
      if (text.length > MAX_CHARS) {
        toast.show(`That file is too long. The limit is ${count(MAX_CHARS)} characters. Split it into smaller documents.`, 'error');
        return;
      }
      setContent(text);
      if (!name) setName(f.name.replace(/\.[^.]+$/, ''));
      setFileInfo(`${f.name} · ${count(text.length)} characters`);
    } catch (e) {
      toast.show(errorText(e), 'error');
    }
  };
  const canSave = tab === 'url' ? url.trim().length > 3 : name.trim().length > 0 && content.trim().length >= 3;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Teach your team something"
      description="Everything you add here can be found by your employees when they answer a question."
      width="max-w-xl"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSave} loading={addText.isPending || addUrl.isPending} onClick={() => (tab === 'url' ? addUrl.mutate() : addText.mutate(tab === 'file' ? 'upload' : 'text'))}>
            {tab === 'url' ? 'Read this page' : 'Add to knowledge'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Tabs<AddTab>
          label="How to add"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'write', label: 'Write or paste' },
            { value: 'file', label: 'Upload a file' },
            { value: 'url', label: 'From a web page' },
          ]}
        />
        {tab === 'url' ? (
          <Field label="Web page address" hint="We read the page once and save its text. Change the page later and you will need to add it again.">
            <Input data-autofocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://yourshop.com/shipping-policy" inputMode="url" />
          </Field>
        ) : (
          <>
            {tab === 'file' && (
              <div>
                <input ref={file} type="file" accept=".txt,.md,.markdown,.csv,.json,.html,.htm,.log,text/*" className="sr-only" id="kfile" onChange={(e) => void onFile(e.target.files?.[0])} />
                <label htmlFor="kfile" className="flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-dashed border-line2 px-4 py-7 text-center transition-colors hover:border-brand hover:bg-brand-tint/30">
                  <Upload size={22} className="text-muted" />
                  <span className="text-sm font-medium">{fileInfo ?? 'Choose a text file'}</span>
                  <span className="text-xs text-muted">.txt, .md, .csv, .json or .html. For PDFs, paste the text instead.</span>
                </label>
              </div>
            )}
            <Field label="Title">
              <Input data-autofocus={tab === 'write' ? '' : undefined} value={name} onChange={(e) => setName(e.target.value)} placeholder="Shipping and returns" maxLength={200} />
            </Field>
            {(tab === 'write' || content) && (
              <Field label="Content">
                <Textarea rows={tab === 'write' ? 10 : 6} value={content} onChange={(e) => setContent(e.target.value)} placeholder={'We ship across India in 3 to 5 days.\nReturns are accepted within 7 days if the candle is unused.'} />
              </Field>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

const BLANK = /\[\[[^\]\n]+\]\]/g;
const blanksIn = (t: string) => (t.match(BLANK) ?? []).length;

/** Read a document, or (for members) change it. Documents with blanks from a starter pack open ready to edit. */
function ViewSheet({ id, startEditing, onClose }: { id: string; startEditing: boolean; onClose: () => void }) {
  const { api, can } = useWs();
  const q = useWQuery<{ doc: Doc & { content: string } }>(`/knowledge/${id}`);
  const [editing, setEditing] = useState(startEditing);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const doc = q.data?.doc;
  useEffect(() => {
    if (doc) {
      setName(doc.name);
      setText(doc.content);
    }
  }, [doc?.id, doc?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useAction(() => api.put(`/knowledge/${id}`, { name: name.trim(), content: text }), {
    invalidate: ['/knowledge', '/overview', ''],
    success: 'Saved. Your employees can use it now.',
    onSuccess: () => setEditing(false),
  });
  const tooBig = !!doc && doc.charCount > 60000;
  const left = blanksIn(text);
  const changed = !!doc && (name.trim() !== doc.name || text !== doc.content);
  return (
    <Sheet
      open
      onClose={onClose}
      title={editing ? 'Edit document' : (doc?.name ?? 'Document')}
      footer={
        doc && can('member') ? (
          editing ? (
            <>
              <Button onClick={() => { setEditing(false); setName(doc.name); setText(doc.content); }}>Cancel</Button>
              <Button variant="primary" loading={save.isPending} disabled={!changed || !name.trim() || text.trim().length < 3} onClick={() => save.mutate()}>
                Save
              </Button>
            </>
          ) : tooBig ? undefined : (
            <Button onClick={() => setEditing(true)}>{doc.hasBlanks ? 'Fill in the blanks' : 'Edit'}</Button>
          )
        ) : undefined
      }
    >
      {q.isLoading ? (
        <Loading inline />
      ) : q.isError ? (
        <ErrorState error={q.error} />
      ) : editing ? (
        <div className="space-y-4">
          <Field label="Title">
            <Input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Text" hint={left ? undefined : 'No blanks left.'}>
            <Textarea rows={16} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          {left > 0 && (
            <Notice tone="signal">
              {left === 1 ? '1 blank is left' : `${left} blanks are left`}. Replace each <b>[[like this]]</b> with your own details. Your team never repeats a blank to a customer, but it cannot answer that question until you fill it in.
            </Notice>
          )}
        </div>
      ) : (
        <pre className="whitespace-pre-wrap break-words font-sans text-[14.5px] leading-relaxed">{doc!.content}</pre>
      )}
    </Sheet>
  );
}

function TryIt() {
  const { api } = useWs();
  const [q, setQ] = useState('');
  const [asked, setAsked] = useState('');
  const hits = useAction((s: string) => api.get<{ hits: { docId: string; docName: string; text: string; score: number }[] }>(`/knowledge/search?q=${encodeURIComponent(s)}`), { onSuccess: (_r, s) => setAsked(s) });
  return (
    <section className="rounded-[10px] border border-line bg-panel p-4">
      <h2 className="text-lg font-semibold">Try it</h2>
      <p className="mb-3 mt-0.5 text-sm text-muted">Ask the question a customer might ask. You will see the passages your employees would find.</p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (q.trim()) hits.mutate(q.trim());
        }}
      >
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="How long does delivery take?" aria-label="Question" />
        <Button type="submit" icon={<Search size={16} />} loading={hits.isPending} disabled={!q.trim()}>
          Search
        </Button>
      </form>
      {hits.data && (
        <div className="mt-4 space-y-2.5">
          {hits.data.hits.length === 0 ? (
            <p className="text-sm text-muted">Nothing found for “{asked}”. Your employees would say they do not know, so this is a good thing to add.</p>
          ) : (
            hits.data.hits.map((h, i) => (
              <div key={i} className="rounded-md border-l-2 border-brand bg-panel2 px-3 py-2">
                <p className="text-sm">{h.text}</p>
                <p className="mt-1 text-xs text-faint">From {h.docName}</p>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

function DocsTab() {
  const { can, api } = useWs();
  const confirm = useConfirm();
  const [sp, setSp] = useSearchParams();
  const [view, setView] = useState<{ id: string; edit: boolean } | null>(null);
  const q = useWQuery<{ docs: Doc[]; stats: { docs: number; chunks: number; chars?: number } }>('/knowledge');
  const remove = useAction((id: string) => api.del(`/knowledge/${id}`), { invalidate: ['/knowledge', '/overview', ''], success: 'Removed.' });
  const addOpen = sp.get('add') === '1';
  const setAdd = (v: boolean) => {
    const n = new URLSearchParams(sp);
    if (v) n.set('add', '1');
    else n.delete('add');
    setSp(n, { replace: true });
  };
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const docs = q.data!.docs;
  const blanks = docs.filter((d) => d.hasBlanks);
  return (
    <>
      {blanks.length > 0 && (
        <Notice
          tone="signal"
          className="mb-5"
          title={blanks.length === 1 ? 'One note still has blanks to fill in' : `${blanks.length} notes still have blanks to fill in`}
          action={
            can('member') ? (
              <Button size="sm" onClick={() => setView({ id: blanks[0]!.id, edit: true })}>
                Start with “{blanks[0]!.name}”
              </Button>
            ) : undefined
          }
        >
          They came with your starter pack and show <b>[[like this]]</b>. Replace each with your own details. Until you do, your team will not guess: it says it does not know, or asks for a person.
        </Notice>
      )}
      {docs.length === 0 ? (
        <Empty art={<ArtDoc />} title="Nothing here yet" action={can('member') ? <Button variant="primary" onClick={() => setAdd(true)}>Add your first document</Button> : undefined}>
          Start with what customers ask most: prices, delivery and returns, opening hours, how to order. Short and plain is best.
        </Empty>
      ) : (
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <ul className="stagger divide-y divide-line self-start overflow-hidden rounded-[10px] border border-line bg-panel">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-4 py-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-panel2 text-muted">{d.source === 'url' ? <Globe size={17} /> : <FileText size={17} />}</span>
                <button className="min-w-0 flex-1 text-left" onClick={() => setView({ id: d.id, edit: d.hasBlanks && can('member') })}>
                  <span className="flex items-center gap-2">
                    <span className="truncate font-medium hover:underline">{d.name}</span>
                    {d.hasBlanks && <Pill tone="signal">Fill in the blanks</Pill>}
                  </span>
                  <span className="block truncate text-[13px] text-muted">
                    {SOURCE[d.source] ?? d.source} · {count(d.charCount)} characters · added {timeAgo(d.createdAt)}
                  </span>
                </button>
                {can('member') && (
                  <button
                    className="rounded p-1.5 text-faint hover:bg-panel2 hover:text-danger"
                    aria-label={`Remove ${d.name}`}
                    onClick={async () => {
                      if (await confirm({ title: `Remove “${d.name}”?`, body: 'Your employees will no longer find it when answering.', confirm: 'Remove', danger: true })) remove.mutate(d.id);
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="space-y-4">
            <TryIt />
            <Notice tone="info">Employees search this before they reply. If the answer is not here they say so rather than guess.</Notice>
          </div>
        </div>
      )}
      <AddModal open={addOpen} onClose={() => setAdd(false)} />
      {view && <ViewSheet key={view.id} id={view.id} startEditing={view.edit} onClose={() => setView(null)} />}
    </>
  );
}

type KTab = 'docs' | 'gaps' | 'lessons';

export default function Knowledge() {
  const { can } = useWs();
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('tab');
  const tab: KTab = raw === 'gaps' || raw === 'lessons' ? raw : 'docs';
  const summary = useWQuery<{ suggestedLessons: number; openGaps: number }>('/learning/summary', { poll: 20000 });
  const go = (t: KTab) => {
    const n = new URLSearchParams();
    if (t !== 'docs') n.set('tab', t);
    setSp(n, { replace: true });
  };
  const docsCount = useWQuery<{ docs: Doc[] }>('/knowledge').data?.docs.length;
  return (
    <Page>
      <PageHeader
        title="Knowledge"
        subtitle={tab === 'docs' && docsCount ? `${plural(docsCount, 'document')} your team can look things up in.` : 'What your business knows, and what your team has learned. Your AI employees read this before they answer.'}
        actions={tab === 'docs' && can('member') && <Button variant="primary" icon={<Plus size={16} />} onClick={() => { const n = new URLSearchParams(sp); n.set('add', '1'); setSp(n, { replace: true }); }}>Add knowledge</Button>}
      />
      <div className="mb-6">
        <Tabs
          label="Knowledge sections"
          value={tab}
          onChange={go}
          tabs={[
            { value: 'docs', label: 'Documents' },
            { value: 'gaps', label: 'Questions to answer', badge: summary.data?.openGaps },
            { value: 'lessons', label: 'What your team learned', badge: summary.data?.suggestedLessons },
          ]}
        />
      </div>
      <div role="tabpanel">
        {tab === 'docs' && <DocsTab />}
        {tab === 'gaps' && <GapsTab />}
        {tab === 'lessons' && <LessonsTab />}
      </div>
    </Page>
  );
}
