// The board's rows from the directory and status rows a viewer sees: which open workspaces, each one's state, what it
// waits on, and whether it needs them. `gitspace_board`, the waits on the board and the automations it starts read these.
import { scopeAllowsProject, type DeviceScope } from '@gitspace/protocol';
import { waitingItemAddressed, type AccountDirectorySnapshot, type WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { BoardRow } from '@gitspace/protocol/board-watch';
import type { BoardWorkspace } from '@gitspace/protocol/rpc-contract';
import { WORKSPACE_STATE_TEXT, workspaceState, type BoardState } from '@gitspace/protocol-runtime/workspace-board';
import { askedItem, emptyWaiting, questionHead, type WorkspaceWaiting } from '@gitspace/protocol-workspace';
import { openWorktree } from './workspace-board.js';

export const NAME_CHARACTERS = 80;
export const TITLE_CHARACTERS = 120;

/** `text` on one line, at most `max` characters, a cut one ending with "…". */
export function line(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** What a viewer's directory sockets hold (`UserProjectIndexDO.viewerDirectory`). */
export interface ShownDirectory { directory: AccountDirectorySnapshot; rows: readonly WorkspaceStatusRow[] }
type BoardProject = AccountDirectorySnapshot['projects'][number];
export interface BoardEntry {
  project: BoardProject;
  workspace: AccountDirectorySnapshot['workspaces'][number];
  row: WorkspaceStatusRow | null;
  waiting: WorkspaceWaiting;
  state: BoardState;
  since: string | null;
  needsYou: boolean;
}

/** The projects a board covers: every active one inside the device's scope, or `projectId` alone, an archived one too. */
export function boardProjects(directory: AccountDirectorySnapshot, scope: DeviceScope, projectId?: string): BoardProject[] {
  return directory.projects.filter((project) => scopeAllowsProject(scope, project.id) && project.lifecycle !== 'deleting'
    && (projectId === undefined ? project.archivedAt === null : project.id === projectId));
}

/** Every open workspace of `projects` as `principalId` reads it at `now`; `sponsors`: each bot's sponsor. */
export function boardEntries(shown: ShownDirectory, projects: readonly BoardProject[], principalId: string, sponsors: ReadonlyMap<string, string | null>, now: number): BoardEntry[] {
  const covered = new Map(projects.map((project) => [project.id, project]));
  const status = new Map(shown.rows.map((row): [string, WorkspaceStatusRow] => [row.workspaceId, row]));
  return shown.directory.workspaces.flatMap((workspace) => {
    const project = covered.get(workspace.projectId);
    if (!project || !openWorktree(workspace)) return [];
    const row = status.get(workspace.id) ?? null;
    const waiting = row?.waiting ?? emptyWaiting;
    const asked = askedItem(waiting);
    const state = workspaceState(row?.status ?? null, asked && questionHead(asked).kind);
    const reader = { principalId, role: project.viewerRole, sponsors };
    const held = row?.holders?.includes(principalId) === true && state !== 'working' && state !== 'not_started';
    return [{ project, workspace, row, waiting, state, since: row?.since ?? null, needsYou: held || (row !== null && waiting.items.some((item) => waitingItemAddressed(reader, row, item, now))) }];
  });
}

/** The open item `state` names, else the oldest one (a machine's failed setup leaves the state as it is). */
export function waitingOn(state: BoardState, waiting: WorkspaceWaiting): BoardWorkspace['waitingOn'] {
  const named = state === 'question' || state === 'approval' ? askedItem(waiting)
    : state === 'conflict' || state === 'failed' ? waiting.items.find((item) => item.kind === state) : null;
  const item = named ?? waiting.items[0];
  if (!item) return undefined;
  const title = line(item.title, TITLE_CHARACTERS);
  const more = waiting.items.length + waiting.more - 1;
  return { kind: item.kind, title, ...(title.length === TITLE_CHARACTERS && item.characters > TITLE_CHARACTERS ? { characters: item.characters } : {}), ...(more > 0 ? { more } : {}) };
}

/** An entry as a wait, a script or an automation reads it. */
export function boardRow({ project, workspace, waiting, state, since, needsYou }: BoardEntry): BoardRow {
  const waits = waitingOn(state, waiting);
  return {
    projectId: project.id, project: line(project.name, NAME_CHARACTERS), workspaceId: workspace.id, name: line(workspace.name, NAME_CHARACTERS),
    phase: workspace.phase ?? null, state, stateText: WORKSPACE_STATE_TEXT[state], needsYou,
    waitingOn: waits ? { kind: waits.kind, title: waits.title, ...(waits.more ? { more: waits.more } : {}) } : null, since,
  };
}

/** A workspace's address in the web app. */
export function workspaceUrl(env: Env, projectId: string, workspaceId: string): string {
  const url = new URL('/', env.ACCOUNT_URL);
  url.searchParams.set('project', projectId);
  url.searchParams.set('workspace', workspaceId);
  return url.href;
}
