import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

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

/** The workspace path of a path Git listed in a repository, for showing it. Unlike `workspacePathOf` it checks nothing:
 * Git also lists folders ending in `/` and names no workspace path may have (`a\b`), and one of them never stops a
 * report of the others. Not for deciding which file a request reaches. */
export function listedPathOf(repo: WorkspaceRepository, listed: string): string {
  return repo.path === '.' ? listed : `${repo.path}/${listed}`;
}

/** The folder a repository is checked out at, under the workspace's root folder. */
export function checkoutRootOf(list: readonly WorkspaceRepository[], root: string, repoId: string): string {
  const repo = list.find(entry => entry.repoId === repoId);
  if (!repo) throw new WorkspaceRepositoryPathError(repoId, 'names no repository of the workspace');
  const parts = segments(repo.path);
  return parts.length ? `${root.replace(/\/+$/u, '')}/${parts.join('/')}` : root;
}

/** A new workspace's repositories: `selected` (project repository ids; every project repository when omitted), in the
 * project's order. One repository sits at `.`; several each sit in a one-segment subfolder: the entry's `path` when the
 * project recorded one, else the repository's name (the last segment of its URL, without `.git`; its id when it has no
 * URL), with `-2`, `-3`, … on a collision. */
export function workspaceLayoutOf(project: readonly { id: string; url: string | null; path: string }[], selected?: readonly string[]): WorkspaceRepository[] {
  if (selected) {
    if (!selected.length) throw new Error('Choose at least one repository for the workspace');
    const unknown = selected.filter(id => !project.some(entry => entry.id === id));
    if (unknown.length) throw new Error(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a repository of the project; it has ${project.map(entry => entry.id).join(', ')}`);
    if (new Set(selected).size !== selected.length) throw new Error('Choose each repository once');
  }
  const chosen = selected ? project.filter(entry => selected.includes(entry.id)) : [...project];
  if (chosen.length === 1) return workspaceRepositories({ repositories: [{ repoId: chosen[0]!.id, path: '.' }] });
  const taken = new Set<string>();
  const list = chosen.map(entry => {
    const name = entry.path !== '.' ? entry.path : entry.url?.replace(/\/+$/u, '').replace(/\.git$/u, '').split(/[/:]/u).pop() || entry.id;
    if (segments(name).length !== 1) throw new WorkspaceRepositoryPathError(name, 'is not one folder name');
    let path = name;
    for (let suffix = 2; taken.has(path); suffix += 1) path = `${name}-${suffix}`;
    taken.add(path);
    return { repoId: entry.id, path };
  });
  return workspaceRepositories({ repositories: list });
}

/** Hex digits of an extra repository's name: a 128-bit SHA-256 prefix. `repo-` and 32 digits make 37 characters,
 * within the 63 Artifacts allows a namespace name (its documented limits give no separate bound for repository names). */
const EXTRA_REPOSITORY_DIGITS = 32;
/** The Artifacts repository holding one of a workspace's repositories: `workspace-<workspaceId>` for the list's first,
 * `repo-<digest>` for any other, the digest of the JSON pair `[workspaceId, repoId]`. The name carries no identity:
 * nothing parses a `repo-` name, and a request about one names its workspace. */
export function artifactsRepositoryOf(list: readonly WorkspaceRepository[], workspaceId: string, repoId: string): string {
  if (!list.some(repo => repo.repoId === repoId)) throw new Error(`${repoId} names no repository of the workspace`);
  if (list[0]?.repoId === repoId) return `workspace-${workspaceId}`;
  return `repo-${bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([workspaceId, repoId])))).slice(0, EXTRA_REPOSITORY_DIGITS)}`;
}
