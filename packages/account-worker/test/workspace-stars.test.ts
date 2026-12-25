// A person's starred workspaces (`people.stars`, `people.setStar`).
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { client, project, rpc } from './assistant-fixtures.js';
import { index, workspaces } from './board-fixtures.js';

const starred = (workspaceIds: string[]) => ({ body: { status: 'ok', value: { workspaceIds } } });

it('keeps each person’s own stars, takes none for a workspace there is not, and drops one with its workspace', async () => {
  const [maya, sam] = [await client(['rpc.read', 'rpc.write']), await client(['rpc.read', 'rpc.write'])];
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['oven', 'menu']);
  expect(await rpc(maya, 'people.setStar', { workspaceId: id('oven'), starred: true })).toMatchObject(starred([id('oven')]));
  expect(await rpc(maya, 'people.setStar', { workspaceId: 'nowhere', starred: true })).toMatchObject(starred([id('oven')]));
  // Sam is not in the project: a star on its workspace answers as one on a workspace there is not.
  expect(await rpc(sam, 'people.setStar', { workspaceId: id('oven'), starred: true })).toMatchObject(starred([]));
  expect(await rpc(sam, 'people.stars', {})).toMatchObject(starred([]));
  await index().removeWorkspaceLocation(id('oven'));
  expect(await rpc(maya, 'people.stars', {})).toMatchObject(starred([]));
});

it('an index of an earlier release, without the table, starts and takes a star', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['oven']);
  const stars = await runInDurableObject(index(), async (_instance, state) => {
    state.storage.sql.exec('DROP TABLE workspace_stars');
    const restarted = new UserProjectIndexDO(state, env);
    await state.blockConcurrencyWhile(async () => {});
    return restarted.setWorkspaceStar(maya.principalId, id('oven'), true);
  });
  expect(stars).toEqual([id('oven')]);
});
