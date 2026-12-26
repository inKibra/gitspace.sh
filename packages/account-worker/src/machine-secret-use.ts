// Whether a machine may ask for the secrets it names, as the person it names. A machine says itself whom it uses secrets
// as, so the cloud looks for its own record of that: the lifecycle run it sent the machine for that person, while it
// runs, or the person's or team's plugin connection that uses those secrets there. Each secret's rule then decides for
// the person, and for the owner of a person's own computer (`deliverSecrets`).
import type { McpConnection } from '@gitspace/protocol/mcp-contract';
import { isLifecycleRunActive } from '@gitspace/protocol-environment';
import { accountObject, principalObject } from './account-objects.js';
import type { AdmittedMachine } from './machine-access.js';
import { connectionGrant, type ConnectionGrants } from './project-authority.js';
import { onEitherRelease } from './release-worker.js';
import { hasWork, noWork } from './team-machine-access.js';

/** One request for values. `workspaceId`: null for the project's own space. `principalId`: whom the machine named; none
 * for the setup a machine runs by itself. `team`: whether it says the connection is the team's; machines from before it
 * was sent say nothing. */
export interface MachineSecretUse {
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly channel: 'script' | 'connection';
  readonly principalId: string | undefined;
  readonly team: boolean | undefined;
  readonly names: readonly string[];
}

/** The project secrets a connection's bindings use. */
function boundSecrets({ transport }: McpConnection): string[] {
  const bindings = transport.type === 'stdio' ? transport.environment : transport.type === 'composio' ? [] : transport.headers;
  return bindings.flatMap((binding) => binding.secret.source === 'project' ? [binding.secret.name] : []);
}

/** Whether a connection turned on here, in the store of whom the machine named, runs on this machine and uses every
 * secret asked for. One pinned to the machine runs there for workspaces it has no checkout of. */
async function connectionUses(env: Env, machine: AdmittedMachine, use: MachineSecretUse): Promise<boolean> {
  const principalId = use.principalId ?? env.ACCOUNT_ID;
  const store = principalObject(env.USER_MCP_CONNECTIONS, principalId);
  const project = () => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${use.projectId}`);
  const [own, team, grants] = await Promise.all([
    store.list(principalId, 'personal'),
    principalId === env.ACCOUNT_ID ? store.list(principalId, 'team') : [],
    onEitherRelease<ConnectionGrants>(() => project().connectionGrants([principalId]), async () => ({ project: await project().listMcpGrants(), own: [] })),
  ]);
  const here = hasWork(machine, use.projectId, use.workspaceId ?? use.projectId);
  return [...own, ...team].some((connection) => {
    const grant = connectionGrant(grants, connection);
    if (!connection.enabled || !grant?.enabled || !(use.workspaceId === null ? grant.projectSpaceEnabled : grant.workspacesEnabled) || (use.team !== undefined && use.team !== (connection.scope === 'team'))) return false;
    if (connection.target.kind === 'machine' ? connection.target.machineId !== machine.id : machine.owner === null && !here) return false;
    const bound = boundSecrets(connection);
    return use.names.every((name) => bound.includes(name));
  });
}

/** Why `machine` may not ask for `use`, or null. */
export async function machineSecretRefusal(env: Env, machine: AdmittedMachine, use: MachineSecretUse): Promise<string | null> {
  // A plugin with no project secret asks for none.
  if (use.names.length === 0) return null;
  if (use.channel === 'connection') {
    return await connectionUses(env, machine, use) ? null : `No plugin connection that runs on ${machine.label} here uses ${use.names.join(', ')} as the person it named.`;
  }
  const workspaceId = use.workspaceId ?? use.projectId;
  if (machine.owner === null && !hasWork(machine, use.projectId, workspaceId)) return noWork(machine, 'workspace');
  const { principalId } = use;
  if (principalId !== undefined && principalId === machine.owner?.principalId) return null;
  const space = () => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`);
  const runsHere = async () => (await space().getLifecycleState({ projectId: use.projectId, workspaceId })).runs.some((run) => run.machineId === machine.id && isLifecycleRunActive(run));
  if (principalId === undefined) {
    // Setup a machine runs by itself names no one: its run is claimed in the workspace before its secrets are asked for.
    if (machine.owner !== null || await runsHere()) return null;
    return `${machine.label} runs no setup or script here now, so it gets no secrets.`;
  }
  const sent = await onEitherRelease<boolean>(() => space().runtimeRunsFor({ projectId: use.projectId, workspaceId, machineId: machine.id, principalId }), runsHere);
  return sent ? null : `${machine.label} runs nothing here now that GitSpace sent it for the person it named, so it gets none of their secrets.`;
}
