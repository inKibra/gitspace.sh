// The board (`board`, `gitspace_board` over MCP): every open workspace the caller sees, its state and what it waits on, a
// page of rows at a time. It reads stored rows only: the directory and status rows the caller's own tabs get
// (`viewerDirectory`, cut to the device's scope), the team's names, and the pull-request links of the projects on the
// page. No workspace object is called. Every text is cut and a page is bounded in bytes.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { scopeAllowsProject, type DeviceScope, type GitSpaceRpcContext } from '@gitspace/protocol';
import { waitingItemAddressed, WORKSPACE_PREVIEW_MAX, type WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { botSponsors } from '@gitspace/protocol/bots';
import { boardContract, type Board, type BoardWorkspace } from '@gitspace/protocol/rpc-contract';
import { WORKSPACE_STATE_TEXT, workspaceState, type BoardPullRequest, type BoardState } from '@gitspace/protocol-runtime/workspace-board';
import { askedItem, emptyWaiting, questionHead, type WorkspaceWaiting } from '@gitspace/protocol-workspace';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import { openWorktree, projectPullRequests } from './workspace-board.js';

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
const NAME_CHARACTERS = 80;
const TITLE_CHARACTERS = 120;

/** `text` on one line, at most `max` characters, a cut one ending with "…". */
function line(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The open item `state` names, else the oldest one (a machine's failed setup leaves the state as it is). */
function waitingOn(state: BoardState, waiting: WorkspaceWaiting): BoardWorkspace['waitingOn'] {
  const named = state === 'question' || state === 'approval' ? askedItem(waiting)
    : state === 'conflict' || state === 'failed' ? waiting.items.find((item) => item.kind === state) : null;
  const item = named ?? waiting.items[0];
  if (!item) return undefined;
  const title = line(item.title, TITLE_CHARACTERS);
  const more = waiting.items.length + waiting.more - 1;
  return { kind: item.kind, title, ...(title.length === TITLE_CHARACTERS && item.characters > TITLE_CHARACTERS ? { characters: item.characters } : {}), ...(more > 0 ? { more } : {}) };
}

/** Open and draft pull requests, then merged and closed ones, each in the order they were linked. */
function pullRequests(pulls: readonly BoardPullRequest[]): Pick<BoardWorkspace, 'pullRequests' | 'morePullRequests'> {
  const done = (pull: BoardPullRequest) => Number(pull.state === 'merged' || pull.state === 'closed');
  const more = pulls.length - ROW_PULL_REQUESTS;
  return { pullRequests: pulls.toSorted((left, right) => done(left) - done(right)).slice(0, ROW_PULL_REQUESTS), ...(more > 0 ? { morePullRequests: more } : {}) };
}

/** The board `viewer` sees through a device of `scope`; null when `projectId` is not a project they see there. */
export async function readBoard(env: Env, viewer: ProjectViewer, scope: DeviceScope, input: { projectId?: string; offset?: number }): Promise<Board | null> {
  const [{ directory, rows }, people] = await Promise.all([
    accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople(),
  ]);
  const now = Date.now();
  const projects = new Map(directory.projects.filter((project) => scopeAllowsProject(scope, project.id) && project.lifecycle !== 'deleting'
    && (input.projectId === undefined ? project.archivedAt === null : project.id === input.projectId)).map((project) => [project.id, { project, open: 0, archived: 0 }]));
  if (input.projectId !== undefined && projects.size === 0) return null;
  const names = new Map(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
  const sponsors = botSponsors(people);
  const status = new Map(rows.map((row): [string, WorkspaceStatusRow] => [row.workspaceId, row]));
  const totals: Record<BoardState, number> = { working: 0, person_turn: 0, question: 0, approval: 0, conflict: 0, failed: 0, not_started: 0 };
  const entries = directory.workspaces.flatMap((workspace) => {
    const listed = projects.get(workspace.projectId);
    if (!listed || workspace.kind !== 'worktree') return [];
    if (workspace.lifecycle === 'archived' || workspace.lifecycle === 'archiving') listed.archived += 1;
    if (!openWorktree(workspace)) return [];
    listed.open += 1;
    const row = status.get(workspace.id) ?? null;
    const waiting = row?.waiting ?? emptyWaiting;
    const asked = askedItem(waiting);
    const state = workspaceState(row?.status ?? null, asked && questionHead(asked).kind);
    totals[state] += 1;
    const reader = { principalId: viewer.principalId, role: listed.project.viewerRole, sponsors };
    const held = row?.holders?.includes(viewer.principalId) === true && state !== 'working' && state !== 'not_started';
    return [{ workspace, row, waiting, state, since: row?.since ?? null, needsYou: held || (row !== null && waiting.items.some((item) => waitingItemAddressed(reader, row, item, now))) }];
  });
  entries.sort((left, right) => Number(right.needsYou) - Number(left.needsYou) || (right.since ?? '').localeCompare(left.since ?? ''));
  const offset = input.offset ?? 0;
  const candidates = entries.slice(offset, offset + PAGE_WORKSPACES);
  const links = new Map<string, Map<string, BoardPullRequest[]>>();
  await Promise.all([...new Set(candidates.map(({ workspace }) => workspace.projectId))].map(async (projectId) => {
    // A project whose links cannot be read leaves them out of its rows.
    try { links.set(projectId, await projectPullRequests(env, projectId)); }
    catch (error) { console.warn(JSON.stringify({ event: 'board_pull_requests_unread', projectId, error: error instanceof Error ? error.message : String(error) })); }
  }));
  const workspaceNames = new Map(directory.workspaces.map((workspace) => [workspace.id, workspace.name]));
  const rowed = candidates.map(({ workspace, row, waiting, state, since, needsYou }): BoardWorkspace => {
    const waits = waitingOn(state, waiting);
    const holders = (row?.holders ?? []).map((principalId) => line(names.get(principalId) ?? principalId, NAME_CHARACTERS));
    const step = row?.goal?.step;
    const parent = workspace.relations?.stackedOn;
    const linked = links.get(workspace.projectId);
    const url = new URL('/', env.ACCOUNT_URL);
    url.searchParams.set('project', workspace.projectId);
    url.searchParams.set('workspace', workspace.id);
    return {
      projectId: workspace.projectId, workspaceId: workspace.id, name: line(workspace.name, NAME_CHARACTERS), phase: workspace.phase ?? null,
      ...(workspace.lifecycle === 'active' ? {} : { lifecycle: workspace.lifecycle }),
      state, stateText: WORKSPACE_STATE_TEXT[state], needsYou, ...(waits ? { waitingOn: waits } : {}), since,
      heldBy: holders.length > ROW_HOLDERS ? [...holders.slice(0, ROW_HOLDERS - 1), `and ${holders.length - ROW_HOLDERS + 1} more`] : holders,
      ...(row?.goal ? { goal: line(row.goal.title, TITLE_CHARACTERS) } : {}), ...(step ? { step } : {}),
      // `messagePreview` ends a cut message with "…" at its limit.
      ...(row?.preview ? { lastMessage: { text: row.preview, ...(row.preview.length >= WORKSPACE_PREVIEW_MAX - 1 && row.preview.endsWith('…') ? { cutTo: row.preview.length - 1 } : {}) } } : {}),
      ...(parent ? { stackedOn: { workspaceId: parent, name: line(workspaceNames.get(parent) ?? parent, NAME_CHARACTERS) } } : {}),
      ...(linked ? pullRequests(linked.get(workspace.id) ?? []) : {}),
      url: url.href,
    };
  });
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

export function boardCloudProcedures(env: Env, viewer: ProjectViewer, scope: DeviceScope) {
  const board = serverRpc.context<GitSpaceRpcContext>().implement(boardContract).handler(async ({ input, errors }) => {
    try {
      const read = await readBoard(env, viewer, scope, input);
      return read === null ? err(errors.ProjectNotFound({ projectId: input.projectId ?? '' })) : ok(read);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read the board', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { board };
}
