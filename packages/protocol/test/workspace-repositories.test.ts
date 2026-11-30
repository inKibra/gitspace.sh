import { describe, expect, it } from 'bun:test';
import { checkoutRootOf, locate, workspacePathOf, workspaceRepositories, WorkspaceRepositoryPathError } from '../src/workspace-repositories.js';

/** A small seeded generator, so a failure names its seed. */
function randomPaths(seed: number, count: number): string[] {
  let state = seed;
  const next = (limit: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state % limit;
  };
  const names = ['src', 'a', 'b.ts', '.github', '.gitignore', 'x y', 'ünï', 'node_modules', '...', 'git', '.agents'];
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(5) }, () => names[next(names.length)]).join('/'));
}

describe('workspace repositories', () => {
  const single = workspaceRepositories({});
  const two = workspaceRepositories({ repositories: [{ repoId: 'web', path: 'apps/web' }, { repoId: 'api', path: 'api' }] });

  it('is the identity for a workspace without a list, its one repository at .', () => {
    expect(single).toEqual([{ repoId: 'origin', path: '.' }]);
    for (const path of ['.', ...randomPaths(7, 500)]) {
      const located = locate(single, path);
      expect(located).toEqual({ repo: single[0]!, repoPath: path });
      expect(workspacePathOf(single[0]!, path)).toBe(path);
    }
    for (const root of ['/work/acme', '/work/acme/', 'C:/work/acme']) expect(checkoutRootOf(single, root, 'origin')).toBe(root);
  });

  it('maps paths under each subfolder repository and back, leaving the plain folder above them unowned', () => {
    expect(locate(two, 'apps/web/src/index.ts')).toEqual({ repo: two[0]!, repoPath: 'src/index.ts' });
    expect(locate(two, 'apps/web')).toEqual({ repo: two[0]!, repoPath: '.' });
    expect(locate(two, 'api/README.md')).toEqual({ repo: two[1]!, repoPath: 'README.md' });
    // A sibling sharing a prefix is not inside the mount.
    expect(locate(two, 'apps/webby/x')).toBeNull();
    expect(locate(two, 'apis')).toBeNull();
    expect(locate(two, 'apps')).toBeNull();
    expect(locate(two, '.')).toBeNull();
    expect(workspacePathOf(two[0]!, 'src/index.ts')).toBe('apps/web/src/index.ts');
    expect(workspacePathOf(two[0]!, '.')).toBe('apps/web');
    for (const path of randomPaths(11, 200)) for (const repo of two) {
      const back = workspacePathOf(repo, path);
      expect(locate(two, back)).toEqual({ repo, repoPath: path });
    }
    expect(checkoutRootOf(two, '/work/acme/', 'web')).toBe('/work/acme/apps/web');
    expect(checkoutRootOf(two, '/work/acme', 'api')).toBe('/work/acme/api');
    expect(() => checkoutRootOf(two, '/work/acme', 'origin')).toThrow(WorkspaceRepositoryPathError);
  });

  it('rejects escaping, absolute and .git paths, repeated ids and nested or overlapping mounts', () => {
    for (const path of ['..', 'api/../web', '/etc', '', 'a//b', './a', 'a/.', 'C:/x', 'a\\b', '.git', 'api/.git/config'])
      expect(() => locate(two, path)).toThrow(WorkspaceRepositoryPathError);
    expect(() => workspacePathOf(two[1]!, '../web/x')).toThrow(WorkspaceRepositoryPathError);
    expect(() => workspacePathOf(single[0]!, '.git/HEAD')).toThrow(WorkspaceRepositoryPathError);
    for (const repositories of [
      [{ repoId: 'a', path: 'apps' }, { repoId: 'b', path: 'apps/web' }],
      [{ repoId: 'a', path: 'apps/web' }, { repoId: 'b', path: 'apps' }],
      [{ repoId: 'a', path: 'api' }, { repoId: 'b', path: 'api' }],
      [{ repoId: 'a', path: '.' }, { repoId: 'b', path: 'api' }],
      [{ repoId: 'a', path: 'api' }, { repoId: 'a', path: 'web' }],
      [{ repoId: 'a', path: '../outside' }],
      [{ repoId: 'a', path: '/abs' }],
      [{ repoId: 'a', path: 'x/.git' }],
    ]) expect(() => workspaceRepositories({ repositories })).toThrow(WorkspaceRepositoryPathError);
    expect(workspaceRepositories({ repositories: [{ repoId: 'a', path: 'apps/web' }, { repoId: 'b', path: 'apps/webby' }] })).toHaveLength(2);
  });
});
