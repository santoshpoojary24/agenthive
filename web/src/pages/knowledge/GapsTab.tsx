import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, MessageSquare } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { timeAgo } from '../../lib/format';
import { Button, Empty, ErrorState, Loading, Notice, Panel, Pill, Segmented, Textarea } from '../../ui/kit';
import { ArtDoc } from '../../ui/art';

interface Gap {
  id: string;
  question: string;
  count: number;
  status: 'open' | 'answered' | 'dismissed';
  reason: string | null;
  conversationId: string | null;
  lastSeenAt: string;
  answer: string | null;
  answeredAt: string | null;
}

function GapRow({ g, status }: { g: Gap; status: Gap['status'] }) {
  const { api, can, to } = useWs();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const done = { invalidate: ['/learning', '/knowledge'] };
  const save = useAction(() => api.post(`/learning/gaps/${g.id}/answer`, { answer: answer.trim() }), { ...done, success: 'Saved. Your employees can use this answer now.', onSuccess: () => setOpen(false) });
  const dismiss = useAction(() => api.post(`/learning/gaps/${g.id}/dismiss`, {}), { ...done, success: 'Ignored.' });
  const member = can('member');
  return (
    <li className="px-4 py-3.5">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <p className="min-w-0 flex-1 basis-60 text-[15px] font-medium">“{g.question}”</p>
        {g.count > 1 && <Pill tone="signal">Asked {g.count} times</Pill>}
      </div>
      <p className="mt-1 text-[13px] text-muted">
        {status === 'answered' ? `Answered ${g.answeredAt ? timeAgo(g.answeredAt) : ''}` : `Last asked ${timeAgo(g.lastSeenAt)}`}
        {g.reason && status === 'open' ? ` · ${g.reason}` : ''}
      </p>
      {status === 'answered' && g.answer && (
        <p className="mt-2 rounded-md border-l-2 border-brand bg-panel2 px-3 py-2 text-[13.5px]">
          <CheckCircle2 size={14} className="mr-1 inline text-ok" aria-hidden />
          {g.answer}
        </p>
      )}
      {status === 'open' && member && !open && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
            Answer this
          </Button>
          <Button size="sm" variant="ghost" loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
            Ignore
          </Button>
          {g.conversationId && (
            <Link to={to(`inbox?c=${g.conversationId}`)} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-text hover:underline">
              <MessageSquare size={13} aria-hidden /> See the chat
            </Link>
          )}
        </div>
      )}
      {open && (
        <form
          className="mt-3 space-y-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (answer.trim().length >= 3) save.mutate();
          }}
        >
          <Textarea rows={3} autoFocus value={answer} onChange={(e) => setAnswer(e.target.value)} maxLength={4000} aria-label={`Your answer to: ${g.question}`} placeholder="Write the answer your employees should give." />
          <p className="text-xs text-faint">Saved in your knowledge under “Answers from the team”.</p>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={answer.trim().length < 3}>
              Save answer
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}

/** Questions customers asked that your AI team could not answer, most-asked first. */
export function GapsTab() {
  const [status, setStatus] = useState<Gap['status']>('open');
  const q = useWQuery<{ gaps: Gap[] }>(`/learning/gaps?status=${status}`);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xl text-sm text-muted">These are questions your customers asked that your team could not answer from what it knows. Answer them once and everyone on your team knows.</p>
        <Segmented
          label="Show"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'open', label: 'To answer' },
            { value: 'answered', label: 'Answered' },
            { value: 'dismissed', label: 'Ignored' },
          ]}
        />
      </div>
      {q.isLoading ? (
        <Loading />
      ) : q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : q.data!.gaps.length === 0 ? (
        status === 'open' ? (
          <Panel pad={false}>
            <Empty art={<ArtDoc />} title="Nothing is missing">
              When a customer asks something your team could not answer, it shows up here, with how many times it was asked.
            </Empty>
          </Panel>
        ) : (
          <Notice tone="info">Nothing here yet.</Notice>
        )
      ) : (
        <Panel pad={false}>
          <ul className="stagger divide-y divide-line">
            {q.data!.gaps.map((g) => (
              <GapRow key={g.id} g={g} status={status} />
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
