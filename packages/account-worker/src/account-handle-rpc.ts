// The workspace handle (TEAMS-DESIGN §6, Teams step 5): who drives each workspace's agent. Holders live in the
// project index (`workspace_handles`), which also puts them on the directory's status rows. The procedure policy has
// checked each call's project action; the handlers apply the rules that depend on the holders (`whyHandle`). The
// audit log records each claim and release from the RPC layer (`PROCEDURE_AUDIT`, group `handle`, fail closed).
// Nothing is enforced here: driving does not yet read the handle.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { claimWorkspaceHandleContract, readWorkspaceHandleContract, releaseWorkspaceHandleContract, type WorkspaceHandle } from '@gitspace/protocol/rpc-contract';
import { whyHandle, type HandleChange, type HandleHolder } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A workspace the caller cannot see: one the directory does not place, or in a project they are not in. */
class HandleWorkspaceMissing extends Error {}

export function handleCloudProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const vault = accountObject(env.CREDENTIALS, userId);

  /** Holders by name, as refusals name them. */
  const named = async (holders: WorkspaceHandle['holders']): Promise<HandleHolder[]> => {
    if (holders.length === 0) return [];
    const people = new Map((await vault.teamPeople()).map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
    return holders.map((holder) => ({ principalId: holder.principalId, name: people.get(holder.principalId) ?? holder.principalId }));
  };
  /** Throws why the caller may not make `change` to the workspace while `holders` hold it. */
  const refuse = async (change: HandleChange, handle: WorkspaceHandle, holders: WorkspaceHandle['holders']): Promise<void> => {
    const [access, workspace] = await Promise.all([
      index.projectAccess(viewer, handle.projectId),
      accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(handle.workspaceId),
    ]);
    const role = access.status === 'member' ? { ...access.role, allowed: new Set(access.role.allowed) } : null;
    const why = whyHandle({ change, actor: { principalId: viewer.principalId, role }, project: access.status === 'member' ? access.project : handle.projectId, workspace: workspace?.name ?? handle.workspaceId, holders: await named(holders) });
    if (why !== null) throw new Error(why);
  };
  const located = async (workspaceId: string): Promise<WorkspaceHandle> => {
    const handle = await index.workspaceHandle(workspaceId, viewer);
    if (handle === null) throw new HandleWorkspaceMissing(workspaceId);
    return handle;
  };

  const read = server.implement(readWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try { return ok(await located(input.workspaceId)); }
    catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'read the handle', message: message(error) }));
    }
  });
  /** Takes a free workspace's handle; a held one is refused naming its holders. The procedure policy has checked the
   * role; the index decides free or held in one step, so two claims never both win. */
  const claim = server.implement(claimWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const claimed = await index.claimHandle({ workspaceId: input.workspaceId, principalId: viewer.principalId, via: 'claim' });
      if (claimed.status === 'held') await refuse('claim', handle, claimed.handle.holders);
      return ok(claimed.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'claim the handle', message: message(error) }));
    }
  });
  /** Lets go of the caller's own handle (Q-H3: always allowed to a holder). */
  const release = server.implement(releaseWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const released = await index.releaseHandle({ workspaceId: input.workspaceId, principalId: viewer.principalId });
      if (!released.released) await refuse('release', handle, released.holders);
      return ok({ ...handle, holders: released.holders });
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'let go of the handle', message: message(error) }));
    }
  });

  return { read, claim, release };
}
