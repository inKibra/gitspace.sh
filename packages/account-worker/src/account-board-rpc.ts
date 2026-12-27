// The board (`board`, `gitspace_board` over MCP): every open workspace the caller sees, its state and what it waits on, a
// page of rows at a time. It reads stored rows only: the directory and status rows the caller's own tabs get
// (`viewerDirectory`, cut to the device's scope), the team's names, and the pull-request links of the projects on the
// page. No workspace object is called. Every text is cut and a page is bounded in bytes. And waiting for it (`waitFor`,
// `gitspace_wait_for`): the object that receives the rows' changes watches (`BoardWatches`); this only says who asks.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { DeviceScope, GitSpaceRpcContext } from '@gitspace/protocol';
import { WORKSPACE_PREVIEW_MAX } from '@gitspace/protocol/account-directory';
import { BOARD_WATCH_WORKSPACES_MAX, WAIT_CALL_SECONDS } from '@gitspace/protocol/board-watch';
import { botSponsors } from '@gitspace/protocol/bots';
import { boardContract, searchWorkspacesContract, waitForContract, type Board, type BoardWorkspace, type PersonView } from '@gitspace/protocol/rpc-contract';
import { WORKSPACE_SEARCH_MAX } from '@gitspace/protocol/workspace-search';
import { WORKSPACE_STATE_TEXT, type BoardPullRequest, type BoardState } from '@gitspace/protocol-runtime/workspace-board';
import { accountObject } from './account-objects.js';
import { boardEntries, boardProjects, line, NAME_CHARACTERS, TITLE_CHARACTERS, waitingOn, workspaceUrl, type BoardEntry, type ShownDirectory } from './board-rows.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { projectPullRequests } from './workspace-board.js';
import { waitCaller, waitCommand } from './wait-link.js';
import { searchWorkspaces } from './workspace-search.js';

/** Workspaces a search gives unless it asks for another number. */
const FOUND_WORKSPACES = 10;
/** Workspaces on one page, and the bytes of a page as JSON: under what the assistant reads of one tool result
 * (`ASSISTANT_RESULT_BYTES`). */
const PAGE_WORKSPACES = 30;
const PAGE_BYTES = 24_000;
/** Projects the board names; it counts the rest. */
const LISTED_PROJECTS = 50;
/** Pull requests a row names; it counts the rest. */
const ROW_PULL_REQUESTS = 5;
/** Holders a row names; the last entry counts the rest. */
const ROW_HOLDERS = 5;

/** Open and draft pull requests, then merged and closed ones, each in the order they were linked. */
function pullRequests(pulls: readonly BoardPullRequest[]): Pick<BoardWorkspace, 'pullRequests' | 'morePullRequests'> {
  const done = (pull: BoardPullRequest) => Number(pull.state === 'merged' || pull.state === 'closed');
  const more = pulls.length - ROW_PULL_REQUESTS;
  return { pullRequests: pulls.toSorted((left, right) => done(left) - done(right)).slice(0, ROW_PULL_REQUESTS), ...(more > 0 ? { morePullRequests: more } : {}) };
}

