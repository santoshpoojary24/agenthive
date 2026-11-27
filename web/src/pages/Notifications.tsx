import { BellRing, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { useWs } from '../lib/session';
import { useAction, useWQuery } from '../lib/query';
import { timeAgo } from '../lib/format';
import type { Notification } from '../lib/types';
import { Button, Empty, ErrorState, IconButton, Loading, Page, PageHeader } from '../ui/kit';

interface NotificationList {
  notifications: Notification[];
  unread: number;
}

export default function NotificationsPage() {
  const { api, to } = useWs();
  const nav = useNavigate();
  const q = useWQuery<NotificationList>('/notifications', { poll: 10000 });
  const read = useAction((id?: string) => api.post('/notifications/read', { id }), { invalidate: ['/notifications', ''] });
  const remove = useAction((id: string) => api.del(`/notifications/${id}`), {
    invalidate: ['/notifications', ''],
    success: 'Notification deleted.',
  });
  const notifications = q.data?.notifications ?? [];

  return (
    <Page>
      <PageHeader
        title="Notifications"
        subtitle="Updates and reminders from your workspace."
        actions={
          !!q.data?.unread && (
            <Button variant="secondary" onClick={() => read.mutate(undefined)} loading={read.isPending}>
              Mark all as read
            </Button>
          )
        }
      />
      {q.isLoading ? (
        <Loading inline />
      ) : q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : notifications.length === 0 ? (
        <Empty icon={<BellRing size={20} />} title="No notifications yet">
          New updates from your workspace will appear here.
        </Empty>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel" aria-label="Notifications">
          {notifications.map((n) => (
            <li key={n.id} className={clsx('flex items-center gap-2 px-3 py-3.5 sm:gap-3 sm:px-4', !n.readAt && 'bg-brand-tint/30')}>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-start gap-3 rounded-md p-1.5 text-left transition-colors hover:bg-panel2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
                onClick={() => {
                  if (!n.readAt) read.mutate(n.id);
                  if (n.link) nav(to(n.link));
                }}
              >
                <span
                  aria-hidden
                  className={clsx('mt-1.5 size-2 shrink-0 rounded-full', n.readAt ? 'bg-transparent' : 'bg-brand')}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium leading-snug">{n.title}</span>
                  {n.body && <span className="mt-1 block whitespace-pre-wrap text-[13px] leading-relaxed text-muted">{n.body}</span>}
                  <time className="mt-1.5 block text-xs text-faint" dateTime={n.createdAt}>
                    {timeAgo(n.createdAt)}
                  </time>
                </span>
              </button>
              <IconButton
                label={`Delete notification: ${n.title}`}
                size="sm"
                disabled={remove.isPending}
                onClick={() => remove.mutate(n.id)}
                className="shrink-0 hover:bg-danger-tint hover:text-danger"
              >
                <Trash2 size={16} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
