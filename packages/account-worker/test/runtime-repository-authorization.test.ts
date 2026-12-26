import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createSignedControlRequest, credentialProtocolBase64, signCredentialAuthorityGrant, type ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachInputSchema, RuntimeAttachmentReadyInputSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import { artifactsRepositoryOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { UserRelayDO } from '../src/index.js';
import { DeviceAuthorityView } from '../src/device-authority.js';
import type { VerifiedDevice } from '@gitspace/protocol';
import { CredentialVaultDO } from '../src/application.js';
import { GitHubAppDO } from '../src/github-app.js';
import { runtimeMachineControl } from '../src/account-runtime-control.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { computer, listComputers } from './machines.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';
import { importedProjectRepository, settleCopiedProject } from '../src/cloud-workspace-lifecycle.js';
import { ProjectAuthorityDO } from '../src/project-authority.js';

const projectId = 'repository-project';
const workspaceId = 'repository-workspace';
const signingKey = new Uint8Array(32).fill(41);
const lease = { remote: 'https://artifacts.test/workspace-repository-workspace.git', plaintext: 'test-scoped-repository-token', expiresAt: '2099-01-01T00:00:00.000Z' };

const repository = { id: 'test-repo', name: 'test-repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: lease.remote };

beforeEach(() => {
  // Keep the real signed route, device grants and workspace authority. Only the
  // external Artifacts service is replaced; no test mints a live credential.
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'credentials').mockResolvedValue(lease);
});
afterEach(() => vi.restoreAllMocks());

const services: AttachmentServices = {
  seal: async () => 'test-sealed-execution-secret',
  open: async () => { throw new Error('This fixture does not recover execution secrets'); },
  dispatch: async () => { throw new Error('Repository authorization must not dispatch tools'); },
};

async function attach(machineId: string, generation: number) {
  const authority = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  await authority.runtimeSnapshot({ projectId, workspaceId });
  await runInDurableObject(authority, async (_instance, state) => {
    await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId, generation, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
  });
}

async function fixture(capabilities: Array<'storage.access' | 'space.control'>, repositoryReference: string | null = null, attached = true, repositories?: WorkspaceRepository[]) {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(19)) });
  for (const machineId of ['assigned', 'unassigned']) {
    await vault.registerDevice(signCredentialAuthorityGrant({
      version: 1, userId, machineId, generation: 1, capabilities,
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingKey)),
      exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(new Uint8Array(32).fill(37))),
    }, tenantRootPrivateKey));
  }
  await listComputers(['assigned', 'unassigned']);
  const project = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const created = await project.bootstrap({ id: projectId, name: 'Repository authorization', repositoryReference, baseBranch: 'main', createdBy: 'assigned' });
  await project.setProjectLifecycle(created.revision, 'active');
  const workspace = { id: workspaceId, projectId, kind: 'worktree' as const, name: 'Repository', branch: 'main', phase: null, sourceKind: 'branch' as const, sourceRef: 'main', sourceCommit: null, lifecycle: 'active' as const, goalId: null, expectedRevision: 0, ...repositories ? { repositories } : {} };
  await project.putWorkspace(workspace);
  const authority = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
  if (attached) await attach('assigned', 1);
  const request = (payload: Record<string, unknown> = {}, machineId = 'assigned', operation: ControlOperation = 'runtime.repository.credentials') => worker.fetch(new Request('https://auth.test/v1/control', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(createSignedControlRequest({ userId, machineId, operation, payload: { projectId, workspaceId, generation: 1, scope: 'read', ...payload }, signingPrivateKey: signingKey })),
  }), env);
  return { project, workspace, authority, request };
}