/** `entries` as rows, each text cut, with their pull requests. */
export async function boardWorkspaces(env: Env, { directory }: ShownDirectory, people: readonly PersonView[], entries: readonly BoardEntry[]): Promise<BoardWorkspace[]> {
  const names = new Map(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
  const links = new Map<string, Map<string, BoardPullRequest[]>>();
  await Promise.all([...new Set(entries.map(({ workspace }) => workspace.projectId))].map(async (projectId) => {
    // A project whose links cannot be read leaves them out of its rows.
    try { links.set(projectId, await projectPullRequests(env, projectId)); }
    catch (error) { console.warn(JSON.stringify({ event: 'board_pull_requests_unread', projectId, error: error instanceof Error ? error.message : String(error) })); }
  }));
  const workspaceNames = new Map(directory.workspaces.map((workspace) => [workspace.id, workspace.name]));
  return entries.map(({ workspace, row, waiting, state, since, needsYou }): BoardWorkspace => {
    const waits = waitingOn(state, waiting);
    const holders = (row?.holders ?? []).map((principalId) => line(names.get(principalId) ?? principalId, NAME_CHARACTERS));
    const step = row?.goal?.step;
    const parent = workspace.relations?.stackedOn;
    const linked = links.get(workspace.projectId);
    return {
      projectId: workspace.projectId, workspaceId: workspace.id, name: line(workspace.name, NAME_CHARACTERS), phase: workspace.phase ?? null,
      ...(workspace.lifecycle === 'active' ? {} : { lifecycle: workspace.lifecycle }),
      state, stateText: WORKSPACE_STATE_TEXT[state], needsYou, ...(waits ? { waitingOn: waits } : {}), since,
      heldBy: holders.length > ROW_HOLDERS ? [...holders.slice(0, ROW_HOLDERS - 1), `and ${holders.length - ROW_HOLDERS + 1} more`] : holders,
      ...(row?.goal ? { goal: line(row.goal.title, TITLE_CHARACTERS), ...(row.goal.total > 0 ? { requirements: { met: row.goal.met, total: row.goal.total } } : {}) } : {}), ...(step ? { step } : {}),
      // `messagePreview` ends a cut message with "…" at its limit.
      ...(row?.preview ? { lastMessage: { text: row.preview, ...(row.preview.length >= WORKSPACE_PREVIEW_MAX - 1 && row.preview.endsWith('…') ? { cutTo: row.preview.length - 1 } : {}) } } : {}),
      ...(parent ? { stackedOn: { workspaceId: parent, name: line(workspaceNames.get(parent) ?? parent, NAME_CHARACTERS) } } : {}),
      ...(linked ? pullRequests(linked.get(workspace.id) ?? []) : {}),
      url: workspaceUrl(env, workspace.projectId, workspace.id),
    };
  });
}

/** The board `viewer` sees through a device of `scope`; null when `projectId` is not a project they see there. */
export async function readBoard(env: Env, viewer: ProjectViewer, scope: DeviceScope, input: { projectId?: string; offset?: number }): Promise<Board | null> {
  const [shown, people] = await Promise.all([
    accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople(),
  ]);
  const { directory } = shown;
  const now = Date.now();
  const covered = boardProjects(directory, scope, input.projectId);
  if (input.projectId !== undefined && covered.length === 0) return null;
  const projects = new Map(covered.map((project) => [project.id, { project, open: 0, archived: 0 }]));
  const totals: Record<BoardState, number> = { working: 0, person_turn: 0, question: 0, approval: 0, conflict: 0, failed: 0, not_started: 0 };
  for (const workspace of directory.workspaces) {
    const listed = projects.get(workspace.projectId);
    if (listed && workspace.kind === 'worktree' && (workspace.lifecycle === 'archived' || workspace.lifecycle === 'archiving')) listed.archived += 1;
  }
  const entries = boardEntries(shown, covered, viewer.principalId, botSponsors(people), now);
  for (const { project, state } of entries) {
    const listed = projects.get(project.id);
    if (listed) listed.open += 1;
    totals[state] += 1;
  }
  entries.sort((left, right) => Number(right.needsYou) - Number(left.needsYou) || (right.since ?? '').localeCompare(left.since ?? ''));
  const offset = input.offset ?? 0;
  const rowed = await boardWorkspaces(env, shown, people, entries.slice(offset, offset + PAGE_WORKSPACES));
  const listed = [...projects.values()].sort((left, right) => right.open - left.open);
  const summary = {
    asOf: new Date(now).toISOString(), open: entries.length, needsYou: entries.filter((entry) => entry.needsYou).length, totals,
    projects: listed.slice(0, LISTED_PROJECTS).map(({ project, open, archived }) => ({ projectId: project.id, name: line(project.name, NAME_CHARACTERS), open, archived })),
    moreProjects: Math.max(0, listed.length - LISTED_PROJECTS),
  };
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify(summary)).byteLength;
  const workspaces: BoardWorkspace[] = [];
  for (const row of rowed) {
    bytes += encoder.encode(JSON.stringify(row)).byteLength + 1;
    // A page has at least one row, whatever its size, so the next offset always moves on.
    if (bytes > PAGE_BYTES && workspaces.length > 0) break;
    workspaces.push(row);
  }
  const next = offset + workspaces.length;
  return { ...summary, nextOffset: next < entries.length ? next : null, workspaces };
}

