// The workspace handle (TEAMS-DESIGN §6, Teams step 5): who drives each workspace's agent. Holders and requests live
// in the project index (`workspace_handles`, `handle_requests`), which also puts holders on the directory's status
// rows. The procedure policy has checked each call's project action; the handlers apply the rules that depend on the
// holders (`whyHandle`). The audit log records each claim, release, ask, decision, takeover and assignment from the RPC
// layer (`PROCEDURE_AUDIT`, group `handle`, fail closed). A person who loses or is given the handle by someone else gets
// a notice. Driving reads the handle in the procedure policy and the session handler (`handleRefusal`). A bot holder
// answers no requests: its sponsor is asked and answers in its place (Q11, `handleDeciders`).
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  askWorkspaceHandleContract, assignWorkspaceHandleContract, claimWorkspaceHandleContract, decideWorkspaceHandleContract, HANDLE_REQUEST_NOTE_MAX,
  readWorkspaceHandleContract, releaseWorkspaceHandleContract, takeOverWorkspaceHandleContract, type WorkspaceHandle,
} from '@gitspace/protocol/rpc-contract';
import { handleDeciders } from '@gitspace/protocol/bots';
import { whyHandle, type HandleAttempt, type HandleChange, type HandleHolder } from '@gitspace/protocol/teams';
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
  /** Each bot on the account to its sponsor, null while it is blocked. */
  const sponsors = async (): Promise<Map<string, string | null>> =>
    new Map((await vault.teamPeople()).flatMap((person) => person.bot === null ? [] : [[person.principalId, person.bot.sponsor?.principalId ?? null]]));
  /** The workspace as notices name it. */
  const noticed = async (handle: WorkspaceHandle) => ({ workspaceId: handle.workspaceId, name: await workspaceName(handle), projectId: handle.projectId });
  /** Notifies an already-started workspace conversation when its handle holders change (best effort). */
  const notifyWorkspaceHandle = async (handle: WorkspaceHandle): Promise<void> => {
    try {
      const holders = await named(handle.holders);
      await accountObject(env.SPACE_AUTHORITY, `${userId}:${handle.workspaceId}`).runtimeHandleChanged({ projectId: handle.projectId, workspaceId: handle.workspaceId, holders });
    } catch {
      // Best effort: unopened or archived workspaces ignore handle notices.
    }
  };
  /** A person on the account as `whyHandle` reads a target: their name and their role in the workspace's project. */
  const targetOf = async (principalId: string, handle: WorkspaceHandle): Promise<NonNullable<HandleAttempt['target']>> => {
    const person = (await vault.teamPeople()).find((candidate) => candidate.principalId === principalId && candidate.status === 'active');
    if (!person) throw new Error('No such person is on this account');
    const access = await index.projectAccess({ principalId, accountRole: person.accountRole }, handle.projectId);
    return { principalId, name: person.displayName ?? person.email ?? principalId, role: access.status === 'member' ? { ...access.role, allowed: new Set(access.role.allowed) } : null };
  };
  /** Throws why the caller may not make `change` (to `target`) while `holders` hold the workspace. */
  const refuse = async (change: HandleChange, handle: WorkspaceHandle, holders: WorkspaceHandle['holders'], target?: HandleAttempt['target']): Promise<void> => {
    const [access, workspace] = await Promise.all([index.projectAccess(viewer, handle.projectId), workspaceName(handle)]);
    const role = access.status === 'member' ? { ...access.role, allowed: new Set(access.role.allowed) } : null;
    const why = whyHandle({ change, actor: { principalId: viewer.principalId, role }, project: access.status === 'member' ? access.project : handle.projectId, workspace, holders: await named(holders), target });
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
      await notifyWorkspaceHandle(claimed.handle);
      return ok(claimed.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'claim the handle', message: message(error) }));
    }
  });
  /** Lets go of the caller's own handle (Q-H3: always allowed to a holder), or, with `principalId`, that person's: the
   * caller needs `workspace.assign`, and that person gets a notice. The last holder letting go cancels the open
   * requests. */
  const release = server.implement(releaseWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const principalId = input.principalId ?? viewer.principalId;
      const target = principalId === viewer.principalId ? undefined : await targetOf(principalId, handle);
      if (target !== undefined) await refuse('release', handle, handle.holders, target);
      const released = await index.releaseHandle({ workspaceId: input.workspaceId, principalId });
      if (!released.released) await refuse('release', handle, released.handle.holders, target);
      if (target !== undefined) await vault.leaveHandleNotices({ to: [principalId], actor: viewer.principalId, notice: { kind: 'handle.released', workspace: await noticed(handle) } });
      await notifyWorkspaceHandle(released.handle);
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
      const deciders = handleDeciders(asked.handle.holders.map((holder) => holder.principalId), await sponsors());
      await vault.leaveHandleNotices({ to: deciders, actor: viewer.principalId, notice: { kind: 'handle.requested', workspace: await noticed(handle), note } });
      return ok(asked.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'ask for the handle', message: message(error) }));
    }
  });
  /** A holder, or the sponsor of a bot holder in the bot's place, adds the asker, hands the handle over, or declines
   * (Q-H9, Q-H10, Q11); the asker gets a notice. */
  const decide = server.implement(decideWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const holders = handle.holders.map((holder) => holder.principalId);
      const bots = holders.includes(viewer.principalId) ? new Map<string, string | null>() : await sponsors();
      const holder = holders.includes(viewer.principalId) ? viewer.principalId : holders.find((candidate) => bots.get(candidate) === viewer.principalId) ?? viewer.principalId;
      const decided = await index.decideHandleRequest({ workspaceId: input.workspaceId, requestId: input.requestId, principalId: viewer.principalId, holder, mode: input.mode });
      const workspace = await noticed(handle);
      if (decided.status !== 'decided') {
        throw new Error(decided.status === 'missing' ? 'That request is no longer open: it was answered, cancelled or expired' : `You don’t hold ${workspace.name}: only its holders, or a bot holder’s sponsor, answer requests`);
      }
      await vault.leaveHandleNotices({
        to: [decided.requester], actor: viewer.principalId,
        notice: input.mode === 'decline' ? { kind: 'handle.request-declined', workspace } : { kind: 'handle.request-accepted', workspace, mode: input.mode },
      });
      if (input.mode !== 'decline') await notifyWorkspaceHandle(decided.handle);
      return ok(decided.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'answer the request', message: message(error) }));
    }
  });
  /** Takes over a held workspace (the policy has checked `workspace.takeover`): its holders let go, each with a notice,
   * and the caller holds it alone. A turn already running goes on with its starter (Q-H4). A free workspace and one
   * the caller holds are refused. */
  const takeOver = server.implement(takeOverWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const taken = await index.takeOverHandle({ workspaceId: input.workspaceId, principalId: viewer.principalId });
      if (taken.status !== 'taken') await refuse('takeover', handle, taken.handle.holders);
      await vault.leaveHandleNotices({ to: taken.replaced, actor: viewer.principalId, notice: { kind: 'handle.taken-over', workspace: await noticed(handle) } });
      await notifyWorkspaceHandle(taken.handle);
      return ok(taken.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'take over the handle', message: message(error) }));
    }
  });
  /** Gives a project member the handle alongside any holders (the policy has checked `workspace.assign`); their role
   * must allow claiming workspaces. Someone other than the caller gets a notice. */
  const assign = server.implement(assignWorkspaceHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = await located(input.workspaceId);
      const target = await targetOf(input.principalId, handle);
      await refuse('assign', handle, handle.holders, target);
      const assigned = await index.assignHandle({ workspaceId: input.workspaceId, principalId: input.principalId, by: viewer.principalId });
      if (assigned.status !== 'assigned') await refuse('assign', handle, assigned.handle.holders, target);
      if (input.principalId !== viewer.principalId) {
        await vault.leaveHandleNotices({ to: [input.principalId], actor: viewer.principalId, notice: { kind: 'handle.assigned', workspace: await noticed(handle) } });
      }
      await notifyWorkspaceHandle(assigned.handle);
      return ok(assigned.handle);
    } catch (error) {
      if (error instanceof HandleWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'assign the handle', message: message(error) }));
    }
  });

  return { read, claim, release, ask, decide, takeOver, assign };
}
