import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRepository } from '@gitspace/protocol';
import { artifactsRepositoryOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { readCloudShipPlan } from '../src/cloud-ship-plan.js';
import { readCloudStackStatus } from '../src/cloud-stack-status.js';
import { ProjectAuthorityDO, UserProjectIndexDO } from '../src/project-authority.js';
import { automationValue } from '../src/project-automations.js';

afterEach(() => vi.restoreAllMocks());

const userId = env.ACCOUNT_ID;
const APP = 'https://git.example.org/acme/app.git';
const LIB = 'https://git.example.org/acme/lib.git';

/** Artifacts history: each repository serves only the commits it holds, a commit's tree being its own hash. */
function artifactsHistory() {
  const commits = new Map<string, { parents: string[]; committedAt: number; repositories: Set<string> }>();
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const readCommit = async (repository: string, hash: string): Promise<ArtifactsCommitMetadata | null> => {
    const entry = commits.get(hash);
    if (!entry?.repositories.has(repository)) return null;
    return { hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: entry.parents, authoredAt: entry.committedAt, committedAt: entry.committedAt };
  };
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (repository, start, limit = 50) => {
    const page: ArtifactsCommitMetadata[] = [];
    for (let commit = start === undefined ? null : await readCommit(repository, start); commit !== null && page.length < limit;) {
      page.push(commit);
      const parent = commit.parents[0];
      commit = parent === undefined ? null : await readCommit(repository, parent);
    }
    return page;
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(readCommit);
  return (parents: string[], ...repositories: string[]) => {
    const hash = (commits.size + 1).toString(16).padStart(40, '0');
    commits.set(hash, { parents, committedAt: commits.size + 1, repositories: new Set(repositories) });
    return hash;
  };
}

/** A checkpoint at `head`, clean unless `tree` differs from the head's tree (its hash in `artifactsHistory`). */
function checkpointAt(workspaceId: string, branch: string, head: string, extra: { tree?: string; conflicts?: string[] } = {}): RuntimeGitCheckpoint {
  const tree = extra.tree ?? head;
  return { checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: head, branch, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: tree, worktreeTree: tree, ...(extra.conflicts ? { conflicts: extra.conflicts } : {}) };
}

/** A workspace's stored state: its first repository's checkpoint and the state row's other repositories. */
async function seed(workspaceId: string, first: RuntimeGitCheckpoint, others: Record<string, { path: string; checkpoint: RuntimeGitCheckpoint }> = {}) {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`), (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(first));
    if (!Object.keys(others).length) return;
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,1,?)', JSON.stringify(Object.fromEntries(Object.entries(others).map(([repoId, { path, checkpoint }]) => [repoId, { path, branch: checkpoint.branch, head: checkpoint.headCommit, checkpoint }]))));
  });
}

/** An active project at `origin` with its base workspace and the workspace Feature on `feature`. `projectList`: the
 * project's repositories as its summaries carry them (`projectRepositories`), injected where the project stores one. */
async function project(origin: string, list?: WorkspaceRepository[], projectList?: ProjectRepository[]) {
  const projectId = `project-${crypto.randomUUID()}`;
  const workspaceId = `space-${crypto.randomUUID()}`;
  vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
  if (projectList) {
    const getProject = ProjectAuthorityDO.prototype.getProject;
    vi.spyOn(ProjectAuthorityDO.prototype, 'getProject').mockImplementation(function (this: ProjectAuthorityDO) {
      const summary = getProject.call(this);
      return summary?.id === projectId ? { ...summary, repositories: projectList } : summary;
    });
    const listProjects = UserProjectIndexDO.prototype.list;
    vi.spyOn(UserProjectIndexDO.prototype, 'list').mockImplementation(function (this: UserProjectIndexDO, lifecycle) {
      return listProjects.call(this, lifecycle).map(summary => summary.id === projectId ? { ...summary, repositories: projectList } : summary);
    });
  }
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Ship ${projectId}`, repositoryReference: origin, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(userId).put(await authority.setProjectLifecycle(created.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [workspaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Feature', branch: kind === 'base' ? 'main' : 'feature', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, ...(list ? { repositories: list } : {}), expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(userId).putWorkspaceLocation(id, projectId);
  }
  const plan = async () => {
    const read = await readCloudShipPlan(env, userId, projectId, workspaceId);
    if (!read) throw new Error('The workspace has no ship plan');
    return read.repositories;
  };
  return { projectId, workspaceId, plan };
}

describe('Ship plan', () => {
  it('reads a one-repository workspace as its stack status does, with its linked pull request', async () => {
    const { projectId, workspaceId, plan } = await project(APP);
    const commit = artifactsHistory();
    const main = commit([], `project-${projectId}`, `workspace-${projectId}`, `workspace-${workspaceId}`);
    const head = commit([main], `workspace-${workspaceId}`);
    await seed(projectId, checkpointAt(projectId, 'main', main));
    await seed(workspaceId, checkpointAt(workspaceId, 'feature', head));
    automationValue(await env.PROJECT_AUTOMATIONS.getByName(`${userId}:${projectId}`).link({ projectId, subject: { kind: 'pullRequest', number: 7 }, workspaceId, source: 'person', detail: 'Brad' }));

    const stack = await readCloudStackStatus(env, userId, projectId, workspaceId);
    expect(await plan()).toEqual([{
      repoId: 'origin', path: '.', url: APP, branch: 'feature', head, baseBranch: stack?.baseBranch, baseTip: main,
      changed: true, uncommitted: false, conflicts: [], access: 'ready', blockedBy: [], pullRequest: { number: 7, state: null, checks: null }, status: 'ready',
    }]);

    // Edits not yet committed block it.
    await seed(workspaceId, checkpointAt(workspaceId, 'feature', head, { tree: 'e'.repeat(40) }));
    expect(await plan()).toMatchObject([{ changed: true, uncommitted: true, blockedBy: ['uncommitted'], status: 'blocked' }]);

    // A head the base already holds has nothing to ship.
    await seed(workspaceId, checkpointAt(workspaceId, 'feature', main));
    expect(await plan()).toMatchObject([{ head: main, changed: false, blockedBy: [], status: 'unchanged' }]);
  });

  it('lists each repository of a two-repository state row against its own base tip', async () => {
    const list = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];
    const { projectId, workspaceId, plan } = await project(APP, list, [{ id: 'origin', url: APP, path: 'app', baseBranch: 'main' }, { id: 'lib', url: LIB, path: 'lib', baseBranch: 'trunk' }]);
    const commit = artifactsHistory();
    const lib = (id: string) => artifactsRepositoryOf(list, id, 'lib');
    const main = commit([], `project-${projectId}`, `workspace-${projectId}`, `workspace-${workspaceId}`);
    const head = commit([main], `workspace-${workspaceId}`);
    // lib's base moved on past the workspace's lib head: the workspace is behind there, with nothing of its own.
    const libRoot = commit([], lib(projectId), lib(workspaceId));
    const libBase = commit([libRoot], lib(projectId));
    await seed(projectId, checkpointAt(projectId, 'main', main), { lib: { path: 'lib', checkpoint: checkpointAt(projectId, 'trunk', libBase) } });
    await seed(workspaceId, checkpointAt(workspaceId, 'feature', head), { lib: { path: 'lib', checkpoint: checkpointAt(workspaceId, 'feature', libRoot) } });

    expect(await plan()).toEqual([
      { repoId: 'origin', path: 'app', url: APP, branch: 'feature', head, baseBranch: 'main', baseTip: main, changed: true, uncommitted: false, conflicts: [], access: 'ready', blockedBy: [], pullRequest: null, status: 'ready' },
      { repoId: 'lib', path: 'lib', url: LIB, branch: 'feature', head: libRoot, baseBranch: 'trunk', baseTip: libBase, changed: false, uncommitted: false, conflicts: [], access: 'ready', blockedBy: [], pullRequest: null, status: 'unchanged' },
    ]);
  });

  it('blocks a repository with conflicts, and one whose origin the cloud does not reach', async () => {
    const origin = 'git@git.example.org:acme/app.git';
    const { projectId, workspaceId, plan } = await project(origin);
    const commit = artifactsHistory();
    const main = commit([], `project-${projectId}`, `workspace-${projectId}`, `workspace-${workspaceId}`);
    const head = commit([main], `workspace-${workspaceId}`);
    await seed(projectId, checkpointAt(projectId, 'main', main));
    await seed(workspaceId, checkpointAt(workspaceId, 'feature', head, { conflicts: ['src/app.ts'] }));
    expect(await plan()).toMatchObject([{ url: origin, changed: true, uncommitted: false, conflicts: ['src/app.ts'], access: 'needs-machine', blockedBy: ['conflicts', 'origin'], status: 'blocked' }]);
  });
});
