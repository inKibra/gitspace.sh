// Whose default machine a conversation's machine choice prefers.
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { principalObject } from '../src/account-objects.js';
import { defaultMachines, type ActingPerson } from '../src/acting-person.js';
import { client, project } from './assistant-fixtures.js';
import { index, workspaces } from './board-fixtures.js';

async function choose(principalId: string, machineId: string): Promise<void> {
  const settings = principalObject(env.USER_SETTINGS, principalId);
  const { revision, onboardingComplete, profile, git, defaults } = await settings.get('test');
  expect(await settings.update('test', { expectedRevision: revision, onboardingComplete, profile, git, defaults: { ...defaults, machineId } })).toMatchObject({ status: 'ok' });
}
const acting = (principalId: string): ActingPerson => ({ principalId, via: null, deviceId: null, turnId: 'turn', system: principalId === SYSTEM_ACTOR });

it('is the acting person’s, then the other holders’, and never the first Owner’s for an automation or for people who chose none', async () => {
  const [maya, sam] = [await client(), await client()];
  const { projectId } = await project(maya.principalId);
  await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const id = await workspaces(projectId, ['oven']);
  await choose(env.ACCOUNT_ID, 'owners-machine');
  await index().claimHandle({ workspaceId: id('oven'), principalId: sam.principalId, via: 'claim' });
  expect(await defaultMachines(env, id('oven'), acting(maya.principalId))).toEqual([]);
  expect(await defaultMachines(env, id('oven'), acting(SYSTEM_ACTOR))).toEqual([]);

  await choose(sam.principalId, 'sams-machine');
  await choose(maya.principalId, 'mayas-machine');
  expect(await defaultMachines(env, id('oven'), acting(maya.principalId))).toEqual(['mayas-machine', 'sams-machine']);
  expect(await defaultMachines(env, id('oven'), acting(env.ACCOUNT_ID))).toEqual(['owners-machine', 'sams-machine']);
  expect(await defaultMachines(env, id('oven'), acting(SYSTEM_ACTOR))).toEqual([]);
});
