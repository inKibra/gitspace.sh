import { env, runInDurableObject } from 'cloudflare:test';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';

/** A paired computer as the fleet catalog holds it; `owner`: whose own computer it is, null for a team machine. */
export function computer(id: string, owner: string | null = null): FleetMachineDefinition {
  return {
    id, label: id, kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: `/tunnel/${id}/rpc`, notes: '', lifecycleRevision: 1, operationId: null, error: null,
    ...(owner === null ? {} : { owner }),
  };
}

/** Lists enrolled machines in the fleet catalog, as pairing does: a machine it doesn't hold is refused everything. */
export async function listComputers(ids: readonly string[], owner: string | null = null): Promise<void> {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  for (const id of ids) await catalog.putMachine(computer(id, owner));
}

/** Lists a workspace among those a team machine has work from, as attaching it does: its key reaches no other project. */
export async function giveWork(machineId: string, projectId: string, workspaceId = projectId): Promise<void> {
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).attachMachineWorkspace(machineId, { projectId, workspaceId });
}

/** Records that someone asked a team machine to launch a release, as forwarding `deployment.launch` does. */
export async function askLaunch(machineId: string, release: string | null = null): Promise<void> {
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).beginMachineTask(machineId, { kind: 'launch', projectId: null, ref: crypto.randomUUID() }, release);
}

/** Sends `machineId` a lifecycle run for `principalId`, whose secrets it uses while the run, claimed here by the machine,
 * is active. Runs sent for several people are one run here. */
export async function sendRun(machineId: string, place: { projectId: string; workspaceId: string }, principalId: string): Promise<void> {
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.workspaceId}`);
  await space.runtimeSnapshot(place);
  await runInDurableObject(space, (_instance, state) => {
    const attemptId = crypto.randomUUID();
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, ...place, machineId, attachmentId: 'attachment', generation: 1, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: attemptId, attemptId,
      principal: { principalId, git: null }, tool: 'lifecycle', args: { runId: 'sent-run', phase: 'machine/prepare' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe',
    });
    state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
  });
  await space.mutateLifecycleState(place, { op: 'claim', runId: 'sent-run', phase: 'machine/prepare', profile: 'base', executionHashes: [], generation: null, rerun: false }, { machineId, actorId: machineId, kind: 'machine', lifecycleControl: false });
}
