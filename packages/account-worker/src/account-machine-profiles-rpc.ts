// The team's machine profile library (environment map §4e). The procedure policy has checked the caller: everyone in
// the account reads it, and Owners and Admins (`account.resources`) create, version and remove profiles. The RPC
// layer writes the audit rows.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { listMachineProfilesContract, removeMachineProfileContract, saveMachineProfileContract } from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function machineProfileCloudProcedures(env: Env, userId: string, principalId: string) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const list = server.implement(listMachineProfilesContract).handler(async ({ errors }) => {
    try { return ok(await catalog.machineProfiles()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list machine profiles', message: message(error) })); }
  });
  const save = server.implement(saveMachineProfileContract).handler(async ({ input, errors }) => {
    try {
      await catalog.saveMachineProfile(input, principalId);
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'save machine profile', message: message(error) })); }
  });
  const remove = server.implement(removeMachineProfileContract).handler(async ({ input, errors }) => {
    try {
      if (!await catalog.removeMachineProfile(input.id)) throw new Error(`No machine profile is named ${input.id}`);
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'remove machine profile', message: message(error) })); }
  });
  return { list, save, remove };
}
