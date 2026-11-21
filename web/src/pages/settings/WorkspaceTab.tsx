import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PauseCircle, PlayCircle, Trash2 } from 'lucide-react';
import { useSession, useWs } from '../../lib/session';
import { useAction } from '../../lib/query';
import { Button, Field, Input, Select, Textarea } from '../../ui/kit';
import { Modal } from '../../ui/overlay';
import { Card, ReadOnlyNotice } from './shared';
import { BrandCard } from './BrandCard';

function timezones(current: string): string[] {
  let all: string[] = [];
  try {
    all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    all = [];
  }
  if (!all.length) all = ['UTC', 'Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Australia/Sydney'];
  return all.includes(current) ? all : [current, ...all];
}

export function WorkspaceTab() {
  const { ws, api, can, refresh, role } = useWs();
  const session = useSession();
  const nav = useNavigate();
  const admin = can('admin');
  const [form, setForm] = useState({ name: ws.name, businessType: ws.businessType ?? '', description: ws.description ?? '', website: ws.website ?? '', timezone: ws.timezone });
  const [confirmName, setConfirmName] = useState('');
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    void setForm({ name: ws.name, businessType: ws.businessType ?? '', description: ws.description ?? '', website: ws.website ?? '', timezone: ws.timezone });
  }, [ws.id, ws.name, ws.businessType, ws.description, ws.website, ws.timezone]);
  const zones = useMemo(() => timezones(ws.timezone), [ws.timezone]);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const changed = form.name !== ws.name || form.businessType !== (ws.businessType ?? '') || form.description !== (ws.description ?? '') || form.website !== (ws.website ?? '') || form.timezone !== ws.timezone;

  const save = useAction(() => api.patch('/', { ...form, name: form.name.trim() }), {
    success: 'Workspace saved.',
    onSuccess: () => {
      refresh();
      void session.refresh();
    },
  });
  const pause = useAction((p: boolean) => api.post(p ? '/pause' : '/resume'), {
    success: (_r, p) => (p ? 'Everything is paused.' : 'Your team is back to work.'),
    onSuccess: () => refresh(),
  });
  const remove = useAction(() => api.del('/', { confirmName }), {
    onSuccess: async () => {
      await session.refresh();
      nav('/', { replace: true });
    },
  });

  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (changed && admin) save.mutate();
        }}
      >
        <Card
          title="About your business"
          hint="Your AI employees read this to understand who they work for. The clearer it is, the better their replies."
          footer={
            admin && (
              <Button type="submit" variant="primary" loading={save.isPending} disabled={!changed || !form.name.trim()}>
                Save changes
              </Button>
            )
          }
        >
          <fieldset disabled={!admin} className="m-0 min-w-0 space-y-4 border-0 p-0">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Workspace name">
                <Input value={form.name} onChange={set('name')} maxLength={80} required />
              </Field>
              <Field label="Type of business" optional>
                <Input value={form.businessType} onChange={set('businessType')} maxLength={80} placeholder="Bakery, boutique, clinic…" />
              </Field>
            </div>
            <Field label="What you do" hint="Products, prices, opening hours, delivery areas, what you never promise." optional>
              <Textarea rows={5} value={form.description} onChange={set('description')} maxLength={2000} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Website" optional>
                <Input type="url" inputMode="url" value={form.website} onChange={set('website')} maxLength={300} placeholder="https://" />
              </Field>
              <Field label="Time zone" hint="Used for schedules, and so replies know whether you are open.">
                <Select value={form.timezone} onChange={set('timezone')}>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z.replace(/_/g, ' ')}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </fieldset>
        </Card>
      </form>

      <BrandCard />

      {admin && (
        <Card
          title={ws.paused ? 'Your AI team is paused' : 'Pause everything'}
          hint="An emergency brake. No employee replies, acts or runs automations while paused. Incoming messages are still kept in your inbox."
          footer={
            <Button variant={ws.paused ? 'primary' : 'secondary'} icon={ws.paused ? <PlayCircle size={16} /> : <PauseCircle size={16} />} loading={pause.isPending} onClick={() => pause.mutate(!ws.paused)}>
              {ws.paused ? 'Resume work' : 'Pause all work'}
            </Button>
          }
        >
          <p className="text-sm">{ws.paused ? 'Nothing is running right now.' : 'Everything is running normally.'}</p>
        </Card>
      )}

      {role === 'owner' && (
        <Card
          danger
          title="Delete this workspace"
          hint="Removes your team, conversations, knowledge, automations and every connected app. This cannot be undone."
          footer={
            <Button variant="danger" icon={<Trash2 size={15} />} onClick={() => setDeleting(true)}>
              Delete workspace…
            </Button>
          }
        >
          <p className="text-sm text-muted">Connected apps are disconnected first so no access is left behind.</p>
        </Card>
      )}
      <Modal
        open={deleting}
        onClose={() => {
          setDeleting(false);
          setConfirmName('');
        }}
        title={`Delete “${ws.name}”?`}
        description="Everything in it is deleted for good."
        footer={
          <>
            <Button onClick={() => setDeleting(false)}>Keep it</Button>
            <Button variant="danger" loading={remove.isPending} disabled={confirmName.trim() !== ws.name} onClick={() => remove.mutate()}>
              Delete forever
            </Button>
          </>
        }
      >
        <Field label={`Type “${ws.name}” to confirm`}>
          <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
        </Field>
      </Modal>
    </div>
  );
}
