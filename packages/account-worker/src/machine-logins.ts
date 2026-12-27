// The account's side of logins that a project may use on a computer (`machine-logins.ts` in `protocol`). A project gets
// one only while one person may decide on the computer's logins and nobody else, person or bot, is in the project: what a
// teammate commits runs as that person's own agent, so the two can't be told apart on the computer.
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { MACHINE_LOGIN_NAMES, type LoginDecider, type MachineLoginUse } from '@gitspace/protocol/machine-logins';
import { accountObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import { notifyMachines } from './machine-notices.js';
import { appendAuditBestEffort } from './turn-starters.js';

/** The ones of `projectIds` that somebody besides `principalId` is in. Owners are in every project. */
export async function sharedProjects(env: Env, userId: string, principalId: string, projectIds: readonly string[]): Promise<ReadonlySet<string>> {
  const [people, roles] = await Promise.all([accountObject(env.CREDENTIALS, userId).teamPeople(), accountObject(env.USER_PROJECTS, userId).rolesInProjects(projectIds)]);
  if (people.some((person) => person.principalId !== principalId && person.status === 'active' && person.accountRole === 'owner')) return new Set(projectIds);
  return new Set(roles.filter((role) => role.principalId !== principalId).map((role) => role.projectId));
}

/** Who may let the logins of `machine`'s computer into projects, or why nobody may (`LoginDecider`). With
 * `connection-unknown`, `by` may once they say that the logins are theirs. */
export async function loginDecision(env: Env, userId: string, machine: Pick<FleetMachineDefinition, 'id' | 'kind' | 'owner'>): Promise<{ by: string; because: 'connection-unknown' | null } | { by: null; because: Exclude<LoginDecider, 'you' | 'connection-unknown'> }> {
  if (machine.kind !== 'physical') return { by: null, because: 'no' };
  if (machine.owner !== undefined) return { by: machine.owner, because: null };
  const [people, view] = await Promise.all([accountObject(env.CREDENTIALS, userId).teamPeople(), deviceAuthority(env).current()]);
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const [owner, ...others] = people.filter((person) => person.status === 'active' && person.accountRole === 'owner');
  if (!owner || others.length) return { by: null, because: 'several-owners' };
  const connectedBy = view.machineConnectedBy(machine.id, Date.now());
  if (connectedBy !== null) return connectedBy === owner.principalId ? { by: owner.principalId, because: null } : { by: null, because: 'connected-by-other' };
  const { loginsClaimedBy } = await accountObject(env.FLEET_CATALOG, userId).machineCommands(machine.id);
  return { by: owner.principalId, because: loginsClaimedBy === owner.principalId ? null : 'connection-unknown' };
}

/** Ends every use of a login that is no longer allowed: somebody joined the project or became an Owner, or nobody may
 * decide on the computer's logins any more. What the Owner said about them (`loginsClaimedBy`) goes once they aren't who
 * decides. Neither comes back by itself. A machine's own read of its settings runs it first. */
export async function settleMachineLogins(env: Env, userId: string): Promise<void> {
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  for (const { machine, logins, loginsClaimedBy } of await catalog.machineLoginUses()) {
    const decision = await loginDecision(env, userId, machine), by = decision.because === null ? decision.by : null;
    if (loginsClaimedBy !== undefined && decision.by !== loginsClaimedBy) await catalog.setMachineCommands(machine.id, { loginsClaimedBy: undefined });
    const shared = by === null ? null : await sharedProjects(env, userId, by, [...new Set(logins.map(({ projectId }) => projectId))]);
    const over = logins.filter(({ projectId }) => shared === null || shared.has(projectId));
    for (const use of over) await endMachineLogin(env, userId, { machineId: machine.id, label: machine.label, use, actor: SYSTEM_ACTOR, why: shared === null ? 'nobody may decide on the computer’s logins now' : 'somebody else is in the project' });
  }
}

/** `settleMachineLogins` after somebody joined a project or became an Owner. That has happened whatever this answers; the
 * machine's next read ends what this could not. */
export async function endSharedLogins(env: Env, userId: string): Promise<void> {
  await settleMachineLogins(env, userId).catch((error: unknown) => console.error(JSON.stringify({ event: 'machine_logins_unsettled', message: error instanceof Error ? error.message : String(error) })));
}

/** Ends one use of a login and tells the machine, which ends what runs with it. `by`: the client a person asked through. */
export async function endMachineLogin(env: Env, userId: string, { machineId, label, use, actor, why, by }: { machineId: string; label: string; use: MachineLoginUse; actor: string; why?: string; by?: { via: string | null; viaDevice: string | null } }): Promise<void> {
  if (!await accountObject(env.FLEET_CATALOG, userId).setMachineLogin(machineId, use, false)) return;
  await notifyMachines(env, [machineId], ['settings']);
  await appendAuditBestEffort(env, { actor, action: 'machine-login.end', subject: null, projectId: use.projectId, detail: { login: MACHINE_LOGIN_NAMES[use.login], machine: label, machineId, ...(why === undefined ? {} : { why }) }, ...by });
}
