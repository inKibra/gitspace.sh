// What people set for the commands on a machine: its command sandbox, the logins of its computer that projects use there,
// and whose computer it is. The procedure policy has checked Owners' and Admins' calls; who may let a login in is checked
// here (`loginDecision`), and it takes their passkey (`machine-login.allow`).
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { commandSandboxLabel } from '@gitspace/protocol/deployment';
import { MACHINE_LOGIN_NAMES, type LoginDecider } from '@gitspace/protocol/machine-logins';
import {
  endEarlierProgramsContract, machineOwnerChangeContract, readMachineCommandSettingsContract, setMachineLoginContract, setMachineOwnerContract, updateMachineCommandSandboxContract,
} from '@gitspace/protocol/rpc-contract';
import { seesMachine } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { AuditConfirmation } from './audit-batch.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import { ownComputerRefusal } from './machine-access.js';
import { endMachineLogin, loginDecision, sharedProjects } from './machine-logins.js';
import { notifyMachines } from './machine-notices.js';
import type { ProjectViewer } from './project-authority.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function machineCommandProcedures(env: Env, userId: string, viewer: ProjectViewer, through: { via: string | null; viaDevice: string | null }, confirmation: AuditConfirmation | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const projectIndex = accountObject(env.USER_PROJECTS, userId);
  const machineOf = async (machineId: string) => {
    const machine = await catalog.getMachine(machineId);
    if (!machine || !seesMachine(viewer, machine.owner)) throw new Error('Machine does not exist');
    return machine;
  };
  /** The settings as the viewer may read them: which logins the computer has and which project uses which is for whoever
   * decides on them. */
  const settings = async (machineId: string) => {
    const machine = await machineOf(machineId);
    const { commandSandbox, logins } = await catalog.machineCommands(machineId);
    const { by, because } = await loginDecision(env, userId, machine);
    // Why nobody may is an Owner's to change.
    if (by !== viewer.principalId) return { commandSandbox, decider: because !== null && viewer.accountRole === 'owner' ? because : 'no', found: [], logins: [], projects: [] };
    const [{ logins: found }, listed] = await Promise.all([accountObject(env.TENANT_RELEASES, userId).machineFoundLogins(machineId), projectIndex.visibleProjects(viewer, 'active')]);
    const shared = await sharedProjects(env, userId, viewer.principalId, listed.map(({ id }) => id));
    const decider: LoginDecider = because ?? 'you';
    return { commandSandbox, decider, found, logins, projects: listed.map(({ id, name }) => ({ projectId: id, name, alone: !shared.has(id) })) };
  };

  const commandSettings = server.implement(readMachineCommandSettingsContract).handler(async ({ input, errors }) => {
    try { return ok(await settings(input.machineId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read machine command settings', message: message(error) })); }
  });
  const updateCommandSandbox = server.implement(updateMachineCommandSandboxContract).handler(async ({ input, errors }) => {
    try {
      await catalog.setMachineCommands(input.machineId, { commandSandbox: input.commandSandbox });
      await notifyMachines(env, [input.machineId], ['settings']);
      return ok(await settings(input.machineId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'update machine command sandbox', message: message(error) })); }
  });
  const endEarlierPrograms = server.implement(endEarlierProgramsContract).handler(async ({ input, errors }) => {
    try {
      await catalog.setMachineCommands(input.machineId, { endEarlierAt: new Date().toISOString() });
      await notifyMachines(env, [input.machineId], ['settings']);
      return ok(await settings(input.machineId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'end earlier programs', message: message(error) })); }
  });

  const setLogin = server.implement(setMachineLoginContract).handler(async ({ input, errors }) => {
    try {
      const { machineId, projectId, login, allowed, mine } = input;
      const machine = await machineOf(machineId), use = { projectId, login }, name = MACHINE_LOGIN_NAMES[login];
      const { by, because } = await loginDecision(env, userId, machine);
      if (by !== viewer.principalId) throw new Error(machine.kind !== 'physical' ? `${machine.label} is a cloud machine, which holds no login of yours`
        : by !== null ? machine.owner === undefined ? `Only the team’s Owner lets projects use the logins of ${machine.label}` : `Only the person whose computer ${machine.label} is lets projects use its logins`
        : because === 'several-owners' ? `${machine.label} is the team’s machine, and the team has several Owners. A login can be let into a project there only while there is one, or on somebody’s own computer.`
        : `Somebody else connected ${machine.label}, so its logins may be theirs. They can let one in once the computer is given to them.`);
      if (!allowed) {
        await endMachineLogin(env, userId, { machineId, label: machine.label, use, actor: viewer.principalId, by: through });
        return ok(await settings(machineId));
      }
      if (because !== null && !mine) throw new Error(`GitSpace doesn’t know who connected ${machine.label}, so its logins may be somebody else’s. Say that you set it up and that they are yours to let one in.`);
      if ((await projectIndex.projectAccess(viewer, projectId)).status !== 'member') throw new Error('You are not in this project');
      if ((await sharedProjects(env, userId, viewer.principalId, [projectId])).has(projectId)) throw new Error('Somebody else is in this project, and what they commit runs as your own agent. Add a project secret and use it in an approved script.');
      const found = await accountObject(env.TENANT_RELEASES, userId).machineFoundLogins(machineId);
      if (found.sandbox !== 'full') throw new Error(`Projects can use a login only while the command sandbox of ${machine.label} is Full. It says “${commandSandboxLabel(found.sandbox, machine.owner === undefined)}” now.`);
      if (!found.logins.includes(login)) throw new Error(`GitSpace found no ${name} login on ${machine.label}`);
      if (because !== null) await catalog.setMachineCommands(machineId, { loginsClaimedBy: viewer.principalId });
      if (await catalog.setMachineLogin(machineId, use, true) || because !== null) {
        await appendAuditBestEffort(env, { actor: viewer.principalId, action: 'machine-login.allow', subject: null, projectId, detail: { login: name, machine: machine.label, machineId, ...because === null ? {} : { mine: 'yes' } }, ...(confirmation ?? through) });
        await notifyMachines(env, [machineId], ['settings']);
      }
      return ok(await settings(machineId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'let a project use a login', message: message(error) })); }
  });

  const principals = async () => {
    const view = await deviceAuthority(env).current();
    if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    return view.registry?.principals ?? [];
  };
  const setOwner = server.implement(setMachineOwnerContract).handler(async ({ input, errors }) => {
    try {
      if (input.owner !== null) {
        const principal = (await principals()).find((item) => item.principalId === input.owner);
        if (!principal || (principal.kind !== 'person' && principal.kind !== 'bot') || (principal.status ?? 'active') !== 'active') throw new Error('A machine is given to an active person or bot of the team');
      }
      const before = await catalog.getMachine(input.machineId), machine = await catalog.setMachineOwner(input.machineId, input.owner);
      // Whoever has it now decides anew, the same person too.
      if (before?.owner !== machine.owner) {
        const { logins } = await catalog.setMachineCommands(machine.id, { loginsClaimedBy: undefined });
        for (const use of logins) await endMachineLogin(env, userId, { machineId: machine.id, label: machine.label, use, actor: viewer.principalId, why: 'the computer changed hands', by: through });
      }
      // It uses its new owner's SSH key and profile from here on.
      await notifyMachines(env, [input.machineId], ['settings']);
      return ok(machine);
    } catch (error) { return err(errors.OperationFailed({ operation: 'give machine', message: message(error) })); }
  });
  const ownerChange = server.implement(machineOwnerChangeContract).handler(async ({ input, errors }) => {
    try {
      const machine = await machineOf(input.machineId), { owner } = input;
      if (owner === null) return ok({ stops: [] });
      const refused = (await Promise.all((await catalog.machineWorkspaces(machine.id)).map(async (place) => await ownComputerRefusal(env, { label: machine.label, owner }, place, null) === null ? [] : [place]))).flat();
      const names = await Promise.all(refused.map(({ projectId, workspaceId }) => accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).getWorkspace(workspaceId)));
      return ok({ stops: refused.map((place, index) => ({ ...place, name: names[index]?.name ?? place.workspaceId })) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read what giving the machine changes', message: message(error) })); }
  });
  return { commandSettings, updateCommandSandbox, setLogin, endEarlierPrograms, setOwner, ownerChange };
}
