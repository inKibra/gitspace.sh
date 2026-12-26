// Machines that wait for whoever manages them: an Owner or Admin for the team's, each person for their own. A cloud
// machine whose image change stopped partway takes no work; one that failed its last update keeps running the old release.
import { cloudImageOperationActive, cloudImageOperationCancellable } from '@gitspace/protocol/cloud-image';
import { accountObject } from '../account-objects.js';
import type { NeedRow, NeedsSource } from './reader.js';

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
    });
  },
};
