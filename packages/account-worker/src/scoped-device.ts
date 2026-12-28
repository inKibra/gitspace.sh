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
const SpaceInput = z.object({ projectId: z.string(), workspaceId: z.string().nullable().optional() });
const WorkspaceInput = z.object({ workspaceId: z.string() });
const SpaceIdInput = z.object({ spaceId: z.string() });
const ProjectAndSpaceIdInput = z.object({ projectId: z.string(), spaceId: z.string() });
const NestedSpaceInput = z.object({ input: z.object({ projectId: z.string(), spaceId: z.string() }) });

const projectTarget = (input: unknown): ScopedTargets | null => {
  const parsed = ProjectInput.safeParse(input);
  return parsed.success ? { projects: [parsed.data.projectId], workspaces: [] } : null;
};
const spaceTarget = (input: unknown): ScopedTargets | null => {
  const parsed = SpaceInput.safeParse(input);
  return parsed.success ? { projects: [parsed.data.projectId], workspaces: parsed.data.workspaceId ? [parsed.data.workspaceId] : [] } : null;
};
/** The workspace a handle, notes, or workspace procedure names. A notes procedure that names a note names its workspace
 * too, and its handler looks the note up in that workspace's own object, so a note of another workspace is not found there. */
const workspaceTarget = (input: unknown): ScopedTargets | null => {
  const parsed = WorkspaceInput.safeParse(input);
  return parsed.success ? { projects: [], workspaces: [parsed.data.workspaceId] } : null;
};
/** An Inspector or restore procedure that addresses a workspace or base space by `spaceId`. */
const spaceIdTarget = (input: unknown): ScopedTargets | null => {
  const parsed = SpaceIdInput.safeParse(input);
  return parsed.success ? { projects: [], workspaces: [parsed.data.spaceId] } : null;
};
const projectAndSpaceIdTarget = (input: unknown): ScopedTargets | null => {
  const parsed = ProjectAndSpaceIdInput.safeParse(input);
  return parsed.success ? { projects: [parsed.data.projectId], workspaces: [parsed.data.spaceId] } : null;
};
const nestedSpaceTarget = (input: unknown): ScopedTargets | null => {
  const parsed = NestedSpaceInput.safeParse(input);
  return parsed.success ? { projects: [parsed.data.input.projectId], workspaces: [parsed.data.input.spaceId] } : null;
};

