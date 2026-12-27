import { describe, expect, it } from 'vitest';
import { cloudRepositoryTree, type CloudCheckout } from '../src/cloud-repository.js';
import { GitObjects } from '../src/git-object-cache.js';

function fakeCheckout(trees: Record<string, ArtifactsTreeEntry[]>, opts: { worktree?: string; head?: string; index?: string; repoPath?: string } = {}): { checkout: CloudCheckout; reads: string[] } {
  const reads: string[] = [];
  const head = opts.head ?? 't-root';
  const index = opts.index ?? head;
  const worktree = opts.worktree ?? head;
  const reader = {
    readTree: async (oid: string) => { reads.push(oid); return trees[oid] ?? null; },
    readCommit: async () => null,
    readBlob: async () => null,
    log: async () => [],
    close: async () => undefined,
  };
  const objects = new GitObjects(reader as never, 'test-repo');
  const repo = { repoId: 'origin', path: opts.repoPath ?? '.' };
  const checkout: CloudCheckout = {
    source: { identity: { projectId: 'proj-1', spaceId: 'space-1', workspaceId: 'space-1' } } as never,
    list: [repo],
    generation: 3,
    repositories: [{
      repo,
      objects,
      checkpoint: {},
      headCommit: 'a'.repeat(40),
      baseCommit: 'a'.repeat(40),
      began: false,
      baseRef: null,
      head,
      index,
      worktree,
      base: head,
    }],
  };
  return { checkout, reads };
}

describe('cloudRepositoryTree shallow mode', () => {
  it('reads only the requested directory level without recursing into clean subtrees', async () => {
    const trees: Record<string, ArtifactsTreeEntry[]> = {
      't-root': [
        { name: 'README.md', type: 'blob', mode: '100644', hash: 'b-readme' },
        { name: 'packages', type: 'tree', mode: '040000', hash: 't-packages' },
        { name: 'deploy', type: 'tree', mode: '040000', hash: 't-deploy' },
      ],
      't-packages': [
        { name: 'banking', type: 'tree', mode: '040000', hash: 't-banking' },
        { name: 'platform', type: 'tree', mode: '040000', hash: 't-platform' },
      ],
      't-banking': [
        { name: 'svc-auth.ts', type: 'blob', mode: '100644', hash: 'b-auth' },
      ],
      't-platform': [],
      't-deploy': [],
    };
    const { checkout, reads } = fakeCheckout(trees);

    const rootEntries = await cloudRepositoryTree(checkout, 'current', null, true);
    expect(rootEntries.map(e => `${e.kind}:${e.path}:${e.status}`)).toEqual([
      'directory:deploy:clean',
      'directory:packages:clean',
      'file:README.md:clean',
    ]);
    // Never walked into packages/, banking/, platform/, or deploy/
    expect(reads).toEqual(['t-root']);

    const pkgEntries = await cloudRepositoryTree(checkout, 'current', 'packages', true);
    expect(pkgEntries.map(e => `${e.kind}:${e.path}:${e.status}`)).toEqual([
      'directory:packages/banking:clean',
      'directory:packages/platform:clean',
    ]);
    expect(reads).not.toContain('t-banking');
    expect(reads).not.toContain('t-deploy');
  });

  it('includes deep changed files and propagates dirty status to root directories', async () => {
    const trees: Record<string, ArtifactsTreeEntry[]> = {
      't-root-old': [
        { name: 'README.md', type: 'blob', mode: '100644', hash: 'b-readme' },
        { name: 'packages', type: 'tree', mode: '040000', hash: 't-pkg-old' },
        { name: 'unchanged', type: 'tree', mode: '040000', hash: 't-unchanged' },
      ],
      't-root-new': [
        { name: 'README.md', type: 'blob', mode: '100644', hash: 'b-readme' },
        { name: 'packages', type: 'tree', mode: '040000', hash: 't-pkg-new' },
        { name: 'unchanged', type: 'tree', mode: '040000', hash: 't-unchanged' },
      ],
      't-pkg-old': [{ name: 'a.ts', type: 'blob', mode: '100644', hash: 'b-a-old' }],
      't-pkg-new': [{ name: 'a.ts', type: 'blob', mode: '100644', hash: 'b-a-new' }],
      't-unchanged': [{ name: 'deep.ts', type: 'blob', mode: '100644', hash: 'b-deep' }],
    };
    const { checkout, reads } = fakeCheckout(trees, { head: 't-root-old', index: 't-root-old', worktree: 't-root-new' });

    const rootEntries = await cloudRepositoryTree(checkout, 'current', null, true);
    expect(rootEntries.map(e => `${e.kind}:${e.path}:${e.status}`)).toEqual([
      'directory:packages:modified',
      'file:README.md:clean',
      'directory:unchanged:clean',
      'file:packages/a.ts:modified',
    ]);
    expect(reads).not.toContain('t-unchanged');
  });
});
