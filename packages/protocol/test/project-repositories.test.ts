import { describe, expect, it } from 'bun:test';
import { accountDirectorySnapshotSchema } from '../src/account-directory.js';
import { projectRepositories } from '../src/project-authority.js';
import { machineProtocolInputSchema } from '../src/deployment.js';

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

  it('prefers the list a project summary carries over the one it derives', () => {
    const repositories = [
      { id: 'origin', url: 'https://github.com/crumb-co/bakery.git', path: 'bakery', baseBranch: 'main' },
      { id: 'web', url: 'https://github.com/crumb-co/web.git', path: 'web', baseBranch: 'trunk' },
    ];
    expect(projectRepositories({ repositoryReference: 'https://github.com/crumb-co/bakery.git', baseBranch: 'main', repositories })).toEqual(repositories);
  });
});

describe('machine protocol report', () => {
  it('accepts a report without features, as machines before the report send it, and keeps the features a newer one sends', () => {
    expect(machineProtocolInputSchema.parse({ version: 1, platform: 'linux-x64' })).toEqual({ version: 1, platform: 'linux-x64' });
    expect(machineProtocolInputSchema.parse({ version: 1, platform: null, features: ['repositories', 'later-feature'] }).features).toEqual(['repositories', 'later-feature']);
  });
});
