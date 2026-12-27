// What waits in a person's own workspaces beside their status rows (`needsYou.workspaces`): who asks for the handle, and
// the workspaces they put off (`needsYou.putOff`).
import { env } from 'cloudflare:test';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { expect, it, vi } from 'vitest';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { client, project, rpc, type TestClient } from './assistant-fixtures.js';
import { base, index, main, report, workspaces } from './board-fixtures.js';

/** An engineer of the project beside its Lead. */
async function engineer(projectId: string): Promise<TestClient> {
  const person = await client(['rpc.read', 'rpc.write']);
  await index().putProjectMember({ projectId, principalId: person.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return person;
}
const waits = (requests: unknown[], later: unknown[] = []) => ({ body: { status: 'ok', value: { requests, later } } });

it('lists a request for the handle to whoever holds the workspace, until it is answered or its asker leaves', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['prices']);
  const [theo, sam] = [await engineer(projectId), await engineer(projectId)];
  await index().claimHandle({ workspaceId: id('prices'), principalId: maya.principalId, via: 'claim' });
  const told = vi.spyOn(UserProjectIndexDO.prototype, 'liveNotices');
  const noticed = () => told.mock.calls.splice(0).flatMap(([notices]) => notices).filter(({ resource }) => resource === accountLiveKey('waits').resource).length;

  expect(await rpc(theo, 'workspace.handle.ask', { workspaceId: id('prices'), note: 'I can finish it today' })).toMatchObject({ body: { status: 'ok' } });
  expect(noticed()).toBe(1);
  const asked = await index().workspaceWaits({ principalId: maya.principalId, accountRole: 'member' }, [maya.principalId]);
  expect(asked.requests).toMatchObject([{ workspaceId: id('prices'), projectId, requester: theo.principalId, note: 'I can finish it today' }]);
  expect(await rpc(maya, 'needsYou.workspaces', {})).toMatchObject(waits([{ requestId: asked.requests[0]?.requestId, requester: { principalId: theo.principalId } }]));
  // Neither the asker nor anybody else is asked.
  for (const other of [theo, sam]) expect(await rpc(other, 'needsYou.workspaces', {})).toMatchObject(waits([]));

  expect(await rpc(maya, 'workspace.handle.decide', { workspaceId: id('prices'), requestId: asked.requests[0]?.requestId, mode: 'decline' })).toMatchObject({ body: { status: 'ok' } });
  expect(noticed()).toBe(1);
  expect(await rpc(maya, 'needsYou.workspaces', {})).toMatchObject(waits([]));

  await rpc(sam, 'workspace.handle.ask', { workspaceId: id('prices') });
  expect((await index().workspaceWaits({ principalId: maya.principalId, accountRole: 'member' }, [maya.principalId])).requests).toHaveLength(1);
  noticed();
  await index().leaveHandles({ principalId: sam.principalId, projectId, leftAt: Date.now(), people: [maya.principalId, theo.principalId], by: maya.principalId });
  expect(noticed()).toBeGreaterThan(0);
  expect(await rpc(maya, 'needsYou.workspaces', {})).toMatchObject(waits([]));
});

it('keeps what each person put off, for nobody else, until they bring it back or the workspace goes', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['menu', 'oven']);
  const [theo, stranger] = [await engineer(projectId), await client(['rpc.read', 'rpc.write'])];
  const monday = { until: '2026-12-07T09:00:00.000Z', since: '2026-12-01T10:00:00.000Z' }, whenChanged = { until: null, since: null };

  expect(await rpc(maya, 'needsYou.putOff', { workspaceId: id('menu'), later: monday })).toMatchObject(waits([], [{ workspaceId: id('menu'), ...monday }]));
  expect(await rpc(maya, 'needsYou.putOff', { workspaceId: id('oven'), later: whenChanged })).toMatchObject({ body: { value: { later: [{ workspaceId: id('menu') }, { workspaceId: id('oven'), ...whenChanged }] } } });
  expect(await rpc(theo, 'needsYou.workspaces', {})).toMatchObject(waits([], []));
  expect(await rpc(stranger, 'needsYou.putOff', { workspaceId: id('menu'), later: monday })).toMatchObject({ status: 403, body: { error: { code: 'NOT_IN_PROJECT' } } });
  expect(await rpc(maya, 'needsYou.putOff', { workspaceId: id('menu'), later: { until: 'some day', since: null } })).toMatchObject({ body: { status: 'error' } });

  expect(await rpc(maya, 'needsYou.putOff', { workspaceId: id('menu'), later: null })).toMatchObject({ body: { value: { later: [{ workspaceId: id('oven') }] } } });
  await index().removeWorkspaceLocation(id('oven'));
  expect(await rpc(maya, 'needsYou.workspaces', {})).toMatchObject(waits([], []));
});

it('gives an automation’s question in a free workspace to whoever set it up, and to the Leads once they leave', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['orders']);
  const theo = await engineer(projectId);
  await report(projectId, id('orders'), 'orange', [{ kind: 'ask', key: 'q-merge', ...base, title: 'Merge the order fix?', conversation: main, choices: [], automation: { name: 'Nightly orders', setUpBy: theo.principalId } }]);
  const asked = () => Promise.all([maya, theo].map((person) => rpc(person, 'board', { projectId })));
  expect(await asked()).toMatchObject([{ body: { value: { workspaces: [{ needsYou: false }] } } }, { body: { value: { workspaces: [{ needsYou: true }] } } }]);
  await index().leaveHandles({ principalId: theo.principalId, projectId, leftAt: Date.now(), people: [maya.principalId], by: maya.principalId });
  expect(await rpc(maya, 'board', { projectId })).toMatchObject({ body: { value: { workspaces: [{ needsYou: true }] } } });
  // Back in the project, it is theirs again.
  await index().putProjectMember({ projectId, principalId: theo.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  expect(await asked()).toMatchObject([{ body: { value: { workspaces: [{ needsYou: false }] } } }, { body: { value: { workspaces: [{ needsYou: true }] } } }]);
});
