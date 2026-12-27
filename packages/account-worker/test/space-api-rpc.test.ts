// A workspace's Space API as people reach it through their browser: only in the projects they are in, and from an app
// without starting anything.
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { bakery, member } from './bakery.js';

const draft = { description: 'Ovens', routes: ['/who'], allow: { models: 'none' }, code: 'export async function onRequest({ caller }) { return { response: caller }; }' };

it('reaches no workspace of a project somebody is not in, whichever project they name with it', async () => {
  const ovens = await bakery(), storefront = await bakery();
  const mina = await member(storefront.projectId, 'lead', 'mina');
  for (const [path, input] of [['spaceApi.get', {}], ['spaceApi.save', { draft }], ['spaceApi.disable', {}], ['spaceApi.mintOidcToken', { subject: 'till' }]] as const) {
    expect(await mina(path, { projectId: storefront.projectId, spaceId: ovens.spaceId, ...input }), path).toMatchObject({ error: { code: 'NOT_IN_PROJECT' } });
  }
  expect(await mina('spaceApi.save', { ...storefront, draft })).toMatchObject({ status: 'ok' });
});

it('says what GitSpace reads of a project’s repositories only to those in it', async () => {
  const { projectId } = await bakery(), storefront = await bakery();
  const mina = await member(storefront.projectId, 'lead', 'mina');
  for (const path of ['github.projectAccess', 'github.repositoryAccess']) {
    expect(await mina(path, { projectId }), path).toMatchObject({ error: { code: 'NOT_IN_PROJECT' } });
    expect(await mina(path, { projectId: storefront.projectId }), path).toMatchObject({ status: 'ok' });
  }
});

