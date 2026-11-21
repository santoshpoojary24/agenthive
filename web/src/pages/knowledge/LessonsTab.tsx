import { useState } from 'react';
import { GraduationCap, Pencil, Plus, Trash2 } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { timeAgo } from '../../lib/format';
import { Button, Empty, ErrorState, Field, Input, Loading, Panel, SectionTitle, Textarea } from '../../ui/kit';
import { Modal, useConfirm } from '../../ui/overlay';
import { ArtDoc } from '../../ui/art';

interface Lesson {
  id: string;
  text: string;
  status: 'suggested' | 'active' | 'off';
  source: string;
  example: { customer: string; before: string | null; after: string } | null;
  createdAt: string;
}

function EditModal({ lesson, onClose }: { lesson: Lesson; onClose: () => void }) {
  const { api } = useWs();
  const [text, setText] = useState(lesson.text);
  const save = useAction(() => api.patch(`/learning/lessons/${lesson.id}`, { text: text.trim() }), { invalidate: ['/learning'], success: 'Saved.', onSuccess: onClose });
  return (
    <Modal
      open
      onClose={onClose}
      title="Edit this rule"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={text.trim().length < 5} loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Rule" hint="One clear sentence works best.">
        <Textarea rows={3} value={text} maxLength={300} onChange={(e) => setText(e.target.value)} autoFocus />
      </Field>
    </Modal>
  );
}

function LessonRow({ l }: { l: Lesson }) {
  const { api, can } = useWs();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const set = (status: Lesson['status'], msg: string) => api.patch(`/learning/lessons/${l.id}`, { status }).then((r) => ({ r, msg }));
  const turn = useAction((v: { status: Lesson['status']; msg: string }) => set(v.status, v.msg), { invalidate: ['/learning'], success: (r) => r.msg });
  const remove = useAction(() => api.del(`/learning/lessons/${l.id}`), { invalidate: ['/learning'], success: 'Removed.' });
  const member = can('member');
  return (
    <li className="px-4 py-3.5">
      <p className="text-[15px]">{l.text}</p>
      {l.example && (
        <details className="mt-1.5 text-[13px] text-muted">
          <summary className="cursor-pointer select-none hover:text-text">Where this came from</summary>
          <div className="mt-1.5 space-y-1 rounded-md bg-panel2 px-3 py-2">
            <p>
              <span className="font-medium text-text">Customer:</span> {l.example.customer}
            </p>
            {l.example.before && (
              <p>
                <span className="font-medium text-text">The AI said:</span> {l.example.before}
              </p>
            )}
            <p>
              <span className="font-medium text-text">Your team said:</span> {l.example.after}
            </p>
          </div>
        </details>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {member && l.status === 'suggested' && (
          <>
            <Button size="sm" variant="primary" loading={turn.isPending} onClick={() => turn.mutate({ status: 'active', msg: 'Turned on. Your team follows it from now on.' })}>
              Turn on
            </Button>
            <Button size="sm" variant="ghost" onClick={() => turn.mutate({ status: 'off', msg: 'Not used.' })}>
              No thanks
            </Button>
          </>
        )}
        {member && l.status === 'active' && (
          <Button size="sm" loading={turn.isPending} onClick={() => turn.mutate({ status: 'off', msg: 'Turned off.' })}>
            Turn off
          </Button>
        )}
        {member && l.status === 'off' && (
          <Button size="sm" loading={turn.isPending} onClick={() => turn.mutate({ status: 'active', msg: 'Turned on.' })}>
            Turn on
          </Button>
        )}
        {member && (
          <>
            <Button size="sm" variant="ghost" icon={<Pencil size={14} />} onClick={() => setEditing(true)}>
              Edit
            </Button>
            <button
              className="rounded p-1.5 text-faint hover:bg-panel2 hover:text-danger"
              aria-label="Delete this rule"
              onClick={async () => {
                if (await confirm({ title: 'Delete this rule?', body: 'Your team will stop following it.', confirm: 'Delete', danger: true })) remove.mutate();
              }}
            >
              <Trash2 size={15} />
            </button>
          </>
        )}
        <span className="ml-auto text-xs text-faint">{timeAgo(l.createdAt)}</span>
      </div>
      {editing && <EditModal lesson={l} onClose={() => setEditing(false)} />}
    </li>
  );
}

function Group({ title, hint, rows }: { title: string; hint?: string; rows: Lesson[] }) {
  if (!rows.length) return null;
  return (
    <section>
      <SectionTitle count={rows.length}>{title}</SectionTitle>
      {hint && <p className="-mt-1 mb-2.5 text-sm text-muted">{hint}</p>}
      <Panel pad={false}>
        <ul className="divide-y divide-line">
          {rows.map((l) => (
            <LessonRow key={l.id} l={l} />
          ))}
        </ul>
      </Panel>
    </section>
  );
}

/** Short rules your AI team follows, learned from corrections or written by hand. */
export function LessonsTab() {
  const { api, can } = useWs();
  const q = useWQuery<{ lessons: Lesson[] }>('/learning/lessons');
  const [text, setText] = useState('');
  const add = useAction(() => api.post('/learning/lessons', { text: text.trim() }), { invalidate: ['/learning'], success: 'Rule added. Your team follows it from now on.', onSuccess: () => setText('') });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const all = q.data!.lessons;
  const by = (s: Lesson['status']) => all.filter((l) => l.status === s);
  return (
    <div className="space-y-7">
      <p className="max-w-2xl text-sm text-muted">
        Every time someone on your team fixes a reply, your AI employees learn from it. Each lesson is one short rule that they read before every answer. You decide which rules are on.
      </p>
      {can('member') && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim().length >= 5) add.mutate();
          }}
        >
          <div className="min-w-[16rem] flex-1">
            <Field label="Add a rule yourself">
              <Input value={text} maxLength={300} onChange={(e) => setText(e.target.value)} placeholder="We never promise delivery on Sundays." />
            </Field>
          </div>
          <Button type="submit" icon={<Plus size={15} />} loading={add.isPending} disabled={text.trim().length < 5}>
            Add rule
          </Button>
        </form>
      )}
      {all.length === 0 ? (
        <Panel pad={false}>
          <Empty art={<ArtDoc />} icon={<GraduationCap size={20} />} title="Nothing learned yet">
            Fix a reply in the Inbox, or press “Not right? Teach” under an AI message. The lesson shows up here.
          </Empty>
        </Panel>
      ) : (
        <>
          <Group title="Ready to turn on" hint="Learned from something your team changed or answered. Turn on the ones that are right." rows={by('suggested')} />
          <Group title="In use" rows={by('active')} />
          <Group title="Turned off" rows={by('off')} />
        </>
      )}
    </div>
  );
}
