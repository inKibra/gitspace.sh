/** Where each of a workspace's repositories sits in it. A workspace without a list is its one repository, `'origin'`,
 * at `.`: every path in the workspace is the same path in that repository. Paths are `/`-separated and relative. */
export interface WorkspaceRepository {
  repoId: string;
  /** The repository's folder in the workspace: `.` for the only one, otherwise a subfolder. */
  path: string;
}

/** A workspace path that lies inside one of its repositories. */
export interface LocatedPath {
  repo: WorkspaceRepository;
  /** The path inside the repository: `.` for its root. */
  repoPath: string;
}

export class WorkspaceRepositoryPathError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`Workspace repository path ${JSON.stringify(path)} ${reason}`);
    this.name = 'WorkspaceRepositoryPathError';
  }
}

/** The path's segments; `.` alone has none. Rejects absolute paths, empty, `.` and `..` segments, and `.git`. */
function segments(path: string): string[] {
  if (path === '.') return [];
  if (path === '' || path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/u.test(path)) throw new WorkspaceRepositoryPathError(path, 'is not a relative path');
  const parts = path.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new WorkspaceRepositoryPathError(path, `has a "${part}" segment`);
    if (part === '.git') throw new WorkspaceRepositoryPathError(path, 'reaches into .git');
  }
  return parts;
}

/** `inner` lies at or below `outer`. */
function within(outer: readonly string[], inner: readonly string[]): boolean {
  return outer.every((part, index) => inner[index] === part);
}

/** The workspace's repositories, checked: ids are unique, and no mount lies inside another. */
export function workspaceRepositories(definition: { repositories?: readonly WorkspaceRepository[] }): WorkspaceRepository[] {
  const list = definition.repositories ?? [{ repoId: 'origin', path: '.' }];
  const ids = new Set<string>();
  const mounts: string[][] = [];
  for (const repo of list) {
    if (!repo.repoId || ids.has(repo.repoId)) throw new WorkspaceRepositoryPathError(repo.path, `has a missing or repeated id ${JSON.stringify(repo.repoId)}`);
    ids.add(repo.repoId);
    const parts = segments(repo.path);
    if (mounts.some(other => within(other, parts) || within(parts, other))) throw new WorkspaceRepositoryPathError(repo.path, 'overlaps another repository');
    mounts.push(parts);
  }
  return [...list];
}

/** The repository holding a workspace path, and the path inside it; null when the path is outside every repository
 * (the plain folder above subfolder repositories). */
export function locate(list: readonly WorkspaceRepository[], workspacePath: string): LocatedPath | null {
  const parts = segments(workspacePath);
  for (const repo of list) {
    const mount = segments(repo.path);
    if (within(mount, parts)) return { repo, repoPath: parts.length === mount.length ? '.' : parts.slice(mount.length).join('/') };
  }
  return null;
}

/** The workspace path of a path inside a repository. */
export function workspacePathOf(repo: WorkspaceRepository, repoPath: string): string {
  const parts = [...segments(repo.path), ...segments(repoPath)];
  return parts.length ? parts.join('/') : '.';
}

/** The folder a repository is checked out at, under the workspace's root folder. */
export function checkoutRootOf(list: readonly WorkspaceRepository[], root: string, repoId: string): string {
  const repo = list.find(entry => entry.repoId === repoId);
  if (!repo) throw new WorkspaceRepositoryPathError(repoId, 'names no repository of the workspace');
  const parts = segments(repo.path);
  return parts.length ? `${root.replace(/\/+$/u, '')}/${parts.join('/')}` : root;
}