describe('signed repository credential authority', () => {
  it('does not grant repository credentials to a space-control-only device', async () => {
    const f = await fixture(['space.control']);
    const response = await f.request();
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: 'error' });
  });

  it('allows storage-only access without granting conversation control', async () => {
    const f = await fixture(['storage.access']);
    const response = await f.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', value: lease });
    expect((await f.request({}, 'assigned', 'runtime.snapshot')).status).toBe(401);
  });

  it('retains repository, project, signed-machine and generation boundaries', async () => {
    const f = await fixture(['storage.access']);
    for (const payload of [
      { repository: 'workspace-foreign' },
      { projectId: 'foreign-project' },
      { machineId: 'unassigned' },
      { generation: 0 },
    ]) {
      const response = await f.request(payload);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ status: 'error' });
    }
    expect((await f.request({}, 'unassigned')).status).toBe(400);
    expect((await f.request()).status).toBe(200);
  });

  it('keeps archived workspaces readable but refuses write credentials', async () => {
    const f = await fixture(['storage.access']);
    const writable = await f.request({ scope: 'write' });
    expect({ status: writable.status, body: await writable.json() }).toMatchObject({ status: 200, body: { status: 'ok' } });
    const definition = await f.project.getWorkspace(workspaceId);
    if (!definition) throw new Error('Workspace definition is missing');
    await f.authority.archiveWorkspace(definition);
    // Archiving detached the cache; a checkout attached afterwards may still read the archived repository, never publish.
    await attach('assigned', 2);
    expect((await f.request({ generation: 2 })).status).toBe(200);
    expect((await f.request({ scope: 'write', generation: 2 })).status).toBe(400);
  });

  it('leases an existing workspace repository without forking or importing it again', async () => {
    const f = await fixture(['storage.access']);
    for (let lease = 0; lease < 3; lease++) expect((await f.request()).status).toBe(200);
    expect(ArtifactsCodeStore.prototype.forkWorkspace).not.toHaveBeenCalled();
    expect(ArtifactsCodeStore.prototype.ensureEmptyProject).not.toHaveBeenCalled();
  });

  it('creates a missing workspace repository once, then leases it', async () => {
    const f = await fixture(['storage.access']);
    vi.mocked(ArtifactsCodeStore.prototype.credentials).mockRejectedValueOnce(Object.assign(new Error('Repository not found'), { name: 'ArtifactsError', code: 'NOT_FOUND' }));
    const leased = await f.request();
    expect({ status: leased.status, body: await leased.json() }).toEqual({ status: 200, body: { status: 'ok', value: lease } });
    expect(ArtifactsCodeStore.prototype.forkWorkspace).toHaveBeenCalledTimes(1);
  });

  it('leases the cloud workspace repository only to a machine with a live checkout', async () => {
    // The machine git remote binds only the repository; it carries no attachment generation.
    const binding = { workspaceId: undefined, generation: undefined, repository: `workspace-${workspaceId}` };
    const f = await fixture(['storage.access'], null, false);
    expect((await f.request(binding, 'unassigned')).status).toBe(400);
    await attach('unassigned', 2);
    const read = await f.request(binding, 'unassigned');
    expect(read.status, await read.text()).toBe(200);
    const write = await f.request({ ...binding, scope: 'write' }, 'unassigned');
    expect(write.status, await write.text()).toBe(200);
  });

  it('leases an extra repository only to a request naming its workspace, and never parses a workspace name further', async () => {
    const list = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }];
    const f = await fixture(['storage.access'], null, true, list);
    const extra = artifactsRepositoryOf(list, workspaceId, 'lib');
    const unnamed = await f.request({ workspaceId: undefined, generation: undefined, repository: extra });
    expect(unnamed.status).toBe(400);
    expect(JSON.stringify(await unnamed.json())).toContain('a lease of any other repository names its workspace');
    const named = await f.request({ repository: extra });
    expect({ status: named.status, body: await named.json() }).toEqual({ status: 200, body: { status: 'ok', value: lease } });
    expect(ArtifactsCodeStore.prototype.credentials).toHaveBeenLastCalledWith(extra, 'read');
    // The first repository's name still names its workspace.
    expect((await f.request({ workspaceId: undefined, generation: undefined, repository: `workspace-${workspaceId}` })).status).toBe(200);
    expect(ArtifactsCodeStore.prototype.credentials).toHaveBeenLastCalledWith(`workspace-${workspaceId}`, 'read');
    // `workspace-<id>-<repo>` is the name of workspace `<id>-<repo>`, never of a repository `<repo>`.
    expect((await f.request({ workspaceId: undefined, generation: undefined, repository: `workspace-${workspaceId}-lib` })).status).toBe(400);
    expect((await f.request({ repository: `workspace-${workspaceId}-lib` })).status).toBe(400);
    // A missing extra repository is created empty on its first lease, never from the project.
    const created = vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyRepository').mockResolvedValue();
    vi.mocked(ArtifactsCodeStore.prototype.credentials).mockRejectedValueOnce(Object.assign(new Error('Repository not found'), { name: 'ArtifactsError', code: 'NOT_FOUND' }));
    const first = await f.request({ repository: extra, scope: 'write' });
    expect({ status: first.status, body: await first.json() }).toEqual({ status: 200, body: { status: 'ok', value: lease } });
    expect(created).toHaveBeenCalledTimes(1);
    expect(created.mock.calls[0]![0]).toBe(extra);
    expect(ArtifactsCodeStore.prototype.credentials).toHaveBeenLastCalledWith(extra, 'write');
    expect(ArtifactsCodeStore.prototype.forkWorkspace).not.toHaveBeenCalled();
  });

  it('lets a machine write the project repository when someone asked it to copy the project in, while it waits for that', async () => {
    const f = await fixture(['storage.access'], 'https://github.com/acme-labs/widgets.git', false);
    const copy = { workspaceId: undefined, generation: undefined, repository: `project-${projectId}`, scope: 'write' };
    const awaits = vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
    expect((await f.request(copy, 'unassigned')).status).toBe(403);
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).beginMachineTask('unassigned', { kind: 'copy', projectId, ref: 'copy-1' });
    const copied = await f.request(copy, 'unassigned');
    expect({ status: copied.status, body: await copied.json() }).toEqual({ status: 200, body: { status: 'ok', value: lease } });
    expect(ArtifactsCodeStore.prototype.credentials).toHaveBeenCalledWith(`project-${projectId}`, 'write');
    // Once its base branch landed, only a machine attached to the base workspace seeds it.
    awaits.mockResolvedValue(false);
    const refused = await f.request(copy, 'unassigned');
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain('Project repository lease requires a checkout of the base workspace on this machine');
  });

  it('authorizes leases from the stored checkout records while the workspace runtime cannot start', async () => {
    const f = await fixture(['storage.access']);
    await runInDurableObject(f.authority, async (_instance, state) => {
      // A fresh instance over the attached workspace: its runtime is closed, and opening it would fail.
      const cold = new SpaceAuthorityDO(state, {
        ...env,
        USER_SETTINGS: new Proxy(env.USER_SETTINGS, { get() { throw new Error('The workspace runtime was started'); } }),
        PROJECT_AUTHORITY: new Proxy(env.PROJECT_AUTHORITY, { get() { throw new Error('The project was consulted'); } }),
      });
      await state.blockConcurrencyWhile(async () => {});
      const routed = { ...env, SPACE_AUTHORITY: new Proxy(env.SPACE_AUTHORITY, { get: (target, key) => key === 'get' ? () => cold : key === 'idFromName' ? (name: string) => target.idFromName(name) : Reflect.get(target, key) }) };
      const request = (machineId: string, payload: Record<string, unknown>) => runtimeMachineControl(routed, createSignedControlRequest({
        userId: env.ACCOUNT_ID, machineId, operation: 'runtime.repository.credentials', payload: { projectId, scope: 'read', ...payload }, signingPrivateKey: signingKey,
      }), { id: machineId, label: machineId, owner: null, workspaces: [], tasks: [] });
      // A checkout's lease at its generation, and a git remote's, which names only the repository.
      await expect(request('assigned', { workspaceId, generation: 1 })).resolves.toEqual(lease);
      await expect(request('assigned', { repository: `workspace-${workspaceId}` })).resolves.toEqual(lease);
      await expect(request('assigned', { workspaceId, generation: 0 })).rejects.toThrow('Repository lease requires current checkout ownership');
      await expect(request('unassigned', { repository: `workspace-${workspaceId}` })).rejects.toThrow('Repository lease requires current checkout ownership');
    });
  });

  it('stops showing a refused import once a machine copied the repository in', async () => {
    const f = await fixture(['storage.access'], 'https://github.com/acme-labs/widgets.git', false);
    const project = (await f.project.getProject())!;
    const imported = vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockResolvedValue(false);
    const importing = vi.spyOn(ArtifactsCodeStore.prototype, 'importProject').mockRejectedValue(new Error('This repository is private'));
    await expect(importedProjectRepository(env, project)).rejects.toThrow('This repository is private');
    expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.import').map(operation => operation.state)).toEqual(['failed']);
    // A machine copied the base branch in: the next lease queues an import that completes from the copy.
    imported.mockResolvedValue(true);
    importing.mockResolvedValue(repository);
    await importedProjectRepository(env, project);
    await vi.waitFor(async () => {
      expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.import').map(operation => operation.state)).toEqual(['succeeded']);
    }, { timeout: 10_000 });
    // With nothing failed left, a lease adds no operation.
    await importedProjectRepository(env, project);
    expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.import')).toHaveLength(1);
  });

  it('settles a refused import from a copied project, and leaves one still waiting for its copy alone', async () => {
    const f = await fixture(['storage.access'], 'https://github.com/acme-labs/widgets.git', false);
    const imported = vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockResolvedValue(false);
    const importing = vi.spyOn(ArtifactsCodeStore.prototype, 'importProject').mockRejectedValue(new Error('This repository is private'));
    await expect(importedProjectRepository(env, (await f.project.getProject())!)).rejects.toThrow('This repository is private');
    await settleCopiedProject(env, projectId);
    expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.import').map(operation => operation.state)).toEqual(['failed']);
    imported.mockResolvedValue(true);
    importing.mockResolvedValue(repository);
    await settleCopiedProject(env, projectId);
    await vi.waitFor(async () => {
      expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.import').map(operation => operation.state)).toEqual(['succeeded']);
    }, { timeout: 10_000 });
  });
});