it('shows an app the workspace’s values with no script, and runs a route for the person who has it open without starting anything', async () => {
  const place = await bakery(), { projectId, spaceId } = place, id = { projectId, workspaceId: spaceId };
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${spaceId}`);
  const theo = await member(projectId, 'lead', 'theo'), eli = await member(projectId, 'contributor', 'eli'), mina = await member(projectId, 'viewer', 'mina'), sam = await member((await bakery()).projectId, 'lead', 'sam');
  const save = (change: object) => theo('spaceApi.save', { ...place, draft: { ...draft, ...change } });
  const call = (caller: typeof mina, route: string, method: 'GET' | 'POST', body?: unknown) => caller('spaceApi.call', { ...place, app: 'ovens', route, method, ...(body === undefined ? {} : { body }) });

  // Routes that only show values need no script.
  const show = { '/ovens': ['ovens', 'tonight'] };
  expect(await save({ routes: [], code: '', allow: { models: 'none', data: { show } } })).toMatchObject({ status: 'ok' });
  await space.workspaceDataWrite(id, JSON.stringify([{ name: 'ovens', value: { four: 164 }, revision: 0 }]), { kind: 'automation', automationId: 'a', name: 'Oven checks' });
  expect(await call(mina, '/ovens', 'GET')).toEqual({ v: 1, status: 'ok', value: { status: 200, body: { ovens: { four: 164 }, tonight: null }, from: ['ovens', 'tonight'] } });
  expect(await call(mina, '/ovens', 'POST')).toMatchObject({ value: { status: 405 } });
  expect(await call(mina, '/other', 'GET')).toMatchObject({ value: { status: 404 } });
  expect(await call(sam, '/ovens', 'GET')).toMatchObject({ status: 'error' });
  expect(await space.spaceApiReceipts(id, 5)).toEqual([]);

  for (const [change, why] of [
    [{ routes: [], code: '' }, 'Name a route'], [{ code: '' }, '/who need code that answers them'], [{ routes: ['/ovens'], allow: { models: 'none', data: { show } } }, 'name it once'],
  ] as const) expect(JSON.stringify(await save(change))).toContain(why);

  // A script reads who calls and from which app; what it writes is in their name, and it can't message the agent.
  await save({ routes: ['/score'], allow: { models: 'none', workspaces: 'manage-phase-and-wake', data: { write: ['scores'], show } }, code: `export async function onRequest({ body, caller }, state, ctx) {
    await ctx.data.update('scores', (now) => ({ ...now, [body.loaf]: body.score }));
    return { response: caller, action: { kind: 'messageWorkspace', instruction: 'Look at the scores' } };
  }` });
  expect(await call(eli, '/score', 'POST', { loaf: 'rye', score: 5 })).toMatchObject({ value: { status: 200, body: { kind: 'person', principalId: expect.stringContaining('p-eli'), app: 'ovens' }, from: ['scores'] } });
  expect(await space.spaceApiReceipts(id, 1)).toMatchObject([{ outcome: 'skipped', summary: expect.stringContaining('A call from an app doesn\'t message the agent') }]);
  // Who only looks sees the values and runs no script, whatever the method.
  expect(await call(mina, '/ovens', 'GET')).toMatchObject({ value: { status: 200 } });
  for (const method of ['GET', 'POST'] as const) expect(await call(mina, '/score', method, method === 'POST' ? { loaf: 'rye', score: 1 } : undefined)).toMatchObject({ value: { status: 403, body: { error: expect.stringContaining('only looks') } } });
  // The workspace's address asks the same of a person.
  expect(await mina.visit(`/api/spaces/${spaceId}/api/ovens`)).toMatchObject({ status: 200, body: { ovens: { four: 164 } } });
  expect(await mina.visit(`/api/spaces/${spaceId}/api/score`)).toMatchObject({ status: 403, body: { error: expect.stringContaining('only looks') } });
  expect(await eli.visit(`/api/spaces/${spaceId}/api/who`)).toMatchObject({ status: 404 });
  expect(JSON.parse(await space.workspaceData(id))).toMatchObject({ values: [{ name: 'ovens' }, { name: 'scores', value: { rye: 5 }, writtenBy: { kind: 'route', route: '/score' } }] });
});

it('opens a workspace with the app whoever drives chose, for everybody', async () => {
  const place = await bakery(), workspaceId = place.spaceId, authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.projectId}`);
  const theo = await member(place.projectId, 'lead', 'theo'), mina = await member(place.projectId, 'viewer', 'mina');
  expect(await theo('workspace.handle.claim', { workspaceId })).toMatchObject({ status: 'ok' });
  expect(await theo('workspace.openWith', { workspaceId, app: 'oven-fleet' })).toMatchObject({ value: { opensWith: 'oven-fleet' } });
  expect(await mina('workspace.openWith', { workspaceId, app: null })).toMatchObject({ status: 'error', http: 403 });
  expect(await authority.getWorkspace(workspaceId)).toMatchObject({ opensWith: 'oven-fleet', name: 'Ovens' });
  expect(await theo('workspace.openWith', { workspaceId, app: null })).toMatchObject({ value: { opensWith: null } });
  expect(await authority.getWorkspace(workspaceId)).not.toHaveProperty('opensWith');
});

it('pins a workspace beside the project agent for everybody, and puts it back in the phase it had', async () => {
  const place = await bakery(), workspaceId = place.spaceId, authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.projectId}`);
  const theo = await member(place.projectId, 'lead', 'theo'), mina = await member(place.projectId, 'viewer', 'mina'), before = await authority.getWorkspace(workspaceId);
  expect(await theo('workspace.handle.claim', { workspaceId })).toMatchObject({ status: 'ok' });
  expect(await theo('workspace.pin', { workspaceId, pinned: true })).toMatchObject({ value: { pinned: true } });
  expect(await mina('workspace.pin', { workspaceId, pinned: false })).toMatchObject({ status: 'error', http: 403 });
  expect(await authority.getWorkspace(workspaceId)).toMatchObject({ pinned: true, phase: before?.phase });
  expect(await theo('workspace.pin', { workspaceId, pinned: false })).toMatchObject({ value: { pinned: false } });
  expect(await authority.getWorkspace(workspaceId)).not.toHaveProperty('pinned');
});
