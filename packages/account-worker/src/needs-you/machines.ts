// Machines that wait for whoever manages them: an Owner or Admin for the team's, each person for their own. A cloud
// machine whose image change stopped partway takes no work; one that failed its last update keeps running the old
// release; one that has work nowhere else can't be stopped, which waits for who holds the workspace.
import { cloudImageOperationActive, cloudImageOperationCancellable } from '@gitspace/protocol/cloud-image';
import { accountObject } from '../account-objects.js';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import type { NeedRow, NeedsReader, NeedsSource } from './reader.js';

/** A cloud machine nobody uses that keeps running, because work is only on its disk: to who holds the workspace it is of,
 * or to the Owners and Admins when nobody does. */
async function keptAwake(reader: NeedsReader, machines: readonly FleetMachineDefinition[]): Promise<NeedRow[]> {
  const { env, userId, viewer, staff } = reader;
  const awake = await accountObject(env.FLEET_CATALOG, userId).machinesKeptAwake();
  if (awake.length === 0) return [];
  const workspaces = await accountObject(env.USER_PROJECTS, userId).namedWorkspaces(awake.flatMap(({ work }) => work.map(({ workspaceId }) => workspaceId)));
  return awake.flatMap(({ machineId, since, work }) => work.flatMap(({ projectId, workspaceId, what }): NeedRow[] => {
    const label = machines.find(({ id }) => id === machineId)?.label, workspace = workspaces.find(({ id }) => id === workspaceId);
    if (label === undefined || !(workspace?.holders.length ? workspace.holders.includes(viewer.principalId) : staff)) return [];
    const row = {
      id: `awake:${machineId}:${workspaceId}`, page: reader.pageOf('machines'), item: machineId, since: new Date(since).toISOString(), title: `${label} can’t go to sleep`, note: `${workspace?.name ?? 'A deleted workspace'}: ${what}`,
    };
    const destroy = { label: 'Destroy the machine…', does: 'destroy' }, costs = 'This work is nowhere else, so the machine keeps running and costs money.';
    if (!workspace) return [{ ...row, text: `${costs} Its workspace is gone. Destroy the machine if nobody needs it.`, action: destroy }];
    return [{
      ...row, projectIds: [projectId], workspace: { projectId, workspaceId },
      text: `${costs} ${workspace.archived ? `Restore ${workspace.name}, attach ${label} to it` : `Attach ${label} to ${workspace.name}`} and commit it or delete it there, or ${staff ? 'destroy the machine and lose it' : 'ask an Owner or Admin to destroy the machine and lose it'}.`,
      action: { label: 'Open the workspace', does: 'workspace' }, more: staff ? destroy : null,
    }];
  }));
}

export const machineNeeds: NeedsSource = {
  part: 'machines',
  async read(reader) {
    const { env, userId, viewer, staff } = reader;
    const catalog = accountObject(env.FLEET_CATALOG, userId);
    const [machines, images] = await Promise.all([catalog.listMachines(), catalog.listCloudImages()]);
    const theirs = machines.filter(({ owner }) => owner === undefined ? staff : owner === viewer.principalId);
    const online = theirs.filter(({ state }) => state === 'online').map(({ id }) => id);
    const failed = online.length === 0 ? [] : await accountObject(env.TENANT_RELEASES, userId).failedUpdates(online);
    return theirs.flatMap(({ id, label, owner }): NeedRow[] => {
      const image = images.find(({ machineId }) => machineId === id), update = failed.find(({ machineId }) => machineId === id);
      const row = { page: reader.pageOf('machines', owner ?? null), item: id };
      if (image?.operation?.error && cloudImageOperationActive(image)) return [{
        ...row, id: `image:${image.operation.id}`, since: new Date(image.operation.updatedAt).toISOString(), title: `${label} is blocked`, text: 'Its image change stopped partway, so no new work can start there.',
        action: { label: 'Continue the change…', does: 'continue' }, more: cloudImageOperationCancellable(image) ? { label: 'Go back to the old image…', does: 'back' } : { label: 'Use another image…', does: 'other' },
      }];
      return update === undefined ? [] : [{
        ...row, id: `update:${id}:${update.release}`, title: `${label} couldn’t update GitSpace`, text: `It failed to change to ${update.release} and keeps running what it has.`, note: update.error,
        action: { label: 'See what to do', does: 'read' },
      }];
    }).concat(await keptAwake(reader, machines));
  },
};
