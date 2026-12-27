import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { requireVisibleWorkspace, requireWorkspaceAccess } from '../src/runtime-access.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { checkoutSource, type CheckoutSourceFacts, type CheckoutSourceServices } from '../src/runtime-attachments.js';
import { adoptWorkspaceMetadata, readWorkspaceMetadata, writeWorkspaceMetadata } from '../src/workspace-metadata.js';
import { artifactsRepositoryOf } from '@gitspace/protocol/workspace-repositories';

/** Every project authority access throws: a decision made against this env came from workspace-local state. */
const projectUnreachable: Env = { ...env, PROJECT_AUTHORITY: new Proxy(env.PROJECT_AUTHORITY, { get() { throw new Error('ProjectAuthority was consulted'); } }) };

async function activeProject(projectId: string) {
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: projectId, repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
  await authority.setProjectLifecycle(project.revision, 'active');
  return authority;
}

describe('workspace runtime access', () => {
  it.each(['cloud-only', 'provisioning', 'active', 'archiving', 'archived', 'restoring', 'failed', 'deleting'] as const)(
    'seeds the base workspace from project lifecycle %s and bounds its writes', async lifecycle => {
      const projectId = `runtime-project-${lifecycle}`;
      const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
      const project = await authority.bootstrap({ id: projectId, name: 'Runtime access', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
      await authority.setProjectLifecycle(project.revision, lifecycle);
      const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId: projectId });
      const write = requireWorkspaceAccess(env, env.ACCOUNT_ID, identity, true);
      if (lifecycle === 'deleting') await expect(write).rejects.toThrow('Runtime project is unavailable');
      else if (lifecycle === 'archived') await expect(write).rejects.toThrow('Archived runtime state is read-only');
      else await expect(write).resolves.toMatchObject({ workspace: { kind: 'base', branch: 'main', projectLifecycle: lifecycle } });
      const read = requireWorkspaceAccess(env, env.ACCOUNT_ID, identity, false);
      if (lifecycle === 'deleting') await expect(read).rejects.toThrow('Runtime project is unavailable');
      else await expect(read).resolves.toMatchObject({ workspace: { projectLifecycle: lifecycle } });
    },
  );

  it.each(['archiving', 'archived', 'deleting'] as const)('keeps a %s workspace out of runtime writes', async lifecycle => {
    const projectId = `runtime-workspace-${lifecycle}`;
    const authority = await activeProject(projectId);
    const workspaceId = `${projectId}-branch`;
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'feature', phase: 'code', sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle, goalId: null, expectedRevision: 0 });
    const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId });
    await expect(requireWorkspaceAccess(env, env.ACCOUNT_ID, identity, true)).rejects.toThrow(lifecycle === 'deleting' ? 'Runtime workspace is unavailable' : 'Archived runtime state is read-only');
    const read = requireWorkspaceAccess(env, env.ACCOUNT_ID, identity, false);
    if (lifecycle === 'deleting') await expect(read).rejects.toThrow('Runtime workspace is unavailable');
    else await expect(read).resolves.toMatchObject({ workspace: { lifecycle, branch: 'feature', phase: 'code' } });
  });

  it('decides runtime access from workspace metadata alone once seeded, through archive and delete', async () => {
    const projectId = 'runtime-local';
    const authority = await activeProject(projectId);
    const workspaceId = 'runtime-local-branch';
    const created = await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Local', branch: 'local', phase: 'plan', sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId });
    const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
    // The one seeding read.
    await expect(space.runtimeAccess(identity, true)).resolves.toMatchObject({ lifecycle: 'active', revision: created.revision });
    const withoutProject = (check: (local: SpaceAuthorityDO) => Promise<void>) => runInDurableObject(space, async (_instance, state) => {
      const local = new SpaceAuthorityDO(state, projectUnreachable);
      await state.blockConcurrencyWhile(async () => {});
      await check(local);
    });
    await withoutProject(async local => {
      await expect(local.runtimeAccess(identity, true)).resolves.toMatchObject({ lifecycle: 'active' });
      await expect(local.runtimeAccess(RuntimeIdentitySchema.parse({ projectId: 'another-project', workspaceId }), false)).rejects.toThrow('Workspace does not belong to the requested project');
    });

    const archived = await space.archiveWorkspace(created);
    expect(archived).toMatchObject({ lifecycle: 'archived' });
    await withoutProject(async local => {
      await expect(local.runtimeAccess(identity, true)).rejects.toThrow('Archived runtime state is read-only');
      await expect(local.runtimeAccess(identity, false)).resolves.toMatchObject({ lifecycle: 'archived', revision: archived.revision });
    });

    expect(await space.deleteWorkspace(archived)).toMatchObject({ lifecycle: 'deleting' });
    await withoutProject(async local => {
      await expect(local.runtimeAccess(identity, false)).rejects.toThrow('Runtime workspace is unavailable');
    });
  });

  it('keeps a workspace\'s repositories in its metadata and sends them with its checkout source', async () => {
    const projectId = 'runtime-repositories';
    const workspaceId = 'runtime-repositories-work';
    const authority = await activeProject(projectId);
    const created = await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Work', branch: 'work', phase: 'plan', sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const project = await authority.getProject();
    if (!project) throw new Error('Project is missing');
    const repositories = [{ repoId: 'origin', path: '.' }];
    const head = 'c'.repeat(40);
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: head, branch: 'work', indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: head, worktreeTree: head };
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), async (_instance, state) => {
      // A record stored before the list reads without one, until a newer definition brings it.
      const { repositories: _absent, ...older } = adoptWorkspaceMetadata(null, created, project);
      writeWorkspaceMetadata(state.storage, older);
      expect(readWorkspaceMetadata(state.storage)).toEqual(older);
      const adopted = writeWorkspaceMetadata(state.storage, adoptWorkspaceMetadata(readWorkspaceMetadata(state.storage), { ...created, revision: created.revision + 1, repositories }, project));
      expect(adopted.repositories).toEqual(repositories);
      expect(readWorkspaceMetadata(state.storage)).toEqual(adopted);

      const source = await checkoutSource({
        code: new ArtifactsCodeStore(env.ARTIFACTS),
        origin: async () => null,
        sourceFacts: { read: async () => ({ repository: artifactsRepositoryOf(repositories, workspaceId, 'origin'), remote: 'https://example.com/work.git' }), write: async () => {} },
        repositories: () => readWorkspaceMetadata(state.storage)?.repositories ?? [],
        checkpoints: () => { throw new Error('A workspace of one repository at . reads no other checkpoint'); },
      }, RuntimeIdentitySchema.parse({ projectId, workspaceId }), checkpoint);
      // One repository at `.`: the source every machine reads, with no `checkouts`.
      expect(source).toEqual({ ref: checkpoint.checkpointRef, commit: head, requiresFiltersOrSubmodules: true, remote: 'https://example.com/work.git', origin: null, repositories, checkpoint });
    });
  });

  it('sends each repository of a workspace of several its own source, checkpoint and origin, and keeps the first\'s in the fields old machines read', async () => {
    const repositories = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];
    const checkpointOf = (folder: string, commit: string) => ({ checkpointRef: `refs/gitspace/spaces/work/checkpoints/${folder}`, headCommit: commit, branch: 'work', indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: commit, worktreeTree: commit });
    const app = checkpointOf('app', 'a'.repeat(40));
    const lib = checkpointOf('lib', 'b'.repeat(40));
    const written: string[] = [];
    const remoteOf = (repoId: string) => `https://artifacts.example.com/${repoId}.git`;
    const repositoryOf = (repo: { repoId: string }) => artifactsRepositoryOf(repositories, 'work', repo.repoId);
    const source = await checkoutSource({
      code: new ArtifactsCodeStore(env.ARTIFACTS),
      origin: async (_projectId, repoId) => `https://github.com/example/${repoId}`,
      sourceFacts: {
        read: async repo => ({ repository: repositoryOf(repo), remote: remoteOf(repo.repoId) }),
        write: async repo => { written.push(repo.repoId); },
      },
      repositories: () => repositories,
      checkpoints: () => ({ origin: app, lib }),
    }, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'work' }), app);
    expect(written).toEqual([]);
    const checkouts = [
      { repoId: 'origin', ref: app.checkpointRef, commit: app.worktreeCommit, requiresFiltersOrSubmodules: true, remote: remoteOf('origin'), origin: 'https://github.com/example/origin', checkpoint: app },
      { repoId: 'lib', ref: lib.checkpointRef, commit: lib.worktreeCommit, requiresFiltersOrSubmodules: true, remote: remoteOf('lib'), origin: 'https://github.com/example/lib', checkpoint: lib },
    ];
    expect(source).toEqual({ ref: app.checkpointRef, commit: app.worktreeCommit, requiresFiltersOrSubmodules: true, remote: remoteOf('origin'), origin: 'https://github.com/example/origin', repositories, checkpoint: app, checkouts });
    // A repository with no checkpoint yet has no entry, until a machine's first publication gives it one.
    const unfilled = await checkoutSource({
      code: new ArtifactsCodeStore(env.ARTIFACTS), origin: async () => null,
      sourceFacts: { read: async repo => ({ repository: repositoryOf(repo), remote: remoteOf(repo.repoId) }), write: async () => {} },
      repositories: () => repositories, checkpoints: () => ({ origin: app }),
    }, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'work' }), app);
    expect(unfilled).toMatchObject({ checkouts: [{ repoId: 'origin' }] });
  });

  it('asks the repository only where it is, once for all its versions, and again for another repository', async () => {
    const versionOf = (commit: string) => ({ checkpointRef: 'refs/gitspace/spaces/work/checkpoints', headCommit: commit, branch: 'work', indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: commit, worktreeTree: commit });
    const asked: string[] = [];
    let facts: CheckoutSourceFacts | null = null;
    const services: CheckoutSourceServices = {
      code: {
        info: async name => {
          asked.push(name);
          return { id: name, name, description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: `https://artifacts.example.com/${name}.git` };
        },
      },
      origin: async () => null, repositories: () => [{ repoId: 'origin', path: '.' }], checkpoints: () => ({}),
      sourceFacts: { read: async () => facts, write: async (_repo, next) => { facts = next; } },
    };
    const checkout = (workspaceId: string, commit: string) => checkoutSource(services, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId }), versionOf(commit.repeat(40)));
    for (const commit of ['a', 'a', 'b']) {
      // A machine that checks this version out looks for submodules itself.
      expect(await checkout('work', commit)).toMatchObject({ commit: commit.repeat(40), remote: 'https://artifacts.example.com/workspace-work.git', requiresFiltersOrSubmodules: true });
    }
    expect(asked).toEqual(['workspace-work']);
    expect(await checkout('other', 'b')).toMatchObject({ remote: 'https://artifacts.example.com/workspace-other.git' });
    expect(asked).toEqual(['workspace-work', 'workspace-other']);
  });

  it('refuses a workspace in a project its person is not in, and never reads the project index for an Owner', async () => {
    const projectId = 'runtime-visible';
    const authority = await activeProject(projectId);
    const workspaceId = 'runtime-visible-work';
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Work', branch: 'work', phase: 'code', sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const project = await authority.getProject();
    if (!project) throw new Error('Project is missing');
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.put(project);
    const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId });
    const member = { principalId: 'robin-meadowlark', accountRole: 'member' } as const;
    const admin = { principalId: 'ada-quillfeather', accountRole: 'admin' } as const;
    for (const viewer of [member, admin]) {
      await expect(requireVisibleWorkspace(env, env.ACCOUNT_ID, viewer, identity, false)).rejects.toThrow('Runtime workspace is unavailable');
      await expect(requireVisibleWorkspace(env, env.ACCOUNT_ID, viewer, identity, true)).rejects.toThrow('Runtime workspace is unavailable');
    }
    await index.putProjectMember({ projectId, principalId: member.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await expect(requireVisibleWorkspace(env, env.ACCOUNT_ID, member, identity, true)).resolves.toMatchObject({ workspace: { lifecycle: 'active', branch: 'work' } });
    const indexUnreachable: Env = { ...env, USER_PROJECTS: new Proxy(env.USER_PROJECTS, { get() { throw new Error('The project index was consulted'); } }) };
    await expect(requireVisibleWorkspace(indexUnreachable, env.ACCOUNT_ID, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }, identity, true)).resolves.toMatchObject({ workspace: { lifecycle: 'active' } });
  });
});
