// The account's side of logins that a person lets single projects use on their own computer (`machine-logins.ts` in
// `protocol`). A project gets one only while the computer is that person's and nobody else, person or bot, is in the
// project: what a teammate commits runs as the person's own agent, so the two can't be told apart on the computer.
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { MACHINE_LOGIN_NAMES, type MachineLoginUse } from '@gitspace/protocol/machine-logins';
import { accountObject } from './account-objects.js';
import { notifyMachines } from './machine-notices.js';
import { appendAuditBestEffort } from './turn-starters.js';

/** The ones of `projectIds` that somebody besides `principalId` is in. Owners are in every project. */
export async function sharedProjects(env: Env, userId: string, principalId: string, projectIds: readonly string[]): Promise<ReadonlySet<string>> {
  const [people, roles] = await Promise.all([accountObject(env.CREDENTIALS, userId).teamPeople(), accountObject(env.USER_PROJECTS, userId).rolesInProjects(projectIds)]);
  if (people.some((person) => person.principalId !== principalId && person.status === 'active' && person.accountRole === 'owner')) return new Set(projectIds);
  return new Set(roles.filter((role) => role.principalId !== principalId).map((role) => role.projectId));
}

/** Ends every use of a login that is no longer allowed: the computer changed hands, or somebody joined the project. It
 * doesn't come back by itself. A machine's own read of its settings runs it first. */
export async function settleMachineLogins(env: Env, userId: string): Promise<void> {
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  for (const { machineId, label, owner, logins } of await catalog.machineLoginUses()) {
    const shared = owner === null ? null : await sharedProjects(env, userId, owner, [...new Set(logins.map(({ projectId }) => projectId))]);
    const over = logins.filter(({ projectId }) => shared === null || shared.has(projectId));
    for (const use of over) await endMachineLogin(env, userId, { machineId, label, use, actor: SYSTEM_ACTOR, why: shared === null ? 'the computer is no longer that person’s' : 'somebody else is in the project' });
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
