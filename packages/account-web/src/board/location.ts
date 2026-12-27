import { BOARD_GROUP_PARAM, BOARD_PROJECTS_PARAM, navigateProductUrl, setProductRoute, withoutWorkspaceLink } from '../routes.js';
import { GROUP_BYS, type SidebarGroupBy } from '../sidebar/rows.js';

/** What the board shows: the columns' grouping and the picked projects (none: all). */
export type BoardState = { group: SidebarGroupBy; projects: readonly string[] };

/** The board as its URL says it: the grouping and the picked projects, each null where the URL names none. */
export function readBoardLocation({ searchParams }: Pick<URL, 'searchParams'>): { group: SidebarGroupBy | null; projects: readonly string[] | null } {
  return {
    group: GROUP_BYS.find((option) => option.id === searchParams.get(BOARD_GROUP_PARAM))?.id ?? null,
    projects: searchParams.get(BOARD_PROJECTS_PARAM)?.split(',').filter(Boolean) ?? null,
  };
}

function withBoard(url: URL, { group, projects }: BoardState): URL {
  url.searchParams.set(BOARD_GROUP_PARAM, group);
  if (projects.length) url.searchParams.set(BOARD_PROJECTS_PARAM, projects.join(','));
  else url.searchParams.delete(BOARD_PROJECTS_PARAM);
  return url;
}

/** Opens the board as `state` says; it has the whole page. */
export function openBoard(state: BoardState): void {
  navigateProductUrl(withBoard(withoutWorkspaceLink(setProductRoute(new URL(window.location.href), 'board')), state));
}

/** Rewrites the open board's grouping or project pick, in place. */
export function setBoard(state: BoardState): void {
  navigateProductUrl(withBoard(new URL(window.location.href), state), 'replace');
}

/** Folds the board, or the Inbox, back to the list with `open` open (null: none, the list alone). */
export function foldBoard(open: { projectId: string; workspaceId: string } | null): void {
  const url = setProductRoute(new URL(window.location.href), 'agent');
  if (open) {
    url.searchParams.set('project', open.projectId);
    url.searchParams.set('workspace', open.workspaceId);
  }
  navigateProductUrl(url);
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
