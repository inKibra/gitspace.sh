import { BOARD_PROJECTS_PARAM, navigateProductUrl, setProductRoute, withoutWorkspaceLink } from '../routes.js';

/** The projects the board shows, as its URL says it; null where the URL names none. */
export function readBoardProjects({ searchParams }: Pick<URL, 'searchParams'>): readonly string[] | null {
  return searchParams.get(BOARD_PROJECTS_PARAM)?.split(',').filter(Boolean) ?? null;
}

function withProjects(url: URL, projects: readonly string[]): URL {
  if (projects.length) url.searchParams.set(BOARD_PROJECTS_PARAM, projects.join(','));
  else url.searchParams.delete(BOARD_PROJECTS_PARAM);
  return url;
}

/** Opens the board on `projects` (none: all); it has the whole page. */
export function openBoard(projects: readonly string[]): void {
  navigateProductUrl(withProjects(withoutWorkspaceLink(setProductRoute(new URL(window.location.href), 'board')), projects));
}

/** Rewrites the open board's project pick, in place. */
export function setBoard(projects: readonly string[]): void {
  navigateProductUrl(withProjects(new URL(window.location.href), projects), 'replace');
}

/** Folds the board, or the Inbox, back to the list with `open` open (null: none, the projects beside the list). */
export function foldBoard(open: { projectId: string; workspaceId: string } | null): void {
  const url = setProductRoute(new URL(window.location.href), open ? 'agent' : 'projects');
  if (open) {
    url.searchParams.set('project', open.projectId);
    url.searchParams.set('workspace', open.workspaceId);
  }
  navigateProductUrl(url);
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
