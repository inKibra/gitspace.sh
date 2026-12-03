// The account procedures a project-scoped device may call (TEAMS-DESIGN §8, §10). A Member's MCP client and a bot's
// sign-in hold a slice of projects (`mcp-slice.ts`: only Owners and Admins grant the whole account), and outside
// `runtime.*` and `chatter.*`, whose routing checks scope itself, a device needs account scope unless the procedure is
// listed here. Each listed procedure names the projects and workspaces its input targets; every one must be inside the
// device's scope, and a call naming none is refused. A list procedure names no target and is listed only because its
// handler filters its answer by the device's scope. A workspace-scoped device is admitted to none of them. Each call
// of a batch is checked on its own. The procedure policy and role checks run after this, as for any device.
import { scopeAllowsProject, type DeviceScope } from '@gitspace/protocol';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';

/** What one call targets: projects by id, and workspaces by id, each placed in its project by the project index. */
interface ScopedTargets {
  readonly projects: readonly string[];
  readonly workspaces: readonly string[];
}

const ProjectInput = z.object({ projectId: z.string() });
const SpaceInput = z.object({ projectId: z.string(), workspaceId: z.string().nullable() });
const WorkspaceInput = z.object({ workspaceId: z.string() });
/** The workspace a handle or notes procedure names. A notes procedure that names a note names its workspace too, and
 * its handler looks the note up in that workspace's own object, so a note of another workspace is not found there. */
const workspaceTarget = (input: unknown): ScopedTargets | null => {
  const parsed = WorkspaceInput.safeParse(input);
  return parsed.success ? { projects: [], workspaces: [parsed.data.workspaceId] } : null;
};

/** Each admitted procedure's targets, read from its input; null when the input doesn't have the shape, which refuses. */
const TARGETED: Readonly<Record<string, (input: unknown) => ScopedTargets | null>> = {
  // The project it is created in. A `workspace` source and `dependsOn` are looked up among that project's own
  // workspaces by the handler (`createCloudWorkspace`), so they can't reach another project.
  'workspace.create': (input) => {
    const parsed = ProjectInput.safeParse(input);
    return parsed.success ? { projects: [parsed.data.projectId], workspaces: [] } : null;
  },
  // The project's space view: its definition and its workspaces; the workspace, when named, must be in it.
  'space.view': (input) => {
    const parsed = SpaceInput.safeParse(input);
    return parsed.success ? { projects: [parsed.data.projectId], workspaces: parsed.data.workspaceId === null ? [] : [parsed.data.workspaceId] } : null;
  },
  // An operation the project's own authority holds, such as the creation `workspace.create` queued.
  'project.operation': (input) => {
    const parsed = ProjectInput.safeParse(input);
    return parsed.success ? { projects: [parsed.data.projectId], workspaces: [] } : null;
  },
  // Holding a workspace's handle (TEAMS-DESIGN §6, §10: a bot can hold it): reading it, claiming a free one, asking its
  // holders for a held one, taking it over, answering a request as a holder, and letting go. Giving it to someone else
  // (`workspace.handle.assign`) is not holding it and is not admitted.
  'workspace.handle.read': workspaceTarget,
  'workspace.handle.claim': workspaceTarget,
  'workspace.handle.ask': workspaceTarget,
  'workspace.handle.takeOver': workspaceTarget,
  'workspace.handle.decide': workspaceTarget,
  'workspace.handle.release': workspaceTarget,
  // A workspace's notes (TEAMS-DESIGN §6): reading them, leaving, editing and deleting one, replying, and a holder's
  // dismissing, including and taking back. Which of these the caller may do is the handler's rule (`account-notes-rpc.ts`).
  'workspace.notes.list': workspaceTarget,
  'workspace.notes.add': workspaceTarget,
  'workspace.notes.edit': workspaceTarget,
  'workspace.notes.delete': workspaceTarget,
  'workspace.notes.reply': workspaceTarget,
  'workspace.notes.dismiss': workspaceTarget,
  'workspace.notes.include': workspaceTarget,
  'workspace.notes.takeBack': workspaceTarget,
};

/** List procedures whose handler filters its answer by the device's scope (`project.list`: `scopeAllowsProject`). */
const FILTERED_LISTS: Readonly<Record<string, true>> = { 'project.list': true };

/** Whether a project-scoped device may be admitted to `path` before its targets are checked. */
export function scopedProcedure(path: string): boolean {
  return Object.hasOwn(TARGETED, path) || Object.hasOwn(FILTERED_LISTS, path);
}

/** Why a device of `scope` (not the whole account) may not make `items`, or null: a `runtime.*` or `chatter.*` call is
 * left to its own routing; any other must be admitted here, with every project and workspace it names inside the scope.
 * A workspace the project index can't place for `viewer` is refused. */
export async function scopedDeviceRefusal(env: Env, userId: string, scope: DeviceScope, viewer: ProjectViewer, items: readonly { path: string; input: unknown }[]): Promise<string | null> {
  const index = accountObject(env.USER_PROJECTS, userId);
  for (const { path, input } of items) {
    if (path.startsWith('runtime.') || path.startsWith('chatter.')) continue;
    if (!scopedProcedure(path)) return `${path} needs a sign-in for the whole account`;
    if (scope.kind === 'workspace') return `${path} is outside this sign-in's workspace`;
    if (Object.hasOwn(FILTERED_LISTS, path)) continue;
    const targets = TARGETED[path]?.(input) ?? null;
    if (targets === null || targets.projects.length + targets.workspaces.length === 0) return `${path} names no project this sign-in reaches`;
    const outside = targets.projects.find((projectId) => !scopeAllowsProject(scope, projectId));
    if (outside !== undefined) return `${path}: project ${outside} is outside this sign-in's projects`;
    for (const workspaceId of targets.workspaces) {
      const projectId = await index.locateWorkspace(workspaceId, viewer);
      if (projectId === null || !scopeAllowsProject(scope, projectId)) return `${path}: workspace ${workspaceId} is outside this sign-in's projects`;
    }
  }
  return null;
}