/** Each admitted procedure's targets, read from its input; null when the input doesn't have the shape, which refuses. */
const TARGETED: Readonly<Record<string, (input: unknown) => ScopedTargets | null>> = {
  // Project-scoped workspace & project operations.
  'workspace.create': projectTarget,
  'workspace.retryCreate': workspaceTarget,
  'workspace.archive': projectAndSpaceIdTarget,
  'workspace.restore': spaceIdTarget,
  'workspace.rename': workspaceTarget,
  'workspace.openWith': workspaceTarget,
  'workspace.pin': workspaceTarget,
  'workspace.setRelations': workspaceTarget,
  'workspace.leaveStack': workspaceTarget,
  'workspace.disbandStack': workspaceTarget,
  'workspace.undoStackChange': workspaceTarget,
  'workspace.stackStatus': workspaceTarget,
  'workspace.peek': spaceTarget,
  'space.view': spaceTarget,
  'project.operation': projectTarget,
  'project.operations.retry': projectTarget,
  'project.operations.dismiss': projectTarget,
  'project.uncommittedFiles': projectTarget,
  'project.remote.checkInterval': projectTarget,
  'project.remote.branches': projectTarget,
  'projects.members.list': projectTarget,
  'github.projectAccess': projectTarget,
  'github.repositoryAccess': projectTarget,
  // Automations scoped to a project.
  'automations.list': projectTarget,
  'automations.runs': projectTarget,
  'automations.events': projectTarget,
  'automations.authors': projectTarget,
  'automations.exceptions.list': projectTarget,
  'automations.link': projectTarget,
  'automations.unlink': projectTarget,
  'automations.codemodeChannels': projectTarget,
  'automations.codemodeReceipts': projectTarget,
  'automations.resetCodemodeChannel': projectTarget,
  'automations.fireCodemodeTimer': projectTarget,
  'spaceApi.get': spaceTarget,
  'spaceApi.approve': spaceTarget,
  'spaceApi.decline': spaceTarget,
  'spaceApi.save': spaceTarget,
  'spaceApi.disable': spaceTarget,
  'spaceApi.test': spaceTarget,
  'spaceApi.call': spaceTarget,
  'spaceApi.act': spaceTarget,
  'spaceApi.resetChannel': spaceTarget,
  'spaceApi.mintOidcToken': spaceTarget,
  'spaceApi.rotateOidcKeys': spaceTarget,
  // Workspace Mail & Project Contacts.
  'mail.addresses.list': spaceTarget,
  'mail.addresses.create': spaceTarget,
  'mail.addresses.close': spaceTarget,
  'mail.messages.list': spaceTarget,
  'mail.messages.read': spaceTarget,
  'mail.messages.send': spaceTarget,
  'mail.messages.saveAttachment': spaceTarget,
  'mail.blocked.list': spaceTarget,
  'mail.blocked.dismiss': spaceTarget,
  // Environment reads scoped to a project/workspace.
  'environment.state': spaceTarget,
  'environment.get': spaceTarget,
  'environment.runLog': spaceTarget,
  'environment.serviceTokens': spaceTarget,
  'environment.serviceShares': spaceIdTarget,
  'environment.createServiceShare': spaceIdTarget,
  'environment.revokeServiceShare': spaceIdTarget,
  'environment.revisions.list': projectTarget,
  'environment.revisions.get': projectTarget,
  // Inspector reads and workspace mutations (transcripts, diffs, files, artifacts, guides, goals, journals, reviews).
  'inspector.view': spaceTarget,
  'inspector.transcript': spaceTarget,
  'inspector.transcriptPage': spaceTarget,
  'inspector.transcriptContent': spaceTarget,
  'inspector.availability': spaceTarget,
  'inspector.overview': spaceIdTarget,
  'inspector.journal.list': spaceIdTarget,
  'ghost.ask': spaceTarget,
  'inspector.traces.list': workspaceTarget,
  'inspector.traces.get': workspaceTarget,
  'inspector.traces.attach': spaceTarget,
  'inspector.traces.bootstrap': (input) => {
    if (!input || typeof input !== 'object') return null;
    const rec = input as { projectId?: unknown; workspaceId?: unknown };
    const projects = typeof rec.projectId === 'string' ? [rec.projectId] : [];
    const workspaces = typeof rec.workspaceId === 'string' ? [rec.workspaceId] : [];
    return projects.length || workspaces.length ? { projects, workspaces } : null;
  },
  'inspector.review.list': spaceIdTarget,
  'inspector.guide.get': spaceIdTarget,
  'inspector.guide.diff': spaceIdTarget,
  'inspector.guide.revisions': spaceIdTarget,
  'inspector.guide.shares.list': spaceIdTarget,
  'inspector.guide.shares.create': spaceIdTarget,
  'inspector.guide.shares.revoke': spaceIdTarget,
  'inspector.repository.tree': spaceIdTarget,
  'inspector.repository.treePage': spaceIdTarget,
  'inspector.repository.status': spaceIdTarget,
  'inspector.repository.file': spaceIdTarget,
  'inspector.repository.diff': spaceIdTarget,
  'inspector.resources.read': spaceIdTarget,
  'inspector.resources.readPage': spaceIdTarget,
  'inspector.artifacts.list': spaceIdTarget,
  'inspector.artifacts.read': spaceIdTarget,
  'inspector.artifacts.readPage': spaceIdTarget,
  'inspector.artifacts.file': spaceIdTarget,
  'inspector.artifacts.versions': spaceIdTarget,
  'inspector.artifacts.write': spaceIdTarget,
  'inspector.artifacts.import': spaceIdTarget,
  'inspector.artifacts.uploadBegin': spaceIdTarget,
  'inspector.artifacts.uploadChunk': spaceIdTarget,
  'inspector.artifacts.uploadCommit': spaceIdTarget,
  'inspector.artifacts.uploadAbort': spaceIdTarget,
  'inspector.artifacts.copyToProject': spaceIdTarget,
  'inspector.artifacts.delete': spaceIdTarget,
  'inspector.artifacts.shares.list': spaceIdTarget,
  'inspector.artifacts.shares.create': spaceIdTarget,
  'inspector.artifacts.shares.revoke': spaceIdTarget,
  'inspector.goal.put': nestedSpaceTarget,
  'inspector.goal.attachEvidence': nestedSpaceTarget,
  'inspector.requirement.setAcceptance': nestedSpaceTarget,
  'inspector.workflow.put': nestedSpaceTarget,
  'inspector.workflow.waiveGate': nestedSpaceTarget,
  'inspector.rubric.put': nestedSpaceTarget,
  'inspector.rubric.appendJudgment': nestedSpaceTarget,
  'inspector.journal.startPhase': nestedSpaceTarget,
  'inspector.journal.endPhase': nestedSpaceTarget,
  'inspector.journal.append': nestedSpaceTarget,
  'inspector.guide.put': nestedSpaceTarget,
  'inspector.guide.putSection': nestedSpaceTarget,
  'inspector.guide.removeSection': nestedSpaceTarget,
  'inspector.guide.moveSection': nestedSpaceTarget,
  'inspector.guide.markSectionRead': nestedSpaceTarget,
  // Holding a workspace's handle (TEAMS-DESIGN §6, §10: a bot can hold it): reading it, claiming a free one, asking its
  // holders for a held one, taking it over, answering a request as a holder, and letting go. Giving it to someone else
  // (`workspace.handle.assign`) is not holding it and is not admitted.
  'workspace.handle.read': workspaceTarget,
  'workspace.handle.claim': workspaceTarget,
  'workspace.handle.ask': workspaceTarget,
  'workspace.handle.takeOver': workspaceTarget,
  'workspace.handle.decide': workspaceTarget,
  'workspace.handle.release': workspaceTarget,
  'workspace.saves.read': workspaceTarget,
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
  'workspace.data.list': workspaceTarget,
  'workspace.data.putBack': workspaceTarget,
  // A workspace's review: reading it, asking for one as a holder, and saying what one thinks, which a bot may not
  // (`account-review-rpc.ts`).
  'workspace.review.get': workspaceTarget,
  'workspace.review.since': workspaceTarget,
  'workspace.review.owners': workspaceTarget,
  'workspace.review.ask': workspaceTarget,
  'workspace.review.mark': workspaceTarget,
  'workspace.review.github': workspaceTarget,
};
/** Procedures whose handler filters its answer by the device's scope (`scopeAllowsProject`). Of skills, a device gets
 * those offered to MCP clients that are on in a project it reaches. */
const FILTERED_LISTS: Readonly<Record<string, true>> = { 'project.list': true, 'board': true, 'waitFor': true, 'workspace.search': true, 'skills.library': true, 'skills.read': true };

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
    if (!scopedProcedure(path)) return `${path} needs a sign-in for the whole team`;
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