/** `deviceId`: the connection that asks, which the link of a wait asked for here reads through. */
export function boardCloudProcedures(env: Env, viewer: ProjectViewer, scope: DeviceScope, deviceId: string) {
  const board = serverRpc.context<GitSpaceRpcContext>().implement(boardContract).handler(async ({ input, errors }) => {
    try {
      const read = await readBoard(env, viewer, scope, input);
      return read === null ? err(errors.ProjectNotFound({ projectId: input.projectId ?? '' })) : ok(read);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read the board', message: error instanceof Error ? error.message : String(error) })); }
  });
  const waitFor = serverRpc.context<GitSpaceRpcContext>().implement(waitForContract).handler(async ({ input, errors }) => {
    try {
      const { handle, cancel, ...request } = input;
      if (cancel && handle === undefined) return err(errors.WaitRefused({ message: 'Give the handle of the wait to cancel.' }));
      if (handle !== undefined && (request.projectId ?? request.workspaceIds ?? request.until ?? request.all ?? request.timeoutSeconds) !== undefined) {
        return err(errors.WaitRefused({ message: 'A handle goes on with a wait as it was asked: leave out what it waits for, or leave out the handle to start another.' }));
      }
      if (request.workspaceIds && (request.workspaceIds.length === 0 || request.workspaceIds.length > BOARD_WATCH_WORKSPACES_MAX)) return err(errors.WaitRefused({ message: `Name 1 to ${BOARD_WATCH_WORKSPACES_MAX} workspaceIds, or leave them out to watch every workspace.` }));
      const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
      const caller = await waitCaller(env, viewer, scope);
      const reply = await acrossRelease(async () => handle === undefined ? index.openWait(caller, request)
        : cancel ? index.cancelWait(handle, viewer) : index.holdWait(handle, caller, request.callSeconds ?? WAIT_CALL_SECONDS));
      switch (reply.status) {
        case 'answer': {
          const { answer } = reply;
          return ok(answer.handle === undefined ? answer : { ...answer, command: await waitCommand(env, answer.handle, deviceId, answer.until) });
        }
        case 'project-not-found': return err(errors.ProjectNotFound({ projectId: reply.projectId }));
        case 'workspace-not-found': return err(errors.WorkspaceNotFound({ workspaceId: reply.workspaceId }));
        case 'wait-not-found': return err(errors.WaitNotFound({ handle: handle ?? '' }));
        case 'refused': return err(errors.WaitRefused({ message: reply.message }));
      }
    } catch (error) { return err(errors.OperationFailed({ operation: 'wait for the board', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { board, waitFor };
}

/** `workspace.search`: which workspace has the context, for a device of `scope`. */
export function searchProcedure(env: Env, viewer: ProjectViewer, scope: DeviceScope) {
  return serverRpc.context<GitSpaceRpcContext>().implement(searchWorkspacesContract).handler(async ({ input, errors }) => {
    try { return ok((await searchWorkspaces(env, viewer, scope, input.query.slice(0, WORKSPACE_SEARCH_MAX), input.projectId)).slice(0, input.limit ?? FOUND_WORKSPACES)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'search the workspaces', message: error instanceof Error ? error.message : String(error) })); }
  });
}
