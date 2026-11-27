import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness } from '../helpers/harness.ts';

let h: Harness;
let owner: Awaited<ReturnType<Harness['workspace']>>;

before(async () => {
  h = await createHarness();
  owner = await h.workspace({ email: 'notifications-owner@example.com' });
});

after(async () => h.close());

describe('notifications', () => {
  it('deletes a notification only within the current workspace and user scope', async () => {
    const ownId = h.svc.notifications.create({
      workspaceId: owner.wid,
      userId: owner.user.id,
      kind: 'test',
      title: 'Private notification',
    })!;
    const other = await h.workspace({ email: 'notifications-other@example.com' });
    const otherId = h.svc.notifications.create({
      workspaceId: other.wid,
      userId: other.user.id,
      kind: 'test',
      title: 'Other workspace notification',
    })!;

    const crossWorkspace = await owner.client.del(owner.w(`/notifications/${otherId}`));
    assert.equal(crossWorkspace.status, 200);
    assert.equal(
      (await other.client.get(other.w('/notifications'))).body.notifications.some((n: { id: string }) => n.id === otherId),
      true,
    );

    const deleted = await owner.client.del(owner.w(`/notifications/${ownId}`));
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });
    assert.equal(
      (await owner.client.get(owner.w('/notifications'))).body.notifications.some((n: { id: string }) => n.id === ownId),
      false,
    );
  });
});
