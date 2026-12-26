import { accountObject } from './account-objects.js';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { driveRefusal, HANDLE_ENFORCED_PEOPLE, HANDLE_SEED_WINDOW_MS, handleSeed, machinesRefusal, whyProject, type ProcedurePolicy, type ProjectAction } from '@gitspace/protocol/teams';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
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
 * move into Work"), or null when they may. A principal who is not in the project gets the index's reason. `subject`
 * names the principal when they are not the reader. */
export function projectRefusal(access: ProjectAccess, action: ProjectAction, subject?: string): string | null {
  if (access.status === 'refused') return access.reason;
  return whyProject({ ...access.role, allowed: new Set(access.role.allowed) }, access.project, action, subject);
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

/**
 * Why `viewer` may not drive workspace `workspaceId`'s agent (TEAMS-DESIGN §6), or with `drives` `machines` may not
 * change what machines do in it (`machinesRefusal`): "Rina holds slot-holds: ask for the handle", "slot-holds is free:
 * claim it to prompt", or their role's refusal; null when they hold it. An Owner holds it to drive like anyone; an MCP
 * client drives as its person (Q-H17). The handle is enforced only while the account has `HANDLE_ENFORCED_PEOPLE` active
 * people, so a solo account drives as before; the first enforced read of a free workspace seeds its holder from its
 * recent turn starters (Q-H1). A workspace the index does not place, or one in a project the viewer is not in, is left
 * to the role check and the handler. Machines, automations and the project agent reach the workspace object directly and
 * never meet this check; someone's own computer meets `ownComputerRefusal` there.
 */
export async function handleRefusal(env: Env, userId: string, viewer: ProjectViewer, workspaceId: string, drives: NonNullable<ProcedurePolicy['drive']> = 'agent'): Promise<string | null> {
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const people = (view.registry?.principals ?? []).filter((principal) => principal.kind === 'person' && (principal.status ?? 'active') === 'active');
  if (people.length < HANDLE_ENFORCED_PEOPLE) return null;
  const index = accountObject(env.USER_PROJECTS, userId);
  const handle = await index.drivingHandle(workspaceId, viewer);
  if (handle === null || handle.access.status === 'refused') return null;
  let holders = handle.holders;
  if (holders.length === 0 && !handle.seeded) {
    const now = Date.now(), active = new Set(people.map((person) => person.principalId));
    const prompts = (await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).recentPrompters(now - HANDLE_SEED_WINDOW_MS)).filter((prompt) => active.has(prompt.principalId));
    holders = await index.seedHandle({ workspaceId, principalId: handleSeed({ activePeople: people.length, seeded: false, prompts, now }) });
  }
  const { project } = handle.access, role = { ...handle.access.role, allowed: new Set(handle.access.role.allowed) };
  // A holder's drive is the hot path: it needs no names.
  if (holders.includes(viewer.principalId) && whyProject(role, project, 'workspace.claim') === null) return null;
  const [team, workspace] = await Promise.all([
    holders.length === 0 ? [] : accountObject(env.CREDENTIALS, userId).teamPeople(),
    accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(workspaceId),
  ]);
  const names = new Map(team.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
  const attempt = {
    actor: { principalId: viewer.principalId, role }, project, workspace: workspace?.name ?? workspaceId,
    holders: holders.map((principalId) => ({ principalId, name: names.get(principalId) ?? principalId })),
  };
  return drives === 'agent' ? driveRefusal(attempt) : machinesRefusal({ ...attempt, base: workspaceId === handle.projectId });
}
