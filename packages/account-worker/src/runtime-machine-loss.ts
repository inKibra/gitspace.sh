import { accountObject } from './account-objects.js';
import type { RuntimeAttachment } from '@gitspace/protocol-runtime';

/**
 * Before a machine's credentials are removed, its attachments in every workspace are detached and every lifecycle
 * claim it holds is released. Idempotent. One unreachable workspace never blocks the removal.
 */
export async function releaseMachineAttachments(env: Env, userId: string, machineId: string, reason: 'machine-destroyed' | 'machine-revoked'): Promise<void> {
  for (const space of await accountObject(env.FLEET_CATALOG, userId).listSpaces()) {
    try {
      const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${space.spaceId}`);
      await authority.runtimeRemoveMachine(machineId);
      await authority.releaseLostLifecycleClaims({ projectId: space.projectId, workspaceId: space.spaceId }, { machineId, reason });
    } catch (error) {
      console.error('Machine attachment release failed for a workspace', { spaceId: space.spaceId, machineId, error });
    }
  }
}

/** Every attachment record of the machine across the account's workspaces, read without starting any runtime. */
export async function listMachineAttachments(env: Env, userId: string, machineId: string): Promise<RuntimeAttachment[]> {
  const attachments: RuntimeAttachment[] = [];
  for (const space of await accountObject(env.FLEET_CATALOG, userId).listSpaces()) {
    attachments.push(...await accountObject(env.SPACE_AUTHORITY, `${userId}:${space.spaceId}`).runtimeMachineAttachments(machineId));
  }
  return attachments;
}
