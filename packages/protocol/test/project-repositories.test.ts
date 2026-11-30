import { describe, expect, it } from 'bun:test';
import { accountDirectorySnapshotSchema } from '../src/account-directory.js';
import { projectRepositories } from '../src/project-authority.js';

const savedBeforeRepositories = {
  projects: [{ id: 'crumb', name: 'Crumb & Co', lifecycle: 'active', repositoryReference: 'https://github.com/crumb-co/bakery.git', baseBranch: 'main',
    role: null, source: null, revision: 3, remote: null, archivedAt: null, updatedAt: '2026-11-01T00:00:00.000Z' }],
  workspaces: [], placements: [], machines: [], projectRevisions: {}, operations: [],
};

describe('project repositories', () => {
  it('reads a directory copy saved before projects listed repositories as a list of one at .', () => {
    const snapshot = accountDirectorySnapshotSchema.parse(savedBeforeRepositories);
    const [project] = snapshot.projects;
    expect(project?.repositories).toBeUndefined();
    expect(projectRepositories(project!)).toEqual([{ id: 'origin', url: 'https://github.com/crumb-co/bakery.git', path: '.', baseBranch: 'main' }]);
    expect(projectRepositories({ repositoryReference: null, baseBranch: 'HEAD' })).toEqual([{ id: 'origin', url: null, path: '.', baseBranch: 'HEAD' }]);
  });
});