describe('signed checkout origin access', () => {
  const installationToken = { token: 'ghs_test-installation-token', expiresAt: '2099-01-01T00:00:00.000Z' };
  async function originFixture(repositoryReference: string, capabilities: Array<'storage.access' | 'space.control'> = ['storage.access'], repositories?: WorkspaceRepository[]) {
    const f = await fixture(capabilities, repositoryReference, true, repositories);
    const [attachment] = await f.authority.runtimeAttachmentRecords({ projectId, workspaceId });
    if (!attachment) throw new Error('The fixture attached no checkout');
    const tokens = vi.spyOn(GitHubAppDO.prototype, 'repositoryToken').mockResolvedValue(installationToken);
    // The App's installation covers Owner/Repo; GitHub itself is never called.
    await runInDurableObject(env.GITHUB_APP.getByName(env.ACCOUNT_ID), (_instance, state) => {
      state.storage.sql.exec('INSERT OR IGNORE INTO installation_repositories(installation_id, full_name) VALUES (?, ?)', 7, 'Owner/Repo');
    });
    const lease = { machineId: 'assigned', attachmentId: attachment.attachmentId, generation: 1 };
    const token = (access: 'read' | 'write', payload: Record<string, unknown> = {}, machineId = 'assigned') => f.request({ ...lease, access, ...payload }, machineId, 'runtime.repository.githubToken');
    const store = (run: (attachments: AttachmentStore) => unknown) => runInDurableObject(f.authority, async (_instance, state) => { run(new AttachmentStore(state.storage, services)); });
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.putWorkspaceLocation(workspaceId, projectId);
    return {
      ...f, attachment, lease, tokens, token, store, origin: (payload: Record<string, unknown> = {}) => f.request({ ...lease, ...payload }, 'assigned', 'runtime.repository.originAccess'),
      /** `principalId` claims the workspace's handle. */
      hold: (principalId: string) => index.claimHandle({ workspaceId, principalId, via: 'claim' }),
      /** `principalId` takes the workspace's handle over from its holders. */
      takeOver: (principalId: string) => index.takeOverHandle({ workspaceId, principalId }),
      /** The machine becomes the own computer of `owner`, an Engineer of the project, whose SSH key pushes too; until
       * then it is the team's. */
      own: async (owner: string) => {
        const project = await f.project.getProject();
        if (!project) throw new Error('The fixture has no project');
        await index.put(project);
        await actAs(`${owner}-browser`, owner, 'member');
        await index.putProjectMember({ projectId, principalId: owner, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
        await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine(computer('assigned', owner));
      },
    };
  }
  /** A person's GitSpace commit identity, which their checkouts commit as when they set no Git identity of their own. */
  const gitSpaceIdentity = (principalId: string) => ({ name: principalId, email: `${principalId}@users.${new URL(env.ACCOUNT_URL).host}` });

  it('routes a covered origin, in any address form, through installation tokens', async () => {
    const f = await originFixture('git@github.com:owner/repo.git');
    const route = await f.origin();
    expect(route.headers.get('cache-control')).toBe('private, no-store');
    expect(await route.json()).toEqual({ status: 'ok', value: { kind: 'github-app', repository: 'owner/repo', author: null } });
    // Same checkout authorization as a repository lease: a foreign generation learns nothing.
    expect((await f.origin({ generation: 0 })).status).toBe(400);
  });

  it('answers an uncovered GitHub origin on a person\'s own machine with the SSH route and refuses it any token', async () => {
    const f = await originFixture('https://github.com/someone/else.git');
    await f.own('ada');
    expect(await (await f.origin()).json()).toEqual({ status: 'ok', value: { kind: 'ssh', author: null } });
    const refused = await f.token('read');
    const body = await refused.json();
    expect({ status: refused.status, body }).toMatchObject({ status: 400, body: { status: 'error' } });
    // The refusal names what is missing and where to fix it.
    expect(JSON.stringify(body)).toContain("A GitHub App token for someone/else needs the GitSpace App on someone: install it from the project's page.");
    expect(f.tokens).not.toHaveBeenCalled();
  });

  it('answers a checkout of a paused workspace with its own refusal, which a machine does not retry', async () => {
    const f = await originFixture('git@github.com:owner/repo.git');
    await f.authority.pauseStorage('Runaway writes');
    const refused = await f.origin();
    expect({ status: refused.status, body: await refused.json() }).toMatchObject({ status: 423, body: { status: 'error', error: { code: 'WORKSPACE_PAUSED', message: expect.stringContaining('Runaway writes') } } });
  });

  it('issues tokens only to this machine\'s current checkout, and push tokens only once it is ready', async () => {
    const f = await originFixture('https://github.com/Owner/Repo');
    const read = await f.token('read');
    expect(read.headers.get('cache-control')).toBe('private, no-store');
    expect(await read.json()).toEqual({ status: 'ok', value: installationToken });
    expect(f.tokens).toHaveBeenLastCalledWith('Owner/Repo', 'read', projectId);
    // Still attaching: it may fetch, never push.
    expect((await f.token('write')).status).toBe(400);

    for (const [payload, machineId] of [
      [{ generation: 2 }, 'assigned'],
      [{ generation: 0 }, 'assigned'],
      [{ attachmentId: 'another-attachment' }, 'assigned'],
      [{ projectId: 'foreign-project' }, 'assigned'],
      [{ machineId: 'unassigned' }, 'assigned'],
      [{}, 'unassigned'],
      [{ machineId: 'unassigned' }, 'unassigned'],
    ] satisfies Array<[Record<string, unknown>, string]>) {
      const refused = await f.token('read', payload, machineId);
      expect({ payload, machineId, status: refused.status }).toEqual({ payload, machineId, status: 400 });
    }
    // An unregistered machine is not authenticated at all.
    expect((await f.token('read', {}, 'stranger')).status).toBe(401);
    expect(f.tokens).toHaveBeenCalledTimes(1);

    await f.store(attachments => attachments.ready(RuntimeAttachmentReadyInputSchema.parse({ projectId, workspaceId, ...f.lease, commit: 'a'.repeat(40), prerequisitesComplete: true, capabilities: [] })));
    expect(await (await f.token('write')).json()).toEqual({ status: 'ok', value: installationToken });
    expect(f.tokens).toHaveBeenLastCalledWith('Owner/Repo', 'write', projectId);

    await f.store(attachments => attachments.detach(f.attachment));
    expect((await f.token('read')).status).toBe(400);
    expect((await f.origin()).status).toBe(400);
    expect(f.tokens).toHaveBeenCalledTimes(2);
  });

  it('refuses a device that may not read repository storage', async () => {
    const f = await originFixture('https://github.com/Owner/Repo', ['space.control']);
    expect((await f.token('read')).status).toBe(401);
    expect((await f.origin()).status).toBe(401);
    expect(f.tokens).not.toHaveBeenCalled();
  });

  it('answers each repository of a workspace by its own origin, and no repository the workspace lacks', async () => {
    const getProject = ProjectAuthorityDO.prototype.getProject;
    // `lib` and `docs` are both covered; the workspace holds `api` and `lib` only.
    vi.spyOn(ProjectAuthorityDO.prototype, 'getProject').mockImplementation(function (this: ProjectAuthorityDO) {
      const summary = getProject.call(this);
      return summary?.id === projectId ? { ...summary, repositories: [
        { id: 'api', url: 'https://github.com/someone/api.git', path: 'api', baseBranch: 'main' },
        { id: 'lib', url: 'https://github.com/Owner/Repo.git', path: 'lib', baseBranch: 'main' },
        { id: 'docs', url: 'https://github.com/Owner/Repo.git', path: 'docs', baseBranch: 'main' },
      ] } : summary;
    });
    const f = await originFixture('https://github.com/someone/api.git', ['storage.access'], [{ repoId: 'api', path: 'api' }, { repoId: 'lib', path: 'lib' }]);
    // Without `repoId`: the workspace's first repository, which no installation covers.
    expect(await (await f.origin()).json()).toEqual({ status: 'ok', value: { kind: 'ssh', author: null, holderPush: { repository: 'someone/api' } } });
    expect((await f.token('read')).status).toBe(400);
    expect(await (await f.origin({ repoId: 'lib' })).json()).toEqual({ status: 'ok', value: { kind: 'github-app', repository: 'Owner/Repo', author: null } });
    expect(await (await f.token('read', { repoId: 'lib' })).json()).toEqual({ status: 'ok', value: installationToken });
    expect(f.tokens).toHaveBeenLastCalledWith('Owner/Repo', 'read', projectId);
    expect((await f.origin({ repoId: 'docs' })).status).toBe(400);
    expect((await f.token('read', { repoId: 'docs' })).status).toBe(400);
    expect(f.tokens).toHaveBeenCalledTimes(1);
  });

  /** A bash dispatch the workspace keeps, as the dispatch builder sends it to this machine's checkout. */
  async function keep(f: { authority: DurableObjectStub<SpaceAuthorityDO>; lease: { machineId: string; attachmentId: string; generation: number } }, attemptId: string, sent: Record<string, unknown>) {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId, workspaceId, ...f.lease, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: attemptId, attemptId,
      tool: 'bash', args: { command: 'git push' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe', ...sent,
    });
    await runInDurableObject(f.authority, (_instance, state) => {
      state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
    });
  }

  it('answers a command sent as its person with that person\'s token, by its attempt, for the origin git names', async () => {
    const f = await originFixture('https://github.com/Owner/Repo');
    const own = { token: 'github_pat_ada', expiresAt: '2099-01-01T00:00:00.000Z', source: 'fine-grained' as const };
    const person = vi.spyOn(GitHubAppDO.prototype, 'personRepositoryToken').mockResolvedValue(own);
    const ada = { principalId: 'ada', git: null };
    await keep(f, 'attempt-ada', { principal: ada, github: { mode: 'person' } });
    await keep(f, 'attempt-plain', { principal: ada });
    await keep(f, 'attempt-elsewhere', { principal: ada, github: { mode: 'person' }, attachmentId: 'another-attachment' });
    expect(await (await f.token('read', { attemptId: 'attempt-ada' })).json()).toEqual({ status: 'ok', value: own });
    expect(person).toHaveBeenLastCalledWith('ada', 'Owner/Repo', 'read', [], projectId);
    // Git names the origin in its own case; only an origin of the workspace's repositories is answered.
    expect(await (await f.token('read', { attemptId: 'attempt-ada', repository: 'owner/repo' })).json()).toEqual({ status: 'ok', value: own });
    expect((await f.token('read', { attemptId: 'attempt-ada', repository: 'someone/else' })).status).toBe(400);
    // A command sent without its person, one sent to another checkout, and one never sent get nothing.
    for (const attemptId of ['attempt-plain', 'attempt-elsewhere', 'attempt-unknown']) {
      expect({ attemptId, status: (await f.token('read', { attemptId })).status }).toEqual({ attemptId, status: 400 });
    }
    // A push still needs a ready checkout.
    expect((await f.token('write', { attemptId: 'attempt-ada' })).status).toBe(400);
    expect(person).toHaveBeenCalledTimes(2);
    expect(f.tokens).not.toHaveBeenCalled();
    // Its machine answered, or its deadline passed: whatever it left running gets no token, and is told why.
    await keep(f, 'attempt-late', { principal: ada, github: { mode: 'person' }, deadlineAt: '2026-01-01T00:00:00.000Z' });
    await runInDurableObject(f.authority, (_instance, state) => { state.storage.sql.exec('UPDATE runtime_host_dispatch SET ended_at = ? WHERE id = ?', Date.now(), 'attempt-ada'); });
    for (const attemptId of ['attempt-ada', 'attempt-late']) {
      const refused = await f.token('read', { attemptId });
      expect({ attemptId, status: refused.status, text: JSON.stringify(await refused.json()) }).toEqual({ attemptId, status: 400, text: expect.stringContaining('This command has ended, so it gets no GitHub token any more') });
    }
    expect(person).toHaveBeenCalledTimes(2);
  });

  it('gives a command whose person has no GitHub of their own the installation token', async () => {
    const f = await originFixture('https://github.com/Owner/Repo');
    await keep(f, 'attempt-bo', { principal: { principalId: 'bo', git: null }, github: { mode: 'person' } });
    expect(await (await f.token('read', { attemptId: 'attempt-bo' })).json()).toEqual({ status: 'ok', value: { ...installationToken, source: 'installation' } });
    expect(f.tokens).toHaveBeenLastCalledWith('Owner/Repo', 'read', projectId);
  });

  it('gives a command no person started the installation token: the team\'s', async () => {
    const f = await originFixture('https://github.com/Owner/Repo');
    const people = vi.spyOn(CredentialVaultDO.prototype, 'openGitHubPersonTokens');
    await keep(f, 'attempt-nightly', { github: { mode: 'person' } });
    expect(await (await f.token('read', { attemptId: 'attempt-nightly' })).json()).toEqual({ status: 'ok', value: { ...installationToken, source: 'installation' } });
    expect(f.tokens).toHaveBeenLastCalledWith('Owner/Repo', 'read', projectId);
    expect(people).not.toHaveBeenCalled();
    people.mockRestore();
  });

  it('answers no token for an origin the App does not cover when the command\'s person has none of their own', async () => {
    const f = await originFixture('https://github.com/someone/else');
    // The real installation token route: no installation covers someone/else.
    f.tokens.mockRestore();
    await keep(f, 'attempt-bo', { principal: { principalId: 'bo', git: null }, github: { mode: 'person' } });
    await keep(f, 'attempt-nightly', { github: { mode: 'person' } });
    for (const attemptId of ['attempt-bo', 'attempt-nightly']) {
      const refused = await f.token('read', { attemptId });
      expect({ attemptId, status: refused.status, body: await refused.json() }).toMatchObject({ attemptId, status: 400, body: { status: 'error' } });
    }
  });

  it('on a team machine, routes an uncovered GitHub origin\'s pushes to the workspace\'s first holder, refused when nobody holds it', async () => {
    const f = await originFixture('https://github.com/someone/else.git');
    expect(await (await f.origin()).json()).toEqual({ status: 'ok', value: { kind: 'ssh', author: null, holderPush: { repository: 'someone/else' } } });
    const nobody = await f.token('read');
    expect({ status: nobody.status, text: JSON.stringify(await nobody.json()) }).toEqual({ status: 400, text: expect.stringContaining('Pushing to github.com/someone/else needs a person\'s credentials: nobody holds this workspace.') });
    const holderToken = { token: 'github_pat_ada', expiresAt: '2099-01-01T00:00:00.000Z', source: 'fine-grained' as const };
    const holder = vi.spyOn(GitHubAppDO.prototype, 'holderRepositoryToken').mockResolvedValue(holderToken);
    await f.hold('ada');
    expect(await (await f.token('read')).json()).toEqual({ status: 'ok', value: holderToken });
    expect(holder).toHaveBeenLastCalledWith(undefined, ['ada'], 'someone/else', projectId);
    expect(f.tokens).not.toHaveBeenCalled();
  });

  it('on a team machine, pushes git a person\'s terminal or run runs as that person, and a terminal of an unknown device as the first holder', async () => {
    const f = await originFixture('https://github.com/someone/else.git');
    await f.hold('ada');
    const holderToken = { token: 'github_pat_person', expiresAt: '2099-01-01T00:00:00.000Z', source: 'fine-grained' as const };
    const holder = vi.spyOn(GitHubAppDO.prototype, 'holderRepositoryToken').mockResolvedValue(holderToken);
    // A lifecycle or approved script run Bo asked for.
    expect(await (await f.token('read', { principalId: 'bo' })).json()).toEqual({ status: 'ok', value: holderToken });
    expect(holder).toHaveBeenLastCalledWith('bo', ['ada'], 'someone/else', projectId);
    // A terminal Cy's browser opened: its device acts as Cy.
    const browser: VerifiedDevice = { deviceId: 'device-cy', kind: 'browser', label: 'Cy’s browser', scope: { kind: 'user' }, capabilities: [], canDelegate: false, signingPublicKey: new Uint8Array(32), generation: 1, boundAt: 0, expiresAt: null };
    const { device: verify, devicePrincipal: principalOf } = DeviceAuthorityView.prototype;
    const device = vi.spyOn(DeviceAuthorityView.prototype, 'device').mockImplementation(function (this: DeviceAuthorityView, deviceId, now) { return deviceId === 'device-cy' ? browser : verify.call(this, deviceId, now); });
    vi.spyOn(DeviceAuthorityView.prototype, 'devicePrincipal').mockImplementation(function (this: DeviceAuthorityView, deviceId) { return deviceId === 'device-cy' ? { principalId: 'cy', accountRole: 'member' } : principalOf.call(this, deviceId); });
    expect(await (await f.token('read', { deviceId: 'device-cy' })).json()).toEqual({ status: 'ok', value: holderToken });
    expect(holder).toHaveBeenLastCalledWith('cy', ['ada'], 'someone/else', projectId);
    expect(device).toHaveBeenCalledWith('device-cy', expect.any(Number));
    // A device the team doesn't know (revoked, or never enrolled) names no one: the first holder's.
    await f.token('read', { deviceId: 'device-gone' });
    expect(holder).toHaveBeenLastCalledWith(undefined, ['ada'], 'someone/else', projectId);
  });

  it('on a team machine, gives a command\'s push to an uncovered origin its holder\'s credentials, and none to a turn no person started', async () => {
    const f = await originFixture('https://github.com/someone/else.git');
    await f.hold('ada');
    await keep(f, 'attempt-nightly', { github: { mode: 'person' } });
    await keep(f, 'attempt-bo', { principal: { principalId: 'bo', git: null }, github: { mode: 'person' } });
    const system = await f.token('read', { attemptId: 'attempt-nightly' });
    expect({ status: system.status, text: JSON.stringify(await system.json()) }).toEqual({ status: 400, text: expect.stringContaining('Pushing to github.com/someone/else needs a person\'s credentials: no person started this turn.') });
    const holderToken = { token: 'github_pat_ada', expiresAt: '2099-01-01T00:00:00.000Z', source: 'fine-grained' as const };
    const holder = vi.spyOn(GitHubAppDO.prototype, 'holderRepositoryToken').mockResolvedValue(holderToken);
    expect(await (await f.token('read', { attemptId: 'attempt-bo' })).json()).toEqual({ status: 'ok', value: holderToken });
    expect(holder).toHaveBeenLastCalledWith('bo', ['ada'], 'someone/else', projectId);
    expect(f.tokens).not.toHaveBeenCalled();
  });

  it('names the workspace\'s first holder\'s Git profile for its checkouts, and tells the machines when its holders change', async () => {
    const f = await originFixture('git@github.com:owner/repo.git');
    const notices = vi.spyOn(UserRelayDO.prototype, 'notifyMachines');
    await f.hold('ada');
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith('all', { topics: ['settings'], workspaceId }));
    expect(await (await f.origin()).json()).toEqual({ status: 'ok', value: { kind: 'github-app', repository: 'owner/repo', author: gitSpaceIdentity('ada') } });
    notices.mockClear();
    await f.takeOver('bo');
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith('all', { topics: ['settings'], workspaceId }));
    expect(await (await f.origin()).json()).toEqual({ status: 'ok', value: { kind: 'github-app', repository: 'owner/repo', author: gitSpaceIdentity('bo') } });
  });
});

describe('signed machine Update base', () => {
  it('runs Update base with a copy only for a machine attached to the base workspace, ready or not', async () => {
    const f = await fixture(['storage.access', 'space.control'], 'https://github.com/acme-labs/widgets.git', false);
    const base = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    await base.runtimeSnapshot({ projectId, workspaceId: projectId });
    // `assigned` is attaching to the base workspace (its checkout can't be made until the copy moves on); `unassigned`
    // only checks out a worktree workspace.
    await attach('unassigned', 1);
    await runInDurableObject(base, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId: projectId, machineId: 'assigned', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    const copied = { baseBranch: 'main', previous: 'a'.repeat(40), commit: 'b'.repeat(40) };
    const refused = await f.request({ copied }, 'unassigned', 'project.base.update');
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain('Update base from a machine requires its attachment to the base workspace');
    expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.updateBase')).toEqual([]);
    const queued = await f.request({ copied }, 'assigned', 'project.base.update');
    const body = await queued.json();
    expect({ status: queued.status, body }).toMatchObject({ status: 200, body: { status: 'ok', value: { operationId: expect.any(String) } } });
    expect((await f.project.visibleOperations()).filter(operation => operation.kind === 'project.updateBase')).toHaveLength(1);
  });
});
