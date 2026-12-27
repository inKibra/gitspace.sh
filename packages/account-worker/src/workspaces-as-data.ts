// The open workspaces as an app or a script reads them (`allow.gitspace.workspaces`): the board's own rows
// (`boardWorkspaces`), cut to what one person sees now and to the projects that were approved. A route shows each reader
// their own (`readersWorkspaces`). An automation reads as whoever switched it on (`sharedWorkspaces`), and since what it
// writes is seen by everybody in its project, it gets no more than names, phases and states of any other project.
import type { DeviceScope } from '@gitspace/protocol';
import { botSponsors } from '@gitspace/protocol/bots';
import type { CodemodeWorkspacesGrant } from '@gitspace/protocol/codemode-unit';
import type { BoardWorkspace } from '@gitspace/protocol/rpc-contract';
import { boardWorkspaces } from './account-board-rpc.js';
import { accountObject } from './account-objects.js';
import { boardEntries, boardProjects, line, NAME_CHARACTERS } from './board-rows.js';
import type { ProjectViewer } from './project-authority.js';
import { teamMember } from './turn-starters.js';

/** Workspaces one answer lists, the latest change first; it counts the rest. */
const WORKSPACES_MAX = 200;

export type WorkspaceAsData = Omit<BoardWorkspace, 'needsYou'> & { project: string; needsYou?: boolean };
/** `projects`: those it was read from, by id. */
export interface WorkspacesAsData { workspaces: WorkspaceAsData[]; more: number; projects: string[] }

/** The workspaces `grant`, given to project `projectId`, covers, as `viewer` sees them through a device of `scope`. */
export async function readersWorkspaces(env: Env, viewer: ProjectViewer, scope: DeviceScope, projectId: string, { projects, lastMessages }: CodemodeWorkspacesGrant): Promise<WorkspacesAsData> {
  const [shown, people] = await Promise.all([
    accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople(),
  ]);
  const covered = projects === 'this' ? boardProjects(shown.directory, scope, projectId)
    : boardProjects(shown.directory, scope).filter(({ id }) => projects === 'all' || projects.includes(id));
  const entries = boardEntries(shown, covered, viewer.principalId, botSponsors(people), Date.now()).sort((left, right) => (right.since ?? '').localeCompare(left.since ?? ''));
  const names = new Map(covered.map(({ id, name }) => [id, line(name, NAME_CHARACTERS)]));
  const rows = await boardWorkspaces(env, shown, people, entries.slice(0, WORKSPACES_MAX));
  return {
    workspaces: rows.map(({ lastMessage, ...row }) => ({ ...row, project: names.get(row.projectId) ?? row.projectId, ...(lastMessages && lastMessage ? { lastMessage } : {}) })),
    more: Math.max(0, entries.length - WORKSPACES_MAX), projects: covered.map(({ id }) => id),
  };
}

/** The same for an automation of `projectId` that `enabledBy` switched on, by what they may see at this moment. Fails
 * when that is no project any more, so that nothing is written over what was there. */
export async function sharedWorkspaces(env: Env, enabledBy: { principalId: string; name: string } | null, projectId: string, grant: CodemodeWorkspacesGrant): Promise<WorkspacesAsData> {
  if (enabledBy === null) throw new Error('It reads workspaces as whoever switches it on, and nobody has yet');
  const member = await teamMember(env, enabledBy.principalId);
  const read = member && await readersWorkspaces(env, { principalId: enabledBy.principalId, accountRole: member.accountRole }, { kind: 'user' }, projectId, grant);
  if (!read?.projects.length) throw new Error(`${enabledBy.name}, who switched it on, no longer sees the workspaces it reads. Somebody who does has to switch it on again`);
  return { ...read, workspaces: read.workspaces.map(({ needsYou: _needsYou, ...row }) => {
    if (row.projectId === projectId) return row;
    const { project, workspaceId, name, phase, state, stateText, since, url } = row;
    return { projectId: row.projectId, project, workspaceId, name, phase, state, stateText, since, heldBy: [], url };
  }) };
}
