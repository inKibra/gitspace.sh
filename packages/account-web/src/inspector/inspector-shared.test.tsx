// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { RepositoryDiffView } from '@gitspace/protocol';
import { diffIdentities } from './inspector-shared.js';

const appBase = '4'.repeat(40), appHead = '5'.repeat(40), crumbBase = '6'.repeat(40), crumbHead = '7'.repeat(40);
const file = (path: string, repoId: string, baseCommit: string, headCommit: string): RepositoryDiffView['files'][number] => ({
  path, oldPath: null, oldBlobId: 'c'.repeat(40), newBlobId: 'd'.repeat(40), status: 'modified', additions: 1, deletions: 1, binary: false, repoId, baseCommit, headCommit,
});

describe('diffIdentities', () => {
  it('anchors a later repository\'s file to its own repository\'s commits in a diff that spans several', () => {
    const diff: RepositoryDiffView = {
      spaceId: 'space', generation: 3, mode: 'base', path: null, patch: '', baseCommit: null, headCommit: null,
      files: [file('app/README.md', 'origin', appBase, appHead), file('crumb/README.md', 'crumb', crumbBase, crumbHead)],
    };
    const crumb = { generation: 3, repoId: 'crumb', baseCommit: crumbBase, headCommit: crumbHead };
    expect(diffIdentities(diff, 'crumb/README.md')).toEqual({ base: { ...crumb, blobId: 'c'.repeat(40) }, head: { ...crumb, blobId: 'd'.repeat(40) } });
    expect(diffIdentities(diff, 'app/README.md')?.head).toMatchObject({ repoId: 'origin', baseCommit: appBase, headCommit: appHead });
    // A file the diff does not list has no commits to anchor to when the diff spans several repositories.
    expect(diffIdentities(diff, 'crumb/OTHER.md')).toBeUndefined();
  });

  it('anchors a file a one-repository diff does not list to that repository\'s commits', () => {
    const diff: RepositoryDiffView = { spaceId: 'space', generation: 3, mode: 'base', path: 'crumb/OTHER.md', patch: '', baseCommit: crumbBase, headCommit: crumbHead, files: [] };
    expect(diffIdentities(diff, 'crumb/OTHER.md')?.head).toEqual({ generation: 3, baseCommit: crumbBase, headCommit: crumbHead, blobId: null });
  });
});
