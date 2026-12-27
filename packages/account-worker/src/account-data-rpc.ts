// A workspace's data as people see it (`workspace-data.ts`): its page reads it, and whoever drives puts a value back. The
// procedure policy has checked membership, and the handle for putting back.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { listWorkspaceDataContract, putBackWorkspaceDataContract } from '@gitspace/protocol/rpc-contract';
import { WorkspaceDataViewSchema, type WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import type { SpaceAuthorityDO } from './space-authority.js';

export function workspaceDataProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  /** What `read` answers from the object of a workspace the caller sees; null for any other. */
  const located = async (workspaceId: string, read: (space: DurableObjectStub<SpaceAuthorityDO>, projectId: string) => Promise<string>): Promise<WorkspaceDataView | null> => {
    const projectId = await accountObject(env.USER_PROJECTS, userId).locateWorkspace(workspaceId, viewer);
    if (projectId === null) return null;
    return WorkspaceDataViewSchema.parse(JSON.parse(await read(accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`), projectId)));
  };
  const list = server.implement(listWorkspaceDataContract).handler(async ({ input: { workspaceId }, errors }) => {
    try {
      const view = await located(workspaceId, (space, projectId) => space.workspaceData({ projectId, workspaceId }));
      return view === null ? err(errors.WorkspaceNotFound({ workspaceId })) : ok(view);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read the data', message: error instanceof Error ? error.message : String(error) })); }
  });
  const putBack = server.implement(putBackWorkspaceDataContract).handler(async ({ input: { workspaceId, name, revision }, errors }) => {
    try {
      const person = (await accountObject(env.CREDENTIALS, userId).teamPeople()).find(({ principalId }) => principalId === viewer.principalId);
      const by = { principalId: viewer.principalId, name: person?.displayName ?? person?.email ?? viewer.principalId };
      const view = await located(workspaceId, (space, projectId) => space.workspaceDataPutBack({ projectId, workspaceId }, name, revision, by));
      return view === null ? err(errors.WorkspaceNotFound({ workspaceId })) : ok(view);
    } catch (error) { return err(errors.OperationFailed({ operation: `put ${name} back`, message: error instanceof Error ? error.message : String(error) })); }
  });
  return { list, putBack };
}
