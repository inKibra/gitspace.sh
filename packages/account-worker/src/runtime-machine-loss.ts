import { accountObject } from './account-objects.js';
import type { RuntimeAttachment } from '@gitspace/protocol-runtime';
import type { MachineWorkspace } from './fleet-catalog.js';

export type MachineLossReason = 'machine-destroyed' | 'machine-revoked';
/** Workspaces visited at once: each visit may start that workspace's object, and the caller waits on the slowest. */
const MACHINE_WORKSPACE_CONCURRENCY = 4;

/** `visit`'s result for each of `items`, in order, `MACHINE_WORKSPACE_CONCURRENCY` visits at a time. Rejects with the
 * first visit that rejects. */
export async function visitBounded<Item, Result>(items: readonly Item[], visit: (item: Item) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) results[index] = await visit(items[index]!);
  };
  await Promise.all(Array.from({ length: Math.min(MACHINE_WORKSPACE_CONCURRENCY, items.length) }, worker));
  return results;
}

/** The workspaces of `workspaces` whose release failed, once every one was tried (`visitBounded`). Each release ends
 * the lifecycle runs the machine holds in that workspace, then detaches it there, which also takes the workspace out
 * of the fleet catalog's index of the machine. A workspace that fails keeps its index row, so a retry visits it again.
 * Idempotent. */
export async function releaseMachineInWorkspaces(env: Env, userId: string, workspaces: readonly MachineWorkspace[], machineId: string, reason: MachineLossReason): Promise<MachineWorkspace[]> {
  const outcomes = await visitBounded(workspaces, async (workspace): Promise<MachineWorkspace | null> => {
    try {
      const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.workspaceId}`);
      await authority.releaseLostLifecycleClaims(workspace, { machineId, reason });
      await authority.runtimeRemoveMachine(machineId);
      return null;
    } catch (error) {
      console.error(JSON.stringify({ event: 'machine_release_failed', workspaceId: workspace.workspaceId, machineId, message: error instanceof Error ? error.message : String(error) }));
      return workspace;
    }
  });
  return outcomes.flatMap((workspace) => workspace ? [workspace] : []);
}

/**
 * Before a machine's credentials are removed, it is released in each workspace the fleet catalog indexes it in
 * (`FleetCatalogDO.machineWorkspaces`, written before any attachment is): its lifecycle runs there end and its
 * attachments are detached. No other workspace is visited on the way. Once all are released, the catalog sweeps every
 * workspace of the account once from its alarm (`FleetCatalogDO.sweepLostMachine`), for lifecycle runs the machine
 * claimed without an attachment and attachments written while this ran. Throws naming the workspaces that still hold
 * the machine; a retry visits only those.
 */
export async function releaseMachineAttachments(env: Env, userId: string, machineId: string, reason: MachineLossReason): Promise<void> {
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const failed = await releaseMachineInWorkspaces(env, userId, await catalog.machineWorkspaces(machineId), machineId, reason);
  if (failed.length > 0) {
    throw new Error(`Machine ${machineId} is still attached in ${failed.length === 1 ? 'workspace' : 'workspaces'} ${failed.map((workspace) => workspace.workspaceId).join(', ')}: releasing it there failed. Try again; workspaces already released are not visited again.`);
  }
  await catalog.sweepLostMachine(machineId, reason);
}

/** Every attachment record of the machine in `workspaces` (the fleet catalog's `machineWorkspaces` of it), read
 * without starting any runtime (`visitBounded`). */
export async function listMachineAttachments(env: Env, userId: string, workspaces: readonly MachineWorkspace[], machineId: string): Promise<RuntimeAttachment[]> {
  const attachments = await visitBounded(workspaces, (workspace) => accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.workspaceId}`).runtimeMachineAttachments(machineId));
  return attachments.flat();
}
