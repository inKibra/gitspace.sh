import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64, DEFAULT_INFERENCE_PROFILE_ID, GITSPACE_SOURCE_BRANCH, type CloudProjectSummary, type HostedServiceRoute } from '@gitspace/protocol';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { ProjectAuthorityDO, UserProjectIndexDO } from '../src/project-authority.js';
import { tenantRootPrivateKey } from './setup.js';
import { projectEventSchema } from '@gitspace/protocol/project-authority';
import { auditOutbox } from './fixtures/passkeys.js';

afterEach(() => { vi.restoreAllMocks(); });

const projectEnv = env as typeof env & {
  PROJECT_AUTHORITY: DurableObjectNamespace<ProjectAuthorityDO>;
  USER_PROJECTS: DurableObjectNamespace<UserProjectIndexDO>;
};

async function inferenceVault() {
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({
    userId: env.ACCOUNT_ID,
    rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)),
    vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)),
  });
  await vault.ensureInference();
  return vault;
}

describe('ProjectAuthorityDO', () => {
  it('fetches the commits of a base head it lacks once it is noted, moves no branch, and gives up after three failures', async () => {
    const authority = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:origin-head`), [copy, origin, next] = ['a', 'b', 'c'].map((digit) => digit.repeat(40)) as [string, string, string];
    await projectEnv.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.bootstrap({ id: 'origin-head', name: 'Origin head', repositoryReference: 'https://github.com/crumb/site', baseBranch: 'main', createdBy: 'machine-a' }));
    const here = new Set([copy]), identity = { name: 'Ines', email: 'ines@example.invalid' };
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(copy);
    vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_repository, hash) => here.has(hash) ? { hash, treeHash: hash, message: '', author: identity, committer: identity, parents: hash === copy ? [] : [copy], authoredAt: 1, committedAt: 1 } : null);
    vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockResolvedValue([]);
    const copied = vi.spyOn(ArtifactsCodeStore.prototype, 'copyCommit'), fetched = vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async () => { here.add(origin); return origin; });
    await authority.recordRemoteHeads([{ branch: 'main', head: origin }], 'cloud');
    expect((await authority.getProject())?.remote).toEqual({ head: origin, behind: true, checkedAt: expect.any(String), copyFrom: '1970-01-01T00:00:01.000Z' });
    expect(await runDurableObjectAlarm(authority)).toBe(true);
    expect((await authority.getProject())?.remote).toMatchObject({ head: origin, behind: true, held: true });
    // Held: a comparison that asks again changes nothing.
    await authority.wantOriginHead();
    await runDurableObjectAlarm(authority);
    expect(fetched).toHaveBeenCalledOnce();

    fetched.mockRejectedValue(new Error('GitHub answered 500'));
    await authority.recordRemoteHeads([{ branch: 'main', head: next }], 'cloud');
    expect((await authority.getProject())?.remote?.held).toBeUndefined();
    for (let time = 0; time < 5; time++) {
      await runDurableObjectAlarm(authority);
      // Ten minutes go by.
      await runInDurableObject(authority, (_instance, state) => { state.storage.sql.exec('UPDATE origin_fetch SET attempted_at=0'); });
      await authority.wantOriginHead();
    }
    expect(fetched).toHaveBeenCalledTimes(4);
    expect(copied).not.toHaveBeenCalled();
  });

  it('assigns new canonical projects to Default without resetting an existing profile on registration retry', async () => {
    const vault = await inferenceVault();
    const authority = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:inference-project`);
    const input = { id: 'inference-project', name: 'Inference', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' };
    const project = await authority.bootstrap(input);
    await projectEnv.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(project);
    const initial = await vault.ensureInference();
    expect(initial.assignments).toEqual([{ projectId: project.id, profileId: DEFAULT_INFERENCE_PROFILE_ID, revision: 0 }]);
    const created = await vault.createInferenceProfile({ name: 'Client', sourceProfileId: null });
    const profile = created.profiles.find((candidate) => candidate.id !== DEFAULT_INFERENCE_PROFILE_ID)!;
    const assigned = await vault.assignInferenceProfile({ projectId: project.id, profileId: profile.id, expectedRevision: 0 });
    expect(assigned.status).toBe('ok');
    const beforeRetry = await vault.ensureInference();

    expect(await authority.bootstrap(input)).toEqual(project);
    expect((await vault.ensureInference()).assignments).toEqual(beforeRetry.assignments);
    expect(beforeRetry.assignments).toEqual([{ projectId: project.id, profileId: profile.id, revision: 1 }]);
  });

  it('repairs an existing canonical registration whose Default assignment could not be persisted', async () => {
    const vault = await inferenceVault();
    const authority = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:inference-retry`);
    const input = { id: 'inference-retry', name: 'Retry', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' };
    const committed = await runInDurableObject(authority, async (_instance, state) => {
      const unavailable = new ProjectAuthorityDO(state, { ...env, CREDENTIALS: undefined } as unknown as Env);
      await state.blockConcurrencyWhile(async () => {});
      await expect(unavailable.bootstrap(input)).rejects.toThrow();
      return unavailable.getProject();
    });
    expect(committed).toMatchObject({ id: input.id, lifecycle: 'provisioning', revision: 1 });
    expect((await vault.ensureInference()).assignments).toEqual([]);

    expect(await authority.bootstrap(input)).toEqual(committed);
    expect((await vault.ensureInference()).assignments).toEqual([{ projectId: input.id, profileId: DEFAULT_INFERENCE_PROFILE_ID, revision: 0 }]);
  });

  it('keeps interrupted deletion fail-closed and retries assignment cleanup with the original revision', async () => {
    const vault = await inferenceVault();
    const authority = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:inference-delete`);
    const input = { id: 'inference-delete', name: 'Delete inference', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' };
    const project = await authority.bootstrap(input);
    await projectEnv.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(project);
    const created = await vault.createInferenceProfile({ name: 'Disposable', sourceProfileId: null });
    const profile = created.profiles.find((candidate) => candidate.id !== DEFAULT_INFERENCE_PROFILE_ID)!;
    await vault.assignInferenceProfile({ projectId: project.id, profileId: profile.id, expectedRevision: 0 });

    await runInDurableObject(authority, async (_instance, state) => {
      const unavailable = new ProjectAuthorityDO(state, { ...env, CREDENTIALS: undefined } as unknown as Env);
      await state.blockConcurrencyWhile(async () => {});
      await expect(unavailable.deleteProject(project.revision)).rejects.toThrow();
    });
    const tombstone = await authority.getProject();
    expect(tombstone).toMatchObject({ id: project.id, lifecycle: 'deleting', revision: project.revision + 1 });
    expect((await vault.ensureInference()).assignments).toEqual([{ projectId: project.id, profileId: profile.id, revision: 1 }]);
    await runInDurableObject(vault, async instance => {
      await expect(instance.assignInferenceProfile({ projectId: project.id, profileId: DEFAULT_INFERENCE_PROFILE_ID, expectedRevision: 1 })).rejects.toThrow();
    });
    await runInDurableObject(authority, async instance => { await expect(instance.bootstrap(input)).rejects.toThrow(); });

    expect(await authority.deleteProject(project.revision)).toEqual(tombstone);
    expect(await authority.deleteProject(project.revision)).toEqual(tombstone);
    expect((await vault.ensureInference()).assignments).toEqual([]);
    // Late lifecycle repair or migration cannot recreate access for this identity.
    await vault.ensureProjectInference(project.id);
    expect((await vault.ensureInference()).assignments).toEqual([]);
    expect((await vault.deleteInferenceProfile({ profileId: profile.id, expectedRevision: profile.revision })).status).toBe('ok');
    expect((await vault.ensureInference()).profiles.map((candidate) => candidate.id)).toEqual([DEFAULT_INFERENCE_PROFILE_ID]);
  });

  it('routes deleting lifecycle transitions through canonical assignment cleanup', async () => {
    const vault = await inferenceVault();
    const authority = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:inference-lifecycle`);
    const project = await authority.bootstrap({ id: 'inference-lifecycle', name: 'Lifecycle', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
    await authority.setProjectLifecycle(project.revision, 'deleting');
    expect((await vault.ensureInference()).assignments).toEqual([]);
    await runInDurableObject(authority, async instance => { await expect(instance.setProjectLifecycle(project.revision + 1, 'active')).rejects.toThrow(); });
  });

  it('changes an active project base branch only at its current revision, the GitSpace project\'s like any other', async () => {
    const authority = projectEnv.PROJECT_AUTHORITY.getByName('base-branch');
    const project = await authority.bootstrap({ id: 'base-branch', name: 'Base branch', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.setBaseBranch(project.revision, 'release', 'a'.repeat(40)))).rejects.toThrow('must be active');
    const active = await authority.setProjectLifecycle(project.revision, 'active');
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.setBaseBranch(project.revision, 'release', 'a'.repeat(40)))).rejects.toThrow('revision conflict');
    expect(await authority.getProject()).toEqual(active);
    expect(await authority.setBaseBranch(active.revision, 'release', 'a'.repeat(40))).toMatchObject({ baseBranch: 'release', revision: active.revision + 1 });

    const reserved = await projectEnv.USER_PROJECTS.getByName('base-branch-source').ensureGitSpaceProject({ release: null, branch: 'release/test', commit: null });
    const sourceAuthority = projectEnv.PROJECT_AUTHORITY.getByName('base-branch-source-project');
    const source = await sourceAuthority.setProjectLifecycle((await sourceAuthority.ensureGitSpaceProject(reserved)).revision, 'active');
    expect(source.baseBranch).toBe(GITSPACE_SOURCE_BRANCH);
    expect(await sourceAuthority.setBaseBranch(source.revision, 'main', 'a'.repeat(40))).toMatchObject({ baseBranch: 'main', revision: source.revision + 1 });
  });

  it('rejects stale bootstrap and workspace publication until an archived project is explicitly restored', async () => {
    const authority = projectEnv.PROJECT_AUTHORITY.getByName('archived-bootstrap');
    const input = { id: 'archived-bootstrap', name: 'Archived', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' };
    const project = await authority.bootstrap(input);
    const archived = await authority.setProjectLifecycle(project.revision, 'archived');
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.bootstrap(input))).rejects.toThrow();
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.putWorkspace({
      id: 'stale-workspace', projectId: project.id, kind: 'worktree', name: 'Stale', branch: 'feature',
      phase: 'code', sourceKind: 'branch', sourceRef: 'feature', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0,
    }))).rejects.toThrow();
    expect(await authority.getProject()).toEqual(archived);
    expect(await authority.listWorkspaces()).toEqual([]);
    const restored = await authority.setProjectLifecycle(archived.revision, 'active');
    expect(await authority.bootstrap(input)).toEqual(restored);
  });

  it('keeps a deleted project absent when a pre-delete bootstrap reply reaches the directory late', async () => {
    const authority = projectEnv.PROJECT_AUTHORITY.getByName('deleted-bootstrap');
    const index = projectEnv.USER_PROJECTS.getByName('deleted-bootstrap');
    const input = { id: 'deleted-bootstrap', name: 'Deleted', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' };
    const delayedBootstrap = await authority.bootstrap(input);
    await index.put(delayedBootstrap);
    await index.putWorkspaceLocation('deleted-workspace', input.id);
    const deleted = await authority.deleteProject(delayedBootstrap.revision);
    await index.remove(input.id);
    await expect(runInDurableObject(index, (instance: UserProjectIndexDO) => instance.put(delayedBootstrap))).rejects.toThrow();
    await expect(runInDurableObject(index, (instance: UserProjectIndexDO) => instance.put(deleted))).rejects.toThrow();
    await expect(runInDurableObject(index, (instance: UserProjectIndexDO) => instance.putWorkspaceLocation('deleted-workspace', input.id))).rejects.toThrow();
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.bootstrap(input))).rejects.toThrow();
    await expect(runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.setProjectLifecycle(deleted.revision, 'active'))).rejects.toThrow();
    expect(await index.list()).toEqual([]);
    expect(await index.locateWorkspace('deleted-workspace', { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBeNull();
    expect(await authority.getProject()).toEqual(deleted);
    const replacement = await projectEnv.PROJECT_AUTHORITY.getByName('replacement-project').bootstrap({ ...input, id: 'replacement-project' });
    await index.put(replacement);
    expect(await index.list()).toEqual([expect.objectContaining({ id: replacement.id })]);
  });

  it('owns canonical project and workspace definitions with optimistic revisions', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('project-definitions');
    const project = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-a',
      name: 'Project A',
      repositoryReference: 'github:gitspace/project-a',
      baseBranch: 'main',
      createdBy: 'machine-a',
    }));
    expect(project).toMatchObject({ id: 'project-a', lifecycle: 'provisioning', revision: 1 });

    const workspace = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
      id: 'workspace-a',
      projectId: 'project-a',
      kind: 'worktree',
      name: 'Workspace A',
      branch: 'feature/a',
      phase: 'code',
      sourceKind: 'branch',
      sourceRef: 'feature/a',
      sourceCommit: 'a'.repeat(40),
      lifecycle: 'active',
      goalId: null,
      expectedRevision: 0,
    }));
    expect(workspace).toMatchObject({ id: 'workspace-a', revision: 1, lifecycle: 'active' });
    await expect(runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
      ...workspace,
      name: 'Stale update',
      expectedRevision: 0,
    }))).rejects.toThrow();
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listWorkspaces()))
      .toMatchObject([{ id: 'workspace-a', name: 'Workspace A' }]);
    let retained = workspace;
    for (const lifecycle of ['archived', 'active'] as const) {
      retained = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
        ...retained, name: 'Renamed workspace', branch: 'renamed', phase: 'review', lifecycle, expectedRevision: retained.revision,
      }));
      expect(retained).toMatchObject({ sourceCommit: workspace.sourceCommit, sourceKind: 'branch', sourceRef: 'feature/a', lifecycle });
    }
    for (const sourceCommit of ['b'.repeat(40), null, undefined]) {
      await expect(runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
        ...retained, sourceCommit, name: 'Invalid mutation', expectedRevision: retained.revision,
      } as Parameters<ProjectAuthorityDO['putWorkspace']>[0]))).rejects.toThrow('immutable');
      expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listWorkspaces())).toEqual([retained]);
    }
  });

  it('keeps legacy stored provenance unknown through canonical updates even when sourceRef looks like a commit', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('legacy-workspace-provenance');
    const [legacy] = await runInDurableObject(stub, async (authority: ProjectAuthorityDO, state) => {
      await authority.bootstrap({ id: 'legacy-project', name: 'Legacy', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
      state.storage.sql.exec(
        `INSERT INTO workspaces(workspace_id,project_id,kind,name,branch,phase,source_kind,source_ref,lifecycle,goal_id,revision,archived_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        'legacy-workspace', 'legacy-project', 'worktree', 'Legacy', 'feature', 'code', 'commit', 'c'.repeat(40),
        'active', null, 1, null, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z',
      );
      return authority.listWorkspaces();
    });
    expect(legacy).toMatchObject({ sourceCommit: null, sourceKind: 'commit', sourceRef: 'c'.repeat(40) });
    const updated = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
      ...legacy!, phase: 'review', lifecycle: 'archived', expectedRevision: legacy!.revision,
    }));
    expect(updated).toMatchObject({ sourceCommit: null, sourceKind: 'commit', sourceRef: 'c'.repeat(40), lifecycle: 'archived' });
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listWorkspaces())).toEqual([updated]);
  });

  it('persists durable operations and append-only project events', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('operations-events');
    await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-b', name: 'Project B', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a',
    }));
    const operation = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.createOperation({
      projectId: 'project-b',
      workspaceId: null,
      kind: 'project.create',
      steps: [{ id: 'materialize', label: 'Materialize project' }],
      createdBy: 'machine-a',
    }));
    expect(operation).toMatchObject({ state: 'queued', revision: 1, steps: [{ state: 'queued' }] });
    const running = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.updateOperation({
      id: operation.id,
      state: 'running',
      steps: operation.steps.map((step) => ({ ...step, state: 'running' as const })),
      error: null,
    }));
    expect(running).toMatchObject({ state: 'running', revision: 2 });

    const first = projectEventSchema.parse(await (await stub.appendEvent({
      eventId: 'project-created',
      scope: 'project', entity: 'project', entityId: 'project-b', revision: 1, operation: 'created', payload: { name: 'Project B' },
    })).json());
    const second = projectEventSchema.parse(await (await stub.appendEvent({
      eventId: 'workspace-created',
      scope: 'workspace', entity: 'workspace', entityId: 'workspace-b', revision: 1, operation: 'created', payload: {},
    })).json());
    expect(second.offset).toBe(first.offset + 1);
    expect(await (await stub.listEvents(first.offset)).json())
      .toMatchObject([{ offset: second.offset, entityId: 'workspace-b' }]);
    const retried = projectEventSchema.parse(await (await stub.appendEvent({
      eventId: 'workspace-created', scope: 'workspace', entity: 'workspace', entityId: 'workspace-b', revision: 1, operation: 'created', payload: {},
    })).json());
    expect(retried).toEqual(second);
    expect(await (await stub.listEvents(second.offset)).json()).toEqual([]);
  });

  it('advances canonical artifact manifests without accepting stale writers', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('artifact-scopes');
    await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-artifacts', name: 'Artifacts', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a',
    }));
    const scope = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putArtifactScope({
      id: 'space:workspace-a',
      workspaceId: 'workspace-a',
      generation: 1,
      manifestHash: `sha256:${'b'.repeat(64)}`,
      expectedGeneration: 0,
      committedAt: new Date().toISOString(),
    }));
    expect(scope).toMatchObject({ generation: 1, workspaceId: 'workspace-a' });
    await expect(runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putArtifactScope({
      ...scope,
      generation: 2,
      expectedGeneration: 0,
      committedAt: scope.updatedAt,
    }))).rejects.toThrow();
  });

  it('expires and releases hosted service route leases', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('hosted-routes');
    await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-routes', name: 'Routes', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a',
    }));
    const now = Date.now();
    const route = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.leaseHostedRoute({
      hostname: 'app--workspace-a.example.test',
      workspaceId: 'workspace-a',
      serviceName: 'app',
      source: 'declared',
      machineId: 'machine-a',
      ingress: 'http://127.0.0.1:17000',
      portName: 'http',
      port: 17_000,
      generation: 2,
      leaseExpiresAt: new Date(now + 60_000).toISOString(),
      health: 'healthy',
    }, null));
    expect(route).toMatchObject({ machineId: 'machine-a', generation: 2 });
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listHostedRoutes(new Date(now + 1_000).toISOString()))).toHaveLength(1);
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.releaseHostedRoute(route.hostname, 'machine-b', route.generation))).toBe(false);
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.releaseHostedRoute(route.hostname, 'machine-a', route.generation))).toBe(true);
  });

  it.each(['foreign machine', 'stale generation'])('fences hosted route lease from %s', async (kind) => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName(`lease-fence-${kind}`);
    await stub.bootstrap({ id: `lease-fence-${kind}`, name: 'Routes', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
    const route = await stub.leaseHostedRoute({ hostname: 'app--alpha-aaaa--workspace--test-srv.gssh.dev', workspaceId: 'workspace', serviceName: 'app', source: 'declared', machineId: 'machine-a', ingress: 'http://127.0.0.1:17000', portName: 'http', port: 17000, generation: 2, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), health: 'healthy' }, null);
    await runInDurableObject(stub, (authority: ProjectAuthorityDO) => {
      expect(() => authority.leaseHostedRoute({ ...route, machineId: kind === 'foreign machine' ? 'machine-b' : 'machine-a', generation: kind === 'stale generation' ? 1 : 3 }, null)).toThrow();
    });
    expect(await stub.listHostedRoutes()).toEqual([route]);
  });

  it('fences stale release from newer owner generation', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('release-fence');
    await stub.bootstrap({ id: 'release-fence', name: 'Routes', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
    const route = await stub.leaseHostedRoute({ hostname: 'app--alpha-aaaa--workspace--test-srv.gssh.dev', workspaceId: 'workspace', serviceName: 'app', source: 'declared', machineId: 'machine-a', ingress: 'http://127.0.0.1:17000', portName: 'http', port: 17000, generation: 2, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), health: 'healthy' }, null);
    const released = await stub.releaseHostedRoute(route.hostname, 'machine-a', 1);
    expect(released).toBe(false);
    expect(await stub.listHostedRoutes()).toEqual([route]);
  });

  it.each(['archive', 'remove'])('ends the workspace URLs of a workspace it %ss', async (change) => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:urls-${change}`);
    const project = await stub.bootstrap({ id: `urls-${change}`, name: 'URLs', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
    const workspace = await stub.putWorkspace({
      id: `workspace-${change}`, projectId: project.id, kind: 'worktree', name: 'URLs', branch: `urls-${change}`,
      phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0,
    });
    const hostname = `app--${workspace.id}--test-srv.gssh.dev`;
    const route: Omit<HostedServiceRoute, 'updatedAt'> = { hostname, workspaceId: workspace.id, serviceName: 'app', source: 'declared', machineId: 'machine-a', ingress: 'http://127.0.0.1:17000', portName: 'http', port: 17000, generation: 0, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), health: 'healthy' };
    const registry = env.HOSTED_ROUTES.getByName(hostname);
    const leased = await registry.lease(env.ACCOUNT_ID, project.id, { ...route, updatedAt: new Date().toISOString() }, 'alpha');
    await stub.leaseHostedRoute(route, leased.pointer);
    expect(await stub.listHostedPointers()).toMatchObject([{ hostname, machineId: 'machine-a', setBy: 'start' }]);
    if (change === 'archive') await stub.commitWorkspaceLifecycle(workspace.id, 'archived');
    else expect(await stub.removeWorkspace(workspace.id)).toBe(true);
    expect(await stub.listHostedPointers()).toEqual([]);
    expect(await registry.get()).toBeNull();
    expect(await registry.offline()).toBeNull();
  });

  it('keeps deletion tombstones while removing workspace-owned authority state', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('deletions');
    const project = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-delete', name: 'Delete', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a',
    }));
    const workspace = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putWorkspace({
      id: 'workspace-delete', projectId: project.id, kind: 'worktree', name: 'Delete', branch: 'delete',
      phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'archived', goalId: null, expectedRevision: 0,
    }));
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.removeWorkspace(workspace.id))).toBe(true);
    const tombstone = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.deleteProject(project.revision));
    expect(tombstone).toMatchObject({ id: project.id, lifecycle: 'deleting', revision: 2 });
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listWorkspaces())).toEqual([]);
  });

  it('adds origin tracking to a project and workspaces stored before it, and forgets the state of a branch left behind', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:pre-tracking`);
    const project = await stub.bootstrap({ id: 'pre-tracking', name: 'Pre-tracking', repositoryReference: 'https://github.com/someone/pre.git', baseBranch: 'main', createdBy: 'user' });
    await stub.putWorkspace({ id: 'pre-tracking-work', projectId: project.id, kind: 'worktree', name: 'Work', branch: 'work', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await runInDurableObject(stub, async (_authority, state) => {
      for (const table of ['project', 'workspaces']) for (const column of ['remote_head', 'remote_checked_at', 'remote_behind']) state.storage.sql.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(restarted.getProject()).toMatchObject({ id: project.id, name: 'Pre-tracking', baseBranch: 'main', remote: null });
      expect(restarted.getWorkspace('pre-tracking-work')).toMatchObject({ name: 'Work', branch: 'work', remote: null });
    });

    // Nothing local holds the origin's head, so the project is behind; the absent branch is not.
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    const active = await stub.setProjectLifecycle(project.revision, 'active');
    const head = 'a'.repeat(40);
    await stub.recordRemoteHeads([{ branch: 'main', head }, { branch: 'work', head: null }]);
    expect((await stub.getProject())?.remote).toMatchObject({ head, behind: true });
    expect((await stub.getWorkspace('pre-tracking-work'))?.remote).toMatchObject({ head: null, behind: false });
    expect((await stub.getProject())?.revision).toBe(active.revision);

    const work = await stub.getWorkspace('pre-tracking-work');
    if (!work) throw new Error('Workspace is missing');
    expect((await stub.putWorkspace({ ...work, branch: 'renamed', expectedRevision: work.revision })).remote).toBeNull();
    expect((await stub.setBaseBranch(active.revision, 'develop', 'b'.repeat(40))).remote).toBeNull();
  });

  it('adds the base-rewrite record to a project and an account project list stored before it, keeping their data, and mirrors the newest', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:pre-rewrite`);
    const project = await stub.bootstrap({ id: 'pre-rewrite', name: 'Pre-rewrite', repositoryReference: 'https://github.com/someone/pre.git', baseBranch: 'main', createdBy: 'user' });
    const index = projectEnv.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.put(project);
    await runInDurableObject(stub, async (_authority, state) => {
      state.storage.sql.exec('ALTER TABLE project DROP COLUMN base_rewrite_json');
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(restarted.getProject()).toMatchObject({ id: project.id, name: 'Pre-rewrite', baseBranch: 'main', revision: project.revision });
      expect(restarted.getProject()?.rewrite).toBeUndefined();
    });
    await runInDurableObject(index, async (_index, state) => {
      state.storage.sql.exec('ALTER TABLE user_projects DROP COLUMN base_rewrite_json');
      const restarted = new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      const listed = restarted.list().find(entry => entry.id === project.id);
      expect(listed).toMatchObject({ id: project.id, name: 'Pre-rewrite', revision: project.revision });
      expect(listed?.rewrite).toBeUndefined();
    });

    // The record starts once something is recorded, and the account's list takes it.
    const followed = await stub.updateBaseRewrite({ follow: true });
    expect(followed.rewrite).toEqual({ follow: true, autoUpdate: false, diverged: null, lastReset: null, grant: null, version: 1 });
    expect((await index.list()).find(entry => entry.id === project.id)?.rewrite).toEqual(followed.rewrite);
    // A copy saved earlier, with an older record or none, never replaces it.
    await index.put({ ...project, rewrite: { follow: false, autoUpdate: false, diverged: null, lastReset: null, grant: null, version: 0 } });
    await index.put(project);
    expect((await index.list()).find(entry => entry.id === project.id)?.rewrite?.follow).toBe(true);
  });

  it('stores a new workspace\'s repositories and reads one recorded before the list as its one repository at .', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:pre-repositories`);
    const project = await stub.bootstrap({ id: 'pre-repositories', name: 'Pre-repositories', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
    const repositories = [{ repoId: 'origin', path: '.' }];
    await stub.putWorkspace({ id: 'listed-work', projectId: project.id, kind: 'worktree', name: 'Work', branch: 'work', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, repositories, expectedRevision: 0 });
    await stub.putWorkspace({ id: 'old-work', projectId: project.id, kind: 'worktree', name: 'Work', branch: 'work', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await runInDurableObject(stub, async (_authority, state) => {
      const stored = (id: string) => state.storage.sql.exec<{ repositories_json: string | null }>('SELECT repositories_json FROM workspaces WHERE workspace_id=?', id).one().repositories_json;
      expect(stored('listed-work')).toBe(JSON.stringify(repositories));
      state.storage.sql.exec('ALTER TABLE workspaces DROP COLUMN repositories_json');
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(restarted.getWorkspace('old-work')).toMatchObject({ name: 'Work', repositories });
      expect(stored('old-work')).toBeNull();
    });
  });

  it('moves an active project to another repository only at its current revision, forgetting what the old origin said', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('moved-repository');
    const project = await stub.bootstrap({ id: 'moved-repository', name: 'Moved', repositoryReference: 'https://github.com/someone/moved.git', baseBranch: 'main', createdBy: 'user' });
    await stub.putWorkspace({ id: 'moved-work', projectId: project.id, kind: 'worktree', name: 'Work', branch: 'work', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await expect(runInDurableObject(stub, (instance: ProjectAuthorityDO) => instance.setRepository(project.revision, 'https://github.com/fork/moved.git'))).rejects.toThrow('must be active');
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    const active = await stub.setProjectLifecycle(project.revision, 'active');
    await stub.recordRemoteHeads([{ branch: 'main', head: 'a'.repeat(40) }, { branch: 'work', head: 'b'.repeat(40) }]);
    await expect(runInDurableObject(stub, (instance: ProjectAuthorityDO) => instance.setRepository(active.revision - 1, 'https://github.com/fork/moved.git'))).rejects.toThrow('revision conflict');

    const moved = await stub.setRepository(active.revision, 'https://github.com/fork/moved.git');
    expect(moved).toMatchObject({ repositoryReference: 'https://github.com/fork/moved.git', baseBranch: 'main', revision: active.revision + 1, remote: null });
    expect(await stub.getWorkspace('moved-work')).toMatchObject({ branch: 'work', remote: null });
    // The same address again changes nothing.
    expect(await stub.setRepository(moved.revision, 'https://github.com/fork/moved.git')).toEqual(moved);
  });

  it('reads a stored project row as its one repository at ., following its address and base branch with nothing stored', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('legacy-repositories');
    const project = await stub.bootstrap({ id: 'legacy-repositories', name: 'Meadowlark', repositoryReference: 'https://github.com/meadowlark/site.git', baseBranch: 'main', createdBy: 'user' });
    expect(project.repositories).toEqual([{ id: 'origin', url: 'https://github.com/meadowlark/site.git', path: '.', baseBranch: 'main' }]);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    const active = await stub.setProjectLifecycle(project.revision, 'active');
    const moved = await stub.setRepository(active.revision, 'https://github.com/meadowlark/site-v2.git');
    const rebased = await stub.setBaseBranch(moved.revision, 'develop', 'c'.repeat(40));
    await runInDurableObject(stub, async (_authority, state) => {
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(restarted.getProject()).toMatchObject({ revision: rebased.revision, repositories: [{ id: 'origin', url: 'https://github.com/meadowlark/site-v2.git', path: '.', baseBranch: 'develop' }] });
    });
  });

  it('auto-dismisses failed operations when removing a workspace and hides orphaned failed operations of deleted workspaces', async () => {
    const stub = projectEnv.PROJECT_AUTHORITY.getByName('deleted-workspace-ops');
    const project = await stub.bootstrap({ id: 'deleted-workspace-ops', name: 'Cleanup', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
    await stub.putWorkspace({ id: 'ws-broken', projectId: project.id, kind: 'worktree', name: 'Broken', branch: 'broken', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'failed', goalId: null, expectedRevision: 0 });
    await runInDurableObject(stub, (_instance, state) => {
      const now = new Date().toISOString();
      state.storage.sql.exec(
        "INSERT INTO operations(operation_id,project_id,workspace_id,kind,state,steps_json,error,revision,created_by,created_at,updated_at,input_json) VALUES('op-ws-failed',?,?,'workspace.create','failed','[]','copy failed',1,'user',?,?, '{}')",
        project.id, 'ws-broken', now, now,
      );
      state.storage.sql.exec("INSERT INTO deleted_workspaces(workspace_id) VALUES('ws-already-deleted')");
      state.storage.sql.exec(
        "INSERT INTO operations(operation_id,project_id,workspace_id,kind,state,steps_json,error,revision,created_by,created_at,updated_at,input_json) VALUES('op-orphan-failed',?,?,'workspace.create','failed','[]','stale orphan',1,'user',?,?, '{}')",
        project.id, 'ws-already-deleted', now, now,
      );
    });
    // Orphaned failed op for already-deleted workspace is already excluded; live workspace's failed op is still visible.
    expect((await stub.visibleOperations()).map((op) => op.id)).toEqual(['op-ws-failed']);
    // Removing the workspace dismisses its failed op too.
    expect(await stub.removeWorkspace('ws-broken')).toBe(true);
    expect(await stub.visibleOperations()).toEqual([]);
    expect(await stub.getOperation('op-ws-failed')).toMatchObject({ dismissedAt: expect.any(String) });
  });
});

describe('UserProjectIndexDO', () => {
  it('reserves one cloud-only source definition under concurrent repair and reuses canonical repository identity', async () => {
    const index = projectEnv.USER_PROJECTS.getByName('source-concurrent');
    const source = { release: 'channel:test', branch: 'release/test', commit: 'a'.repeat(40) };
    const ensured = await Promise.all(Array.from({ length: 8 }, () => index.ensureGitSpaceProject(source)));
    expect(new Set(ensured.map((project) => project.id)).size).toBe(1);
    expect(await index.list()).toMatchObject([{ lifecycle: 'cloud-only', role: 'gitspace-source', source }]);
    await runInDurableObject(index, (instance: UserProjectIndexDO) => {
      expect(() => instance.remove(ensured[0]!.id)).toThrow();
    });

    const adopted = projectEnv.USER_PROJECTS.getByName('source-existing');
    await adopted.put({
      id: 'existing-checkout', name: 'My renamed source', lifecycle: 'active',
      repositoryReference: 'git@github.com:inKibra/gitspace.sh.git', baseBranch: 'my-source',
      role: null, source: null, revision: 3, remote: null, archivedAt: null, updatedAt: new Date(0).toISOString(),
    });
    const repaired = await adopted.ensureGitSpaceProject(source);
    expect(repaired).toMatchObject({ id: 'existing-checkout', name: 'My renamed source', role: 'gitspace-source', lifecycle: 'active', baseBranch: 'my-source' });
    expect(await adopted.list()).toHaveLength(1);
    expect(await adopted.ensureGitSpaceProject(source)).toEqual(repaired);
  });

  it('creates the built-in project with its base workspace and keeps it intact when project deletion or archival is attempted', async () => {
    const index = projectEnv.USER_PROJECTS.getByName('source-protected');
    const project = await index.ensureGitSpaceProject({ release: null, branch: 'release/test', commit: null });
    const authority = projectEnv.PROJECT_AUTHORITY.getByName('source-protected-project');
    const source = await authority.ensureGitSpaceProject(project);
    const [base] = await authority.listWorkspaces();
    expect(base).toMatchObject({ id: source.id, projectId: source.id, kind: 'base', branch: source.baseBranch, lifecycle: 'active' });
    await runInDurableObject(authority, async (instance: ProjectAuthorityDO) => {
      await expect(instance.deleteProject(source.revision)).rejects.toThrow();
      await expect(instance.setProjectLifecycle(source.revision, 'archived')).rejects.toThrow();
    });
    expect(await authority.listWorkspaces()).toEqual([base]);
    expect(await authority.getProject()).toEqual(source);
  });

  it('fills missing release provenance once without silently repinning a reserved checkout, on the GitSpace source branch', async () => {
    const index = projectEnv.USER_PROJECTS.getByName('source-provenance');
    const unresolved = await index.ensureGitSpaceProject({ release: null, branch: null, commit: null });
    expect(unresolved.baseBranch).toBe(GITSPACE_SOURCE_BRANCH);
    const pinned = await index.ensureGitSpaceProject({ release: 'channel:one', branch: 'release/one', commit: 'a'.repeat(40) });
    const repeated = await index.ensureGitSpaceProject({ release: 'channel:two', branch: 'release/two', commit: 'b'.repeat(40) });
    expect(repeated.id).toBe(unresolved.id);
    expect(repeated.source).toEqual(pinned.source);
    // The build's branch is provenance; the project's base branch stays its own.
    expect(repeated.baseBranch).toBe(GITSPACE_SOURCE_BRANCH);
  });

  it('indexes projects and locates each workspace authority', async () => {
    const stub = projectEnv.USER_PROJECTS.getByName('user-a');
    await runInDurableObject(stub, (index: UserProjectIndexDO) => index.put({
      id: 'project-a',
      name: 'Project A',
      lifecycle: 'active',
      repositoryReference: null,
      baseBranch: 'main',
      role: null,
      source: null,
      revision: 2,
      remote: null,
      archivedAt: null,
      updatedAt: new Date().toISOString(),
    }));
    await runInDurableObject(stub, (index: UserProjectIndexDO) => index.putWorkspaceLocation('workspace-a', 'project-a'));
    expect(await runInDurableObject(stub, (index: UserProjectIndexDO) => index.list('active')))
      .toMatchObject([{ id: 'project-a', lifecycle: 'active' }]);
    expect(await runInDurableObject(stub, (index: UserProjectIndexDO) => index.locateWorkspace('workspace-a', { principalId: 'user-a', accountRole: 'owner' })))
      .toBe('project-a');
  });

  it('keeps the later origin check of one project revision, whichever summary arrives last', async () => {
    const index = projectEnv.USER_PROJECTS.getByName('origin-checks');
    const summary: CloudProjectSummary = {
      id: 'checked', name: 'Checked', lifecycle: 'active', repositoryReference: 'https://github.com/someone/checked.git', baseBranch: 'main',
      role: null, source: null, revision: 2, remote: null, archivedAt: null, updatedAt: new Date().toISOString(),
    };
    const later = { head: 'b'.repeat(40), checkedAt: '2026-10-17T12:05:00.000Z', behind: true };
    await index.put({ ...summary, remote: later });
    expect((await index.put({ ...summary, remote: { head: 'a'.repeat(40), checkedAt: '2026-10-17T12:00:00.000Z', behind: false } })).remote).toEqual(later);
    expect((await index.put({ ...summary, remote: null })).remote).toEqual(later);
    // A newer revision carries the whole project, origin state included: a new base branch has none yet.
    expect((await index.put({ ...summary, baseBranch: 'develop', revision: 3 })).remote).toBeNull();
  });

  describe('memberships', () => {
    const owner = { principalId: env.ACCOUNT_ID, accountRole: 'owner' } as const;
    const member = { principalId: 'robin-meadowlark', accountRole: 'member' } as const;
    const admin = { principalId: 'ada-quillfeather', accountRole: 'admin' } as const;
    const summary = (id: string, name: string): CloudProjectSummary => ({
      id, name, lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: new Date().toISOString(),
    });
    async function account(name: string) {
      const index = projectEnv.USER_PROJECTS.getByName(name);
      for (const [id, title] of [['orchard', 'Orchard'], ['lantern', 'Lantern'], ['harbor', 'Harbor']] as const) {
        await index.put(summary(id, title));
        await index.putWorkspaceLocation(`${id}-space`, id);
      }
      return index;
    }

    it('with no membership rows, only an Owner sees any project, and sees every one as Lead, as before memberships', async () => {
      const index = await account('memberships-none');
      expect(await index.visibleProjects(owner)).toEqual(await index.list());
      expect((await index.visibleProjects(owner, 'active')).map((project) => project.id)).toEqual(['harbor', 'lantern', 'orchard']);
      expect(await index.projectAccess(owner, 'orchard')).toMatchObject({ status: 'member', role: { id: 'lead' } });
      expect(await index.projectAccess(owner, 'nowhere')).toEqual({ status: 'refused', reason: 'Project does not belong to this team' });
      expect(await index.locateWorkspace('orchard-space', owner)).toBe('orchard');
      expect(await index.visibleProjects(member)).toEqual([]);
      expect(await index.visibleProjects(admin)).toEqual([]);
    });

    it('a Member sees, reaches and locates only their projects, and is not told the others exist', async () => {
      const index = await account('memberships-member');
      await index.putProjectMember({ projectId: 'orchard', principalId: member.principalId, roleId: 'contributor', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
      expect((await index.visibleProjects(member)).map((project) => project.id)).toEqual(['orchard']);
      expect(await index.projectAccess(member, 'orchard')).toMatchObject({ status: 'member', role: { id: 'contributor', name: 'Contributor' } });
      expect(await index.projectAccess(member, 'lantern')).toEqual({ status: 'refused', reason: 'Project does not belong to this team' });
      expect(await index.locateWorkspace('orchard-space', member)).toBe('orchard');
      expect(await index.locateWorkspace('lantern-space', member)).toBeNull();
      expect(await index.removeProjectMember('orchard', member.principalId)).toEqual([]);
      expect(await index.visibleProjects(member)).toEqual([]);
      expect(await index.locateWorkspace('orchard-space', member)).toBeNull();
    });

    it('an Admin outside a project is told to join it; an edited role reads as edited; deleting a project drops its rows', async () => {
      const index = await account('memberships-admin');
      await index.putProjectMember({ projectId: 'lantern', principalId: admin.principalId, roleId: 'lead', joinedVia: 'join', addedBy: admin.principalId });
      await index.putProjectMember({ projectId: 'harbor', principalId: member.principalId, roleId: 'designer', joinedVia: 'direct', addedBy: admin.principalId });
      expect(await index.projectAccess(admin, 'orchard')).toEqual({ status: 'refused', reason: 'You’re not a member of Orchard: join it first' });
      expect(await index.projectAccess(admin, 'lantern')).toMatchObject({ status: 'member', role: { id: 'lead' } });
      await runInDurableObject(index, (_instance, state) => {
        state.storage.sql.exec("INSERT INTO project_roles(role_id,name,description,custom,allowed_json) VALUES('designer','Designer','Edited',0,?)", JSON.stringify(['chatter.post', 'phase.ship', 'not-an-action']));
      });
      expect(await index.projectAccess(member, 'harbor')).toMatchObject({ status: 'member', role: { id: 'designer', description: 'Edited', allowed: ['chatter.post', 'phase.ship'] } });
      await runInDurableObject(index, (instance: UserProjectIndexDO) => {
        expect(() => instance.putProjectMember({ projectId: 'harbor', principalId: admin.principalId, roleId: 'custom-missing', joinedVia: 'join', addedBy: admin.principalId })).toThrow('Project role custom-missing does not exist');
      });
      await index.remove('harbor');
      expect(await runInDurableObject(index, (_instance, state) => state.storage.sql.exec("SELECT principal_id FROM project_members WHERE project_id='harbor'").toArray())).toEqual([]);
    });

    it('upgrade: roles stored before the share permission keep exactly what they had, without it; a Lead has it, and an Engineer nobody edited does not', async () => {
      const index = await account('memberships-share-upgrade');
      const allowed = async (roleId: string): Promise<string[]> => {
        await index.putProjectMember({ projectId: 'orchard', principalId: member.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
        const access = await index.projectAccess(member, 'orchard');
        return access.status === 'member' ? access.role.allowed : [];
      };
      expect(await allowed('lead')).toContain('services.share');
      for (const roleId of ['engineer', 'designer', 'contributor', 'viewer']) expect(await allowed(roleId), roleId).not.toContain('services.share');
      // Every action develop's role editor could store.
      const before = ['members.manage', 'project.settings', 'workspace.create', 'workspace.claim', 'workspace.ask', 'workspace.takeover', 'workspace.assign', 'workspace.archive', 'workspace.delete', 'notes.delete', 'phase.plan', 'phase.code', 'phase.review', 'phase.ship',
        'environment.approve', 'secrets.view', 'secrets.edit', 'secrets.rules', 'connections.edit', 'automations.propose', 'automations.enable', 'chatter.post', 'chatter.pin', 'chatter.close'];
      await runInDurableObject(index, (_instance, state) => {
        state.storage.sql.exec("INSERT INTO project_roles(role_id,name,description,custom,allowed_json) VALUES('engineer','Engineer','Edited',0,?),('custom-everything','Everything','Added',1,?)", JSON.stringify(before), JSON.stringify(before));
      });
      expect(await allowed('engineer')).toEqual(before);
      expect(await allowed('custom-everything')).toEqual(before);
    });
  });

  it('what a person unlocked reaches only the workspaces they hold, so letting go keeps it for when they take one back; leaving the project or the team ends it', async () => {
    const vault = await inferenceVault();
    const projectId = `shells-${crypto.randomUUID()}`, here = `${projectId}-here`, there = `${projectId}-there`;
    const index = projectEnv.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.put(await projectEnv.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).bootstrap({ id: projectId, name: 'Shells', repositoryReference: null, baseBranch: 'main', createdBy: 'machine' }));
    for (const workspaceId of [here, there]) await index.putWorkspaceLocation(workspaceId, projectId);
    const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
    await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
    await secrets.put({ projectId, name: 'TOKEN', value: 'shell-token-value', updatedBy: env.ACCOUNT_ID });
    await secrets.setRule({ target: { scope: 'project', projectId, name: 'TOKEN' }, rule: { accountRoles: ['owner', 'admin', 'member'], projectRoles: [], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false }, roleIds: [], updatedBy: env.ACCOUNT_ID });
    const open = (principalId: string, workspaceId: string) => secrets.unlock({ projectId, workspaceId, names: ['TOKEN'], minutes: 10, confirmedWith: 'passkey', user: {
      actor: { principalId, kind: 'person', accountRole: 'member', projectRole: null, holding: true, device: 'browser' }, name: principalId, roleIds: [], projectName: 'Shells', roleNames: {},
    } });
    const unlocked = async () => (await secrets.listShells(projectId)).map((shell) => shell.principalId);
    /** Whether `principalId`'s reach their commands in `workspaceId`, as it is held now. */
    const reaches = async (principalId: string, workspaceId: string) => (await secrets.shellsReach({ projectId, workspaceId, user: {
      actor: { principalId, kind: 'person', accountRole: 'member', projectRole: null, holding: (await index.secretReach({ principalId, projectId, workspaceId, accountRole: 'member' })).holding, device: 'machine' }, name: principalId, roleIds: [], projectName: 'Shells', roleNames: {},
    } })).map((shell) => shell.refused);
    await index.claimHandle({ workspaceId: here, principalId: 'p-rina', via: 'claim' });
    await index.assignHandle({ workspaceId: here, principalId: 'p-maya', by: 'p-rina' });
    await index.claimHandle({ workspaceId: there, principalId: 'p-rina', via: 'claim' });
    await open('p-rina', here);
    await open('p-maya', here);
    expect([await reaches('p-rina', here), await reaches('p-rina', there), await reaches('p-maya', here), await reaches('p-maya', there)]).toEqual([[null], [null], [null], ['p-maya doesn’t hold this workspace']]);
    // Rina lets go here, and Sam takes over from Maya: neither is reached here any more, and nothing ends.
    expect((await index.releaseHandle({ workspaceId: here, principalId: 'p-rina' })).released).toBe(true);
    expect((await index.takeOverHandle({ workspaceId: here, principalId: 'p-sam' })).replaced).toEqual(['p-maya']);
    expect([await reaches('p-rina', here), await reaches('p-rina', there), await reaches('p-maya', here)]).toEqual([['p-rina doesn’t hold this workspace'], [null], ['p-maya doesn’t hold this workspace']]);
    expect(await unlocked()).toEqual(['p-rina', 'p-maya']);
    // Maya takes it back, and it reaches her there again.
    await index.takeOverHandle({ workspaceId: here, principalId: 'p-maya' });
    expect(await reaches('p-maya', here)).toEqual([null]);
    // Maya leaves the project, Rina the team.
    await index.putProjectMember({ projectId, principalId: 'p-maya', roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await index.removeProjectMember(projectId, 'p-maya');
    expect(await unlocked()).toEqual(['p-rina']);
    await index.releaseHandles(['p-rina']);
    expect(await unlocked()).toEqual([]);
    const closed = (await auditOutbox(vault)).filter((row) => row.action === 'secret.shell.drop');
    expect(closed.map(({ actor, subject, detail }) => ({ actor, subject, detail }))).toEqual(['p-maya', 'p-rina'].map((subject) => ({ actor: 'system', subject, detail: { name: 'TOKEN', scope: 'project', reason: 'left' } })));
  });
});
