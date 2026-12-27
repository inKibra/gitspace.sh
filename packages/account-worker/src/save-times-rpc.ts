import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { listWorkspaceSavesContract, readWorkspaceSavesContract } from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';

/** How long saving takes: every workspace `viewer` sees, and one workspace's last saves by step. */
export function saveTimesProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const list = server.implement(listWorkspaceSavesContract).handler(async ({ errors }) => {
    try {
      const [speeds, locations] = await Promise.all([accountObject(env.ACCOUNT_STATE, 'account').listSaveSpeeds(), acrossRelease(() => index.visibleWorkspaceLocations(viewer))]);
      const seen = new Set(locations.map(location => location.workspaceId));
      return ok(speeds.filter(speed => seen.has(speed.workspaceId)).sort((a, b) => b.medianMs - a.medianMs));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read save times', message: error instanceof Error ? error.message : String(error) })); }
  });
  const read = server.implement(readWorkspaceSavesContract).handler(async ({ input, errors }) => {
    try {
      if (!await index.locateWorkspace(input.workspaceId, viewer)) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return ok(await accountObject(env.SPACE_AUTHORITY, `${userId}:${input.workspaceId}`).runtimeSaveTimes());
    } catch (error) { return err(errors.OperationFailed({ operation: 'read a workspace\'s save times', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { list, read };
}
