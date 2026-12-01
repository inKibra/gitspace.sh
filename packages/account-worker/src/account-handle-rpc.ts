// The workspace handle (TEAMS-DESIGN §6, Teams step 5): who drives each workspace's agent. Holders and requests live
// in the project index (`workspace_handles`, `handle_requests`), which also puts holders on the directory's status
// rows. The procedure policy has checked each call's project action; the handlers apply the rules that depend on the
// holders (`whyHandle`). The audit log records each claim, release, ask and decision from the RPC layer
// (`PROCEDURE_AUDIT`, group `handle`, fail closed). Nothing is enforced here: driving does not yet read the handle.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  askWorkspaceHandleContract, claimWorkspaceHandleContract, decideWorkspaceHandleContract, HANDLE_REQUEST_NOTE_MAX, readWorkspaceHandleContract,
  releaseWorkspaceHandleContract, type WorkspaceHandle,
} from '@gitspace/protocol/rpc-contract';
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
  const workspaceName = async (handle: WorkspaceHandle): Promise<string> =>
    (await accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(handle.workspaceId))?.name ?? handle.workspaceId;
  /** Throws why the caller may not make `change` to the workspace while `holders` hold it. */
  const refuse = async (change: HandleChange, handle: WorkspaceHandle, holders: WorkspaceHandle['holders']): Promise<void> => {
    const [access, workspace] = await Promise.all([index.projectAccess(viewer, handle.projectId), workspaceName(handle)]);
    const role = access.status === 'member' ? { ...access.role, allowed: new Set(access.role.allowed) } : null;
    const why = whyHandle({ change, actor: { principalId: viewer.principalId, role }, project: access.status === 'member' ? access.project : handle.projectId, workspace, holders: await named(holders) });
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
  /** Lets go of the caller's own handle (Q-H3: always allowed to a holder). The last holder letting go cancels the
   * open requests. */
  const release = server.implement(releaseWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const released = await index.releaseHandle({ workspaceId: input.workspaceId, principalId: viewer.principalId });
      if (!released.released) await refuse('release', handle, released.handle.holders);
      return ok(released.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'let go of the handle', message: message(error) }));
    }
  });
  /** Asks the holders for the handle (the policy has checked `workspace.ask`); each holder gets a notice. A free
   * workspace, one the caller holds, and a second open request are refused. */
  const ask = server.implement(askWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const note = (input.note ?? '').trim();
      if (note.length > HANDLE_REQUEST_NOTE_MAX) throw new Error(`Keep the note to ${HANDLE_REQUEST_NOTE_MAX} characters`);
      const handle = await located(input.workspaceId);
      const asked = await index.askHandle({ workspaceId: input.workspaceId, principalId: viewer.principalId, note });
      if (asked.status === 'already-asked') throw new Error(`You asked already: waiting on ${(await named(asked.handle.holders)).map((holder) => holder.name).join(', ')}`);
      if (asked.status !== 'asked') await refuse('ask', handle, asked.handle.holders);
      await vault.leaveHandleNotices({
        to: asked.handle.holders.map((holder) => holder.principalId), actor: viewer.principalId,
        notice: { kind: 'handle.requested', workspace: { workspaceId: handle.workspaceId, name: await workspaceName(handle), projectId: handle.projectId }, note },
      });
      return ok(asked.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'ask for the handle', message: message(error) }));
    }
  });
  /** A holder adds the asker, hands the handle over, or declines (Q-H9, Q-H10); the asker gets a notice. */
  const decide = server.implement(decideWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const decided = await index.decideHandleRequest({ workspaceId: input.workspaceId, requestId: input.requestId, principalId: viewer.principalId, mode: input.mode });
      const workspace = { workspaceId: handle.workspaceId, name: await workspaceName(handle), projectId: handle.projectId };
      if (decided.status !== 'decided') {
        throw new Error(decided.status === 'missing' ? 'That request is no longer open: it was answered, cancelled or expired' : `You don’t hold ${workspace.name}: only its holders answer requests`);
      }
      await vault.leaveHandleNotices({
        to: [decided.requester], actor: viewer.principalId,
        notice: input.mode === 'decline' ? { kind: 'handle.request-declined', workspace } : { kind: 'handle.request-accepted', workspace, mode: input.mode },
      });
      return ok(decided.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'answer the request', message: message(error) }));
    }
  });

  return { read, claim, release, ask, decide };
}
