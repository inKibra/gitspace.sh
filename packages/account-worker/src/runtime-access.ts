import { accountObject } from './account-objects.js';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import type { ProjectViewer } from './project-authority.js';

/** Base spaces and branch workspaces alike are authorized by their own workspace object from its local metadata;
 * the project authority is not consulted. */
export async function requireWorkspaceAccess(
  env: Env, userId: string, identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>, write: boolean,
) {
  const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${identity.workspaceId}`);
  return { authority, workspace: await authority.runtimeAccess(identity, write) };
}

/** A person's access to a workspace: refused unless they are in its project, then as `requireWorkspaceAccess`. An
 * Owner, who is in every project, is never checked against the project index, so their access is decided by the
 * workspace object alone. */
export async function requireVisibleWorkspace(
  env: Env, userId: string, viewer: ProjectViewer, identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>, write: boolean,
) {
  if (viewer.accountRole !== 'owner') {
    const access = await accountObject(env.USER_PROJECTS, userId).projectAccess(viewer, identity.projectId);
    if (access.status === 'refused') throw new Error('Runtime workspace is unavailable');
  }
  return requireWorkspaceAccess(env, userId, identity, write);
}
