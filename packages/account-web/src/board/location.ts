import { BOARD_GROUP_PARAM, BOARD_PROJECTS_PARAM, BOARD_VIEW_PARAM, navigateProductUrl, setProductRoute, withoutWorkspaceLink } from '../routes.js';
import { GROUP_BYS, type SidebarGroupBy } from '../sidebar/rows.js';
import { PHONE_WIDTH } from './beside.js';

/** The Board's two views: what waits for the person looking, as a list; or every workspace, as columns. */
export type BoardView = 'waits' | 'all';

/** The board as its URL says it: its view, and the grouping and the picked projects (null: the URL names none). A URL
 * that names a grouping shows the columns. */
export type BoardLocation = { view: BoardView; group: SidebarGroupBy | null; projects: readonly string[] | null };

/** What the board shows: its view, the columns' grouping and the picked projects (none: all). */
export type BoardState = { view: BoardView; group: SidebarGroupBy; projects: readonly string[] };

export function readBoardLocation(url: Pick<URL, 'searchParams'>): BoardLocation {
  const params = url.searchParams;
  const projects = params.get(BOARD_PROJECTS_PARAM);
  return {
    // An address from when the board had a graph names it with `show`; it opens the columns.
    view: params.has(BOARD_GROUP_PARAM) || params.has(BOARD_VIEW_PARAM) ? 'all' : 'waits',
    group: GROUP_BYS.find((option) => option.id === params.get(BOARD_GROUP_PARAM))?.id ?? null,
    projects: projects === null ? null : projects.split(',').filter(Boolean),
  };
}

function withBoard(url: URL, state: BoardState): URL {
  if (state.view === 'all') url.searchParams.set(BOARD_GROUP_PARAM, state.group);
  else url.searchParams.delete(BOARD_GROUP_PARAM);
  if (state.projects.length) url.searchParams.set(BOARD_PROJECTS_PARAM, state.projects.join(','));
  else url.searchParams.delete(BOARD_PROJECTS_PARAM);
  url.searchParams.delete(BOARD_VIEW_PARAM);
  return url;
}

/** Opens the board as `state` says; the workspace on screen stays open beside it. */
export function openBoard(state: BoardState): void {
  navigateProductUrl(withBoard(setProductRoute(new URL(window.location.href), 'board'), state));
}

/** Rewrites the open board's view, grouping or project pick, in place. */
export function setBoard(state: BoardState): void {
  navigateProductUrl(withBoard(new URL(window.location.href), state), 'replace');
}

/** Folds the board back to the list with `open` open: the workspace that was beside the board, the last one opened, or
 * the first on the board (null: none, the list alone). */
export function foldBoard(open: { projectId: string; workspaceId: string } | null): void {
  const url = setProductRoute(new URL(window.location.href), 'agent');
  if (open) {
    url.searchParams.set('project', open.projectId);
    url.searchParams.set('workspace', open.workspaceId);
  }
  navigateProductUrl(url);
}

function withoutWorkspace(url: URL): URL {
  url.searchParams.delete('project');
  url.searchParams.delete('workspace');
  return withoutWorkspaceLink(url);
}

/** Opens a workspace beside the board, or a project's own agent (`workspaceId` null): at a question's card, or with its
 * Environment panel or what there is to review open. */
export function openBeside(projectId: string, workspaceId: string | null, at: { question: string | null; panel: 'environment' | 'review' | null } | null = null, history: 'push' | 'replace' = 'push'): void {
  const url = withoutWorkspace(new URL(window.location.href));
  url.searchParams.set('project', projectId);
  if (workspaceId !== null) url.searchParams.set('workspace', workspaceId);
  if (at?.question) url.searchParams.set('question', at.question);
  if (at?.panel) url.searchParams.set('panel', at.panel);
  navigateProductUrl(url, history);
}

/** Closes the workspace beside the board: the columns take the room. On a phone, where the board and the workspace each
 * fill the page, the view one came from shows again. */
export function closeBeside(): void {
  const url = withoutWorkspace(new URL(window.location.href));
  const { view, projects } = readBoardLocation(url);
  navigateProductUrl(view === 'all' || window.innerWidth < PHONE_WIDTH ? url : withBoard(url, { view: 'all', group: readGroupBy(), projects: projects ?? readPicked() }));
}

const GROUP_BY_KEY = 'gitspace.sidebar.groupBy';

/** The grouping this browser last chose for the list and the columns. */
export function readGroupBy(): SidebarGroupBy {
  if (typeof window === 'undefined') return 'project';
  let stored: string | null = null;
  try { stored = window.localStorage.getItem(GROUP_BY_KEY); } catch { /* private mode */ }
  return GROUP_BYS.find((option) => option.id === stored)?.id ?? 'project';
}

export function storeGroupBy(group: SidebarGroupBy): void {
  try { window.localStorage.setItem(GROUP_BY_KEY, group); } catch { /* private mode */ }
}

const PICKED_KEY = 'gitspace.sidebar.projects';

/** The projects this browser's Project filter last picked; missing, malformed or unreadable storage picks none. */
export function readPicked(): readonly string[] {
  if (typeof window === 'undefined') return [];
  let parsed: unknown = null;
  try { parsed = JSON.parse(window.localStorage.getItem(PICKED_KEY) ?? 'null'); } catch { /* private mode or malformed */ }
  return Array.isArray(parsed) ? parsed.filter((id: unknown): id is string => typeof id === 'string') : [];
}

export function storePicked(projects: readonly string[]): void {
  try { window.localStorage.setItem(PICKED_KEY, JSON.stringify(projects)); } catch { /* private mode */ }
}
