import { accountObject } from './account-objects.js';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { whyProject, type ProjectAction } from '@gitspace/protocol/teams';
import type { ProjectAccess, ProjectViewer } from './project-authority.js';

/** Base spaces and branch workspaces alike are authorized by their own workspace object from its local metadata;
 * the project authority is not consulted. */
export async function requireWorkspaceAccess(
  env: Env, userId: string, identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>, write: boolean,
) {
  const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${identity.workspaceId}`);
  return { authority, workspace: await authority.runtimeAccess(identity, write) };
}

/** Why a principal with `access` in a project may not do `action` there ("Your project role in Crumb (Designer) can't
 * move into Code"), or null when they may. A principal who is not in the project gets the index's reason. */
export function projectRefusal(access: ProjectAccess, action: ProjectAction): string | null {
  if (access.status === 'refused') return access.reason;
  return whyProject({ ...access.role, allowed: new Set(access.role.allowed) }, access.project, action);
}

/** A person's access to a workspace: refused unless they are in its project, then as `requireWorkspaceAccess`.
 * `refusal` says why their project role may not do an action there, or null. An Owner, who leads every project, is
 * never checked against the project index, so their access is decided by the workspace object alone. */
export async function requireVisibleWorkspace(
  env: Env, userId: string, viewer: ProjectViewer, identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>, write: boolean,
) {
  let refusal = (_action: ProjectAction): string | null => null;
  if (viewer.accountRole !== 'owner') {
    const access = await accountObject(env.USER_PROJECTS, userId).projectAccess(viewer, identity.projectId);
    if (access.status === 'refused') throw new Error('Runtime workspace is unavailable');
    refusal = (action) => projectRefusal(access, action);
  }
  return { refusal, ...await requireWorkspaceAccess(env, userId, identity, write) };
}
