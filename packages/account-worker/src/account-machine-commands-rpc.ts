// What people set for the commands on a machine, its command sandbox, and whose computer it is; and for the commands of a
// project's workspaces on every machine. The procedure policy has checked who may change each.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  endEarlierProgramsContract, machineOwnerChangeContract, readMachineCommandSettingsContract, readProjectCommandSettingsContract, setMachineOwnerContract, setProjectOwnSandboxesContract, updateMachineCommandSandboxContract,
} from '@gitspace/protocol/rpc-contract';
import { seesMachine } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import { ownComputerRefusal } from './machine-access.js';
import { notifyMachines } from './machine-notices.js';
import type { ProjectViewer } from './project-authority.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function projectCommandProcedures(env: Env, userId: string) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const settings = server.implement(readProjectCommandSettingsContract).handler(async ({ input, errors }) => {
    try { return ok({ ownSandboxes: (await catalog.projectCommands(input.projectId)).ownSandboxes === true }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read project command settings', message: message(error) })); }
  });
  const setOwnSandboxes = server.implement(setProjectOwnSandboxesContract).handler(async ({ input, errors }) => {
    try {
      const { ownSandboxes } = await catalog.setProjectCommands(input.projectId, { ownSandboxes: input.allowed });
      await notifyMachines(env, await catalog.projectMachines(input.projectId), ['settings']);
      return ok({ ownSandboxes: ownSandboxes === true });
    } catch (error) { return err(errors.OperationFailed({ operation: 'change whether programs may set up a sandbox of their own', message: message(error) })); }
  });
  return { settings, setOwnSandboxes };
}

export function machineCommandProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const machineOf = async (machineId: string) => {
    const machine = await catalog.getMachine(machineId);
    if (!machine || !seesMachine(viewer, machine.owner)) throw new Error('Machine does not exist');
    return machine;
  };
  const settings = async (machineId: string) => {
    await machineOf(machineId);
    const { commandSandbox } = await catalog.machineCommands(machineId);
    return { commandSandbox };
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
      const machine = await catalog.setMachineOwner(input.machineId, input.owner);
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
  return { commandSettings, updateCommandSandbox, endEarlierPrograms, setOwner, ownerChange };
}
