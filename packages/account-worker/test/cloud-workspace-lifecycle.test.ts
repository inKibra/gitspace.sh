import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, createSignedRpcFetch, credentialProtocolBase64, signDeviceInvite, type DeviceCapability } from '@gitspace/protocol';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { createRoutedTransport } from '@gitspace/protocol/routed-transport';
import { RuntimeAttachmentSchema, RuntimeIdentitySchema, RuntimeMachineIdSchema, RuntimeSnapshotSchema, RuntimeToolResultSchema, type RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore, GitDiscoveryError, type WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { z } from 'zod';
import { createBrowserClient } from 'result-rpc/client';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Result } from 'better-result';
import { tenantRootPrivateKey } from './setup.js';
import { createAccountWorkspaceRuntime } from '../src/account-runtime-host.js';
import { changeAgentWorkspace, queueAutoBaseUpdate, queueBaseRewriteCheck, updateCloudProjectBase } from '../src/cloud-workspace-lifecycle.js';
import { readCloudSpaceView } from '../src/cloud-project.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { WORKER_VERSION } from '../src/storage-quarantine.js';
import { readSourceCheckpoint, readWorkspaceMetadata } from '../src/workspace-metadata.js';
import { spaceContextName } from '../src/account-objects.js';
import { artifactsRepositoryOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { GitHubAppDO } from '../src/github-app.js';
import { UserRelayDO } from '../src/index.js';
import { MAX_CONCURRENT_WORKSPACE_OPERATIONS, ProjectAuthorityDO, selectRunnableOperations, UserProjectIndexDO } from '../src/project-authority.js';
import { FleetCatalogDO } from '../src/fleet-catalog.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { PlanDoc, QuestionsDoc, WorkspaceDoc } from '@gitspace/runtime-core';
import { applyImmutable } from '@earendil-works/chord/delta';
import { network } from './network.js';
import { listComputers } from './machines.js';
import { actAs } from './principals.js';
import { confirmingStepUps } from './fixtures/passkeys.js';

afterEach(() => vi.restoreAllMocks());

const commit = (digit: string) => digit.repeat(40);
const noAttach = async (): Promise<never> => { throw new Error('Unexpected machine attach'); };
/** No runtime here sends a GitSpace request, so none holds a settle. */
const noHeldSettles = { hold: async () => {}, flush: async () => {} };

/** Artifacts is the only service outside the account: refs per repository, forks (with the commit a new workspace starts
 * from), branch writes and deletions. */
function cloudArtifacts() {
  const refs = new Map<string, string>();
  const forks: Array<{ workspaceId: string; source: string | undefined; start?: string | null }> = [];
  const deleted: string[] = [];
  const repository = (name: string): ArtifactsRepoInfo => ({ id: name, name, description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: `https://artifacts.invalid/${name}.git` });
  const ref = (name: string, value: string) => `${name} ${value === 'HEAD' || value.startsWith('refs/') ? value : `refs/heads/${value}`}`;
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockImplementation(async ({ repository: name }) => repository(name));
  vi.spyOn(ArtifactsCodeStore.prototype, 'importProject').mockImplementation(async ({ repository: name }) => repository(name));
  // A project repository holding any ref holds its import.
  vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockImplementation(async ({ repository: name }) => [...refs.keys()].some(key => key.startsWith(`${name} `)));
  // A repository forks once; later calls find it as it is.
  const named: string[] = [];
  const fork = (entry: { workspaceId: string; source: string | undefined; start?: string | null }, from: string, name = `workspace-${entry.workspaceId}`) => {
    if (!named.includes(name)) {
      named.push(name);
      forks.push(entry);
      for (const [key, value] of [...refs]) if (key.startsWith(`${from} `)) refs.set(`${name} ${key.slice(from.length + 1)}`, value);
    }
    return repository(name);
  };
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockImplementation(async (projectId, workspaceId) => fork({ workspaceId, source: undefined }, `project-${projectId}`));
  const createRepository = vi.spyOn(ArtifactsCodeStore.prototype, 'createWorkspaceRepository').mockImplementation(async ({ workspaceId, name, source, start }) => fork({ workspaceId, source, start }, source, name));
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (name, value) => refs.get(ref(name, value)) ?? null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveAdvertisedRef').mockImplementation(async (name, value) => refs.get(ref(name, value)) ?? null);
  const copyCommit = vi.spyOn(ArtifactsCodeStore.prototype, 'copyCommit').mockImplementation(async (source, destination, value, hash, previous) => {
    if (![...refs].some(([key, commit]) => key.startsWith(`${source} `) && commit === hash)) throw new Error('Source commit is missing');
    const current = refs.get(ref(destination, value));
    if (current && current !== previous && current !== hash) throw new Error('Snapshot conflict: checkpoint ref has advanced');
    refs.set(ref(destination, value), hash);
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (name, hash) => [...refs].some(([key, value]) => key.startsWith(`${name} `) && value === hash)
    ? { hash, treeHash: commit('9'), parents: [], message: 'source', author: { name: 'a', email: 'a@test' }, committer: { name: 'a', email: 'a@test' }, authoredAt: 0, committedAt: 0 }
    : null);
  // `destination` is disjoint from `source` when `source` holds none of the commits `destination`'s refs name (`from`, when given).
  vi.spyOn(ArtifactsCodeStore.prototype, 'isDisjoint').mockImplementation(async (source, destination, from) => {
    const held = (name: string) => [...refs].flatMap(([key, value]) => key.startsWith(`${name} `) ? [value] : []);
    const shared = held(source);
    return (from === null ? held(destination) : [from]).every(hash => !shared.includes(hash));
  });
  const setBranch = vi.spyOn(ArtifactsCodeStore.prototype, 'setBranch').mockImplementation(async (name, branch, value) => { refs.set(ref(name, branch), value); });
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockImplementation(async (name, workspaceId, branch) => {
    const head = refs.get(ref(name, branch));
    return head ? { checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: head, branch, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: commit('9'), worktreeTree: commit('9') } : null;
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'deleteRepository').mockImplementation(async (name) => { deleted.push(name); return true; });
  // A re-forked base repository holds only its branch and checkpoint, both at the commit asked for.
  const refork = vi.spyOn(ArtifactsCodeStore.prototype, 'reforkBaseRepository').mockImplementation(async ({ destination, branch, checkpointRef, commit: head }) => {
    for (const key of [...refs.keys()]) if (key.startsWith(`${destination} `)) refs.delete(key);
    refs.set(ref(destination, branch), head);
    refs.set(ref(destination, checkpointRef), head);
  });
  // An opened runtime indexes its snapshot for code_search; these source trees are empty.
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(() => ({ readTree: async () => [], readBlob: async () => null, readCommit: async () => null, log: async () => [], close: async () => {} }));
  return { refs, forks, named, deleted, setBranch, copyCommit, createRepository, refork };
}

/** Commit graphs the cloud compares, readable from any repository: each commit's parents, newer digits committed later. */
function cloudHistory(graph: Record<string, string[]>) {
  const metadata = (hash: string): ArtifactsCommitMetadata => ({ hash, treeHash: commit('9'), parents: graph[hash] ?? [], message: 'history', author: { name: 'a', email: 'a@test' }, committer: { name: 'a', email: 'a@test' }, authoredAt: 0, committedAt: Number.parseInt(hash.slice(0, 1), 16) });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_name, hash) => hash in graph ? metadata(hash) : null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (_name, hash, limit = 50) => {
    const entries: ArtifactsCommitMetadata[] = [];
    for (let current = graph[hash] ? hash : undefined; current !== undefined && entries.length < limit; current = graph[current]?.[0]) entries.push(metadata(current));
    return entries;
  });
}

/** An installation of the account's GitHub App covers every repository; its tokens read only that one. */
function coveredRepositories() {
  vi.spyOn(GitHubAppDO.prototype, 'coverage').mockReturnValue(91);
  vi.spyOn(GitHubAppDO.prototype, 'coveredName').mockImplementation(async (repository) => repository);
  return vi.spyOn(GitHubAppDO.prototype, 'repositoryToken').mockImplementation(async (repository, access) => ({ token: `ghs_${access}_${repository}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
}

async function account(capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'], kind: 'browser' | 'client' = 'browser') {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const browserKey = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind, label: null, scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: browserKey });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  // A browser's project base-branch, archive and delete calls carry the step-up the web's passkey dialog sends.
  const send = confirmingStepUps({ deviceId: binding.deviceId, key: browserKey }, (request) => SELF.fetch(request));
  const client = createBrowserClient({ contract: gitspaceContract, transport: createRoutedTransport({
    homeUrl: `https://${env.TENANT_ID}.gitspace.sh/rpc`,
    fetch: createSignedRpcFetch({ deviceId: binding.deviceId, userId, signingPrivateKey: browserKey, fetch: async (input: RequestInfo | URL, init?: RequestInit) => send(new Request(input, init)) }),
  }) });
  return { userId, client };
}

type CallResult<T> = { status: 'ok'; value: T } | { status: 'error'; error: unknown };

async function cloudProject(name: string, repositoryUrl: string | null = null, capabilities?: DeviceCapability[]) {
  const artifacts = cloudArtifacts();
  const { userId, client } = await account(capabilities);
  const created = await client.project.create({ name, baseBranch: repositoryUrl ? 'main' : null, repositoryUrl });
  if (created.status === 'error') throw created.error;
  const project = created.value.project;
  artifacts.refs.set(`project-${project.id} refs/heads/main`, commit('1'));
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${project.id}`);
  // Lifecycle calls queue their change; the project's alarm runs it.
  const settle = (operationId: string) => vi.waitFor(async () => {
    await runDurableObjectAlarm(authority);
    const operation = await authority.getOperation(operationId);
    if (operation.state !== 'succeeded' && operation.state !== 'failed') throw new Error(`Operation ${operationId} is ${operation.state}`);
    return operation;
  }, { timeout: 10_000, interval: 20 });
  const run = async (call: Promise<CallResult<{ id: string }>>) => {
    const queued = await call;
    if (queued.status === 'error') throw queued.error;
    return settle(queued.value.id);
  };
  const ready = async <T extends { workspace: { id: string }; operation: { id: string } }>(call: Promise<CallResult<T>>) => {
    const queued = await call;
    if (queued.status === 'error') throw queued.error;
    return { ...queued.value, operation: await settle(queued.value.operation.id) };
  };
  return { userId, client, project, artifacts, authority, index: env.USER_PROJECTS.getByName(userId), settle, run, ready };
}

describe('cloud workspace lifecycle with no machines', () => {
  it('creates a workspace from the project base, opens its cloud runtime, and stacks another on it', async () => {
    const { userId, client, project, artifacts, authority, index, ready } = await cloudProject('Create in cloud');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Cloud feature', branch: 'feature/cloud', phase: 'plan', sourceKind: 'base', sourceRef: '' }));
    const workspaceId = created.workspace.id;
    expect(created).toMatchObject({
      workspace: { projectId: project.id, name: 'Cloud feature', branch: 'feature/cloud', phase: 'plan', closedAt: null },
      operation: { projectId: project.id, workspaceId, kind: 'workspace.create', state: 'succeeded', error: null },
    });
    expect((await authority.listWorkspaces()).find(workspace => workspace.id === workspaceId)).toMatchObject({ lifecycle: 'active', sourceKind: 'base', sourceRef: 'main', sourceCommit: commit('1') });
    const repositories = JSON.stringify([{ repoId: 'origin', path: '.' }]);
    expect(await runInDurableObject(authority, (_instance, state) => state.storage.sql.exec<{ repositories_json: string | null }>('SELECT repositories_json FROM workspaces WHERE workspace_id=?', workspaceId).one().repositories_json)).toBe(repositories);
    expect(await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`), (_instance, state) => JSON.stringify(readWorkspaceMetadata(state.storage)?.repositories))).toBe(repositories);
    // A project of one repository records no list, and its base workspace holds that repository at `.`.
    expect(project.repositories).toEqual([{ id: 'origin', url: null, path: '.', baseBranch: 'main' }]);
    expect(await runInDurableObject(authority, (_instance, state) => [
      state.storage.sql.exec<{ repositories_json: string | null }>('SELECT repositories_json FROM project').one().repositories_json,
      state.storage.sql.exec<{ repositories_json: string | null }>('SELECT repositories_json FROM workspaces WHERE workspace_id=?', project.id).one().repositories_json,
    ])).toEqual([null, null]);
    expect((await authority.listOperations()).find(operation => operation.workspaceId === workspaceId)?.steps.map(step => step.state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(await index.locateWorkspace(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBe(project.id);
    // The person who created it holds its handle (Q-H2), and the log says so.
    expect((await index.workspaceHandle(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders).toEqual([{ principalId: env.ACCOUNT_ID, since: expect.any(String), via: 'created', by: null }]);
    await env.CREDENTIALS.getByName(userId).forwardAudit();
    const handleRows = await env.AUDIT_LOG.getByName(userId).list({ filter: { group: 'handle' }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    expect(handleRows.rows.filter(row => row.workspaceId === workspaceId).map(row => [row.action, row.actor, row.projectId, row.detail])).toEqual([['handle.claim', env.ACCOUNT_ID, project.id, { workspace: 'Cloud feature', via: 'created' }]]);
    expect(artifacts.forks).toContainEqual({ workspaceId, source: `project-${project.id}`, start: commit('1') });
    expect(artifacts.setBranch).toHaveBeenCalledWith(`workspace-${workspaceId}`, 'feature/cloud', commit('1'));
    expect(await client.space.view({ projectId: project.id, workspaceId })).toMatchObject({ status: 'ok', value: { workspaces: [{ id: workspaceId, branch: 'feature/cloud', phase: 'plan' }] } });

    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId });
    expect(await client.runtime.snapshot(identity)).toMatchObject({ status: 'ok', value: { ...identity, documents: { 'gitspace.workspace': { phase: 'plan' } } } });
    expect(await env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`).runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('1'), branch: 'feature/cloud' });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`), async (instance: SpaceAuthorityDO, state) => {
      const reopened = await createAccountWorkspaceRuntime(state, env, identity, async () => {}, noAttach, instance, noHeldSettles);
      expect((await reopened.snapshot()).documents['gitspace.workspace']).toMatchObject({ phase: 'plan' });
      await reopened.wake();
      await reopened.harness.close(BACKGROUND_CONTEXT);
    });

    // A workspace source becomes the stack parent, never a waits-on: the new workspace is no further along than it, and
    // its repository holds the commit the child starts from.
    const ahead = await client.workspace.create({ projectId: project.id, name: 'Too far', branch: 'too-far', phase: 'code', sourceKind: 'workspace', sourceRef: workspaceId });
    expect(ahead).toMatchObject({ status: 'error', error: { data: { message: "Too far can't stack on Cloud feature: Too far is in Work and Cloud feature only in Plan. Move Cloud feature forward first, or move Too far back." } } });
    const stacked = await ready(client.workspace.create({ projectId: project.id, name: 'Stacked', branch: 'stacked', phase: 'plan', sourceKind: 'workspace', sourceRef: 'Cloud feature' }));
    expect(stacked.workspace).toMatchObject({ phase: 'plan', relations: { dependsOn: [], stackedOn: workspaceId } });
    expect(stacked.operation.state).toBe('succeeded');
    expect(artifacts.forks).toContainEqual({ workspaceId: stacked.workspace.id, source: `workspace-${workspaceId}`, start: commit('1') });
    expect(artifacts.setBranch).toHaveBeenCalledWith(`workspace-${stacked.workspace.id}`, 'stacked', commit('1'));
    expect((await authority.listWorkspaces()).filter(workspace => workspace.kind === 'worktree').map(workspace => workspace.name).sort()).toEqual(['Cloud feature', 'Stacked']);
  });

  it('notices each runtime publication once and reads only the events after the cursor', async () => {
    const { userId, client, project, ready } = await cloudProject('Runtime notices');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Noticed', branch: 'noticed', phase: 'plan', sourceKind: 'base', sourceRef: '' }));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: created.workspace.id });
    const first = await client.runtime.watch({ ...identity, after: null });
    if (first.status === 'error') throw first.error;
    expect(first.value).toMatchObject([{ type: 'snapshot', snapshot: identity }]);
    const [initial] = first.value;
    if (initial?.type !== 'snapshot') throw new Error('Expected a snapshot');
    const cursor = initial.snapshot.cursor;
    expect(await client.runtime.watch({ ...identity, after: cursor })).toEqual({ status: 'ok', value: [] });

    const notices = vi.spyOn(UserProjectIndexDO.prototype, 'liveNotices');
    await env.SPACE_AUTHORITY.getByName(`${userId}:${identity.workspaceId}`).runtimeDraft({ ...identity, text: 'noticed draft', expectedRevision: 0 }, { deviceId: 'browser' });
    const noticed = await vi.waitFor(() => {
      const runtime = notices.mock.calls.flatMap(([batch]) => batch.filter(notice => notice.resource === 'runtime'));
      expect(runtime.length).toBeGreaterThan(0);
      return runtime;
    });
    expect(noticed[0]).toEqual({ project: project.id, workspace: identity.workspaceId, resource: 'runtime', version: expect.any(Number) });
    const read = await client.runtime.watch({ ...identity, after: cursor });
    if (read.status === 'error') throw read.error;
    const published = read.value.map(event => event.type === 'delta' ? event.cursor : -1);
    expect(published.every(version => version > cursor)).toBe(true);
    expect(JSON.stringify(read.value)).toContain('noticed draft');
    // A reader applying each delta to its snapshot reaches that delta's cursor, as the web's replica requires.
    let replica: RuntimeSnapshot = initial.snapshot;
    for (const event of read.value) {
      if (event.type !== 'delta') continue;
      replica = RuntimeSnapshotSchema.parse(applyImmutable(replica, event.ops));
      expect(replica.cursor).toBe(event.cursor);
    }
    // Every publication noticed so far is noticed once, naming the cursor it published.
    const versions = noticed.map(notice => notice.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect(published).toEqual(expect.arrayContaining(versions));
  });

  it('indexes an existing snapshot for code_search from the runtime alarm, with no request searching first', async () => {
    const { userId, client, project, ready } = await cloudProject('Indexed in cloud');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Indexed', branch: 'indexed', phase: 'plan', sourceKind: 'base', sourceRef: '' }));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: created.workspace.id });
    const trees = new Map<string, ArtifactsTreeEntry[]>([
      [commit('9'), [{ name: 'README.md', type: 'blob', mode: '100644', hash: commit('a') }, { name: 'src', type: 'tree', mode: '40000', hash: commit('b') }]],
      [commit('b'), [{ name: 'main.ts', type: 'blob', mode: '100644', hash: commit('c') }]],
    ]);
    const blobs = new Map([[commit('a'), 'GitSpace readme\n'], [commit('c'), 'export const needle = 1;\n']]);
    vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(() => ({ readTree: async oid => trees.get(oid) ?? null, readBlob: async oid => { const text = blobs.get(oid); return text === undefined ? null : new Blob([text]); }, readCommit: async () => null, log: async () => [], close: async () => {} }));
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${identity.workspaceId}`);
    // Runtime alarms run until the index serves `tree`; nothing searches meanwhile.
    const indexed = async (tree: string) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        await runDurableObjectAlarm(space);
        if (await runInDurableObject(space, (_instance, state) => state.storage.sql.exec<{ served_tree: string | null }>('SELECT served_tree FROM code_search_state').one().served_tree) === tree) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(`The index never served ${tree}`);
    };
    // Opening the runtime and initializing its source snapshot is all a workspace does before an agent searches.
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ worktreeTree: commit('9') });
    await indexed(commit('9'));
    // A cloud write publishes a snapshot; the next alarm indexes only what changed.
    trees.set(commit('8'), [...trees.get(commit('9')) ?? [], { name: 'NEW.md', type: 'blob', mode: '100644', hash: commit('d') }]);
    blobs.set(commit('d'), 'new file\n');
    vi.spyOn(ArtifactsCodeStore.prototype, 'readFile').mockResolvedValue(null);
    vi.spyOn(ArtifactsCodeStore.prototype, 'listSnapshotPaths').mockResolvedValue(['README.md', 'src/main.ts']);
    vi.spyOn(ArtifactsCodeStore.prototype, 'writeSnapshot').mockImplementation(async input => Result.ok({ ...input.previous, worktreeCommit: commit('7'), trackedWorktreeCommit: commit('7'), worktreeTree: commit('8') }));
    await space.runtimeWriteEnvironmentBundle(identity, JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }));
    await indexed(commit('8'));
    await runInDurableObject(space, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT path FROM code_search_file WHERE until IS NULL ORDER BY path').toArray()).toEqual([{ path: 'NEW.md' }, { path: 'README.md' }, { path: 'src/main.ts' }]);
    });
  });

  it('refuses malformed branches and sources before anything enters the catalog, and fails the creation of a source that does not resolve', async () => {
    const { client, project, authority, ready } = await cloudProject('Refusals');
    const create = (change: Partial<Parameters<typeof client.workspace.create>[0]>) => client.workspace.create({ projectId: project.id, name: 'Refused', branch: 'refused', sourceKind: 'base', sourceRef: '', ...change });
    for (const branch of ['bad..name', '-flag', 'with space', 'trailing/', 'part.lock', 'HEAD', '.hidden']) {
      expect(await create({ branch })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('is not a valid branch name') } } });
    }
    expect(await create({ sourceKind: 'commit', sourceRef: 'abc123' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('40-character') } } });
    expect(await create({ sourceKind: 'workspace', sourceRef: 'nobody' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Source workspace nobody does not exist') } } });
    expect(await create({ dependsOn: ['nobody'] })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Dependency workspace nobody does not exist') } } });
    expect(await create({ projectId: 'missing-project' })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/project-not-found' } });
    // A ref with the base source names another source; it is refused rather than silently started from the base.
    expect(await create({ sourceKind: 'base', sourceRef: 'staging' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('use sourceKind branch with sourceRef staging') } } });
    expect((await authority.listWorkspaces()).filter(workspace => workspace.kind === 'worktree')).toEqual([]);
    // A well-formed source is read in the background: one that does not resolve fails its creation on the source step,
    // and the workspace stays for Retry or Delete.
    const missingBranch = await ready(create({ name: 'Missing branch', branch: 'missing-branch', sourceKind: 'branch', sourceRef: 'origin/missing' }));
    expect(missingBranch.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('Branch missing does not exist'), steps: [{ id: 'source', state: 'failed' }, { state: 'queued' }, { state: 'queued' }, { state: 'queued' }] });
    expect(await authority.getWorkspace(missingBranch.workspace.id)).toMatchObject({ lifecycle: 'failed', sourceCommit: null });
    const missingCommit = await ready(create({ name: 'Missing commit', branch: 'missing-commit', sourceKind: 'commit', sourceRef: commit('7') }));
    expect(missingCommit.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('does not exist') });
    expect(await ready(create({ sourceKind: 'branch', sourceRef: 'refs/remotes/origin/main' }))).toMatchObject({ workspace: { branch: 'refused' }, operation: { state: 'succeeded' } });
    expect(await ready(create({ name: 'From commit', branch: 'from-commit', sourceKind: 'commit', sourceRef: commit('1') }))).toMatchObject({ operation: { state: 'succeeded' } });
    expect(await ready(create({ name: 'Base by name', branch: 'base-by-name', sourceKind: 'base', sourceRef: 'origin/main' }))).toMatchObject({ operation: { state: 'succeeded' } });
  });

  it('creates a workspace of any subset of a project of three, and refuses an empty or unknown selection before anything enters the catalog', async () => {
    const { userId, client, project, authority, ready } = await cloudProject('Repository selection');
    const getProject = ProjectAuthorityDO.prototype.getProject;
    vi.spyOn(ProjectAuthorityDO.prototype, 'getProject').mockImplementation(function (this: ProjectAuthorityDO) {
      const stored = getProject.call(this);
      return stored && { ...stored, repositories: [
        { id: 'origin', url: stored.repositoryReference, path: '.', baseBranch: stored.baseBranch },
        { id: 'web', url: 'https://github.com/acme/web.git', path: 'web', baseBranch: 'main' },
        { id: 'docs', url: 'https://github.com/acme/docs.git', path: 'docs', baseBranch: 'main' },
      ] };
    });
    const create = (name: string, change: Partial<Parameters<typeof client.workspace.create>[0]>) => client.workspace.create({ projectId: project.id, name, branch: 'chosen', sourceKind: 'base', sourceRef: '', ...change });
    expect(await create('Nothing', { repositories: [] })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('at least one repository') } } });
    expect(await create('Nobody', { repositories: ['origin', 'nobody'] })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('nobody is not a repository of the project') } } });
    expect((await authority.listWorkspaces()).filter(workspace => workspace.kind === 'worktree')).toEqual([]);
    const listOf = async (name: string, change: Partial<Parameters<typeof client.workspace.create>[0]>) => {
      const queued = await create(name, change);
      if (queued.status === 'error') throw queued.error;
      return (await authority.getWorkspace(queued.value.workspace.id))?.repositories;
    };
    expect(await listOf('Two of three', { repositories: ['web', 'origin'] })).toEqual([{ repoId: 'origin', path: 'origin' }, { repoId: 'web', path: 'web' }]);
    expect(await listOf('Docs only', { repositories: ['docs'] })).toEqual([{ repoId: 'docs', path: '.' }]);
    // Omitted: every project repository.
    expect(await listOf('Every one', {})).toEqual([{ repoId: 'origin', path: 'origin' }, { repoId: 'web', path: 'web' }, { repoId: 'docs', path: 'docs' }]);

    const created = await ready(create('Chosen', { repositories: ['origin'] }));
    expect(created.operation).toMatchObject({ state: 'succeeded' });
    const repositories = JSON.stringify([{ repoId: 'origin', path: '.' }]);
    expect(await runInDurableObject(authority, (_instance, state) => state.storage.sql.exec<{ repositories_json: string | null }>('SELECT repositories_json FROM workspaces WHERE workspace_id=?', created.workspace.id).one().repositories_json)).toBe(repositories);
    expect(await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${created.workspace.id}`), (_instance, state) => JSON.stringify(readWorkspaceMetadata(state.storage)?.repositories))).toBe(repositories);
  });

  it('creates every repository of a two-repository workspace, each with its own state entry, a retry duplicating none, and a workspace source copies each checkpoint', async () => {
    const { userId, client, project, artifacts, authority, index, ready } = await cloudProject('Two repositories');
    const getProject = ProjectAuthorityDO.prototype.getProject;
    vi.spyOn(ProjectAuthorityDO.prototype, 'getProject').mockImplementation(function (this: ProjectAuthorityDO) {
      const stored = getProject.call(this);
      return stored && { ...stored, repositories: [
        { id: 'origin', url: stored.repositoryReference, path: '.', baseBranch: stored.baseBranch },
        { id: 'web', url: null, path: 'web', baseBranch: 'trunk' },
      ] };
    });
    // The extra's project-level repository is the base workspace's copy of it.
    const projectWeb = artifactsRepositoryOf(workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'origin' }, { repoId: 'web', path: 'web' }] }), project.id, 'web');
    artifacts.refs.set(`${projectWeb} refs/heads/trunk`, commit('5'));
    const list = [{ repoId: 'origin', path: 'app' }, { repoId: 'web', path: 'web' }];
    // Each definition is recorded as a failed creation with its own layout (the first repository at `app`), and Retry
    // runs the creation path.
    const define = async (id: string, change: { sourceKind: 'base' | 'workspace'; sourceRef: string }) => {
      await authority.putWorkspace({ id, projectId: project.id, kind: 'worktree', name: id, branch: id, phase: 'plan', ...change, sourceCommit: null, lifecycle: 'failed', goalId: null, repositories: list, expectedRevision: 0 });
      await index.putWorkspaceLocation(id, project.id);
    };
    const workspaceId = 'two';
    const web = artifactsRepositoryOf(list, workspaceId, 'web');
    await define(workspaceId, { sourceKind: 'base', sourceRef: 'main' });
    const setBranch = artifacts.setBranch.getMockImplementation();
    if (!setBranch) throw new Error('Missing branch fixture');
    artifacts.setBranch.mockImplementationOnce(setBranch).mockImplementationOnce(async () => { throw new Error('Artifacts push unavailable'); });
    const failed = await ready(client.workspace.retryCreate({ workspaceId }));
    expect(failed.operation).toMatchObject({ state: 'failed', error: 'Artifacts push unavailable', steps: [
      { id: 'source', state: 'succeeded' },
      { id: 'repository:origin', label: 'Create workspace repository app', state: 'succeeded' },
      { id: 'branch:origin', label: 'Create workspace branch in app', state: 'succeeded' },
      { id: 'repository:web', label: 'Create workspace repository web', state: 'succeeded' },
      { id: 'branch:web', label: 'Create workspace branch in web', state: 'failed' },
      { id: 'activate', state: 'queued' },
    ] });
    expect((await ready(client.workspace.retryCreate({ workspaceId }))).operation.state).toBe('succeeded');
    expect(await authority.getWorkspace(workspaceId)).toMatchObject({ lifecycle: 'active', sourceRef: 'main', sourceCommit: commit('1') });
    // Each repository is forked once, from the base workspace's copy of it when that exists, else its project-level source.
    expect(artifacts.named.filter(name => name === `workspace-${workspaceId}` || name === web)).toEqual([`workspace-${workspaceId}`, web]);
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId, name: `workspace-${workspaceId}`, donor: `workspace-${project.id}`, source: `project-${project.id}`, start: commit('1') });
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId, name: web, donor: projectWeb, source: projectWeb, start: commit('5') });
    expect(artifacts.setBranch).toHaveBeenCalledWith(`workspace-${workspaceId}`, workspaceId, commit('1'));
    expect(artifacts.setBranch).toHaveBeenCalledWith(web, workspaceId, commit('5'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId });
    const state = await env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`).runtimeRepositoryState(identity, list[0]!);
    expect(state).toMatchObject({ version: 2, repositories: {
      origin: { path: 'app', branch: workspaceId, head: commit('1') },
      web: { path: 'web', branch: workspaceId, head: commit('5') },
    } });

    // A workspace source: each repository starts from the source workspace's own copy and checkpoint of it.
    const stackedId = 'stacked-two';
    await define(stackedId, { sourceKind: 'workspace', sourceRef: workspaceId });
    expect((await ready(client.workspace.retryCreate({ workspaceId: stackedId }))).operation.state).toBe('succeeded');
    const stackedWeb = artifactsRepositoryOf(list, stackedId, 'web');
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId: stackedId, name: `workspace-${stackedId}`, donor: `workspace-${project.id}`, source: `workspace-${workspaceId}`, start: commit('1') });
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId: stackedId, name: stackedWeb, donor: projectWeb, source: web, start: commit('5') });
    expect(await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${stackedId}`), (_instance, stored) => [readSourceCheckpoint(stored.storage, ''), readSourceCheckpoint(stored.storage, 'web')]))
      .toEqual([state.repositories.origin?.checkpoint, state.repositories.web?.checkpoint]);
  });

  it('creates a project of two repositories whose base workspace holds both in subfolders, its workspaces taking both or a subset, and refuses an extra the cloud cannot read', async () => {
    const artifacts = cloudArtifacts();
    const { userId, client } = await account();
    // Public repositories advertise their default branch; a private one GitSpace's App does not cover refuses.
    const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    const defaults: Record<string, string> = { 'api.git': 'main', 'web.git': 'trunk' };
    network.use(http.get('https://github.com/meadowlark/:name/info/refs', ({ params }) => {
      const branch = defaults[String(params.name)];
      return branch
        ? new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet(`${commit('1')} HEAD\0symref=HEAD:refs/heads/${branch}\n`) + '0000')
        : new HttpResponse(null, { status: 404 });
    }));
    const importProject = vi.mocked(ArtifactsCodeStore.prototype.importProject);

    expect(await client.project.create({ name: 'Refused', baseBranch: null, repositoryUrl: 'meadowlark/api', extraRepositoryUrls: ['meadowlark/ledger'] }))
      .toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining("GitSpace Cloud can't read https://github.com/meadowlark/ledger.git") } } });
    expect((await env.USER_PROJECTS.getByName(userId).list()).map(project => project.name)).not.toContain('Refused');

    const created = await client.project.create({ name: 'Two repositories', baseBranch: null, repositoryUrl: 'meadowlark/api', extraRepositoryUrls: ['https://github.com/meadowlark/web'] });
    if (created.status === 'error') throw created.error;
    const project = created.value.project;
    expect(project.repositories).toEqual([
      { id: 'origin', url: 'https://github.com/meadowlark/api.git', path: 'api', baseBranch: 'main' },
      { id: 'web', url: 'https://github.com/meadowlark/web.git', path: 'web', baseBranch: 'trunk' },
    ]);
    const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${project.id}`);
    const baseList = [{ repoId: 'origin', path: 'api' }, { repoId: 'web', path: 'web' }];
    expect((await authority.getWorkspace(project.id))?.repositories).toEqual(baseList);

    // The base workspace's copy of the extra is its project-level copy, imported from its origin at its own base branch.
    const projectWeb = artifactsRepositoryOf(baseList, project.id, 'web');
    artifacts.refs.set(`project-${project.id} refs/heads/main`, commit('1'));
    artifacts.refs.set(`${projectWeb} refs/heads/trunk`, commit('5'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    expect(await env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`).runtimeRepositoryState(identity, baseList[0]!)).toMatchObject({ repositories: {
      origin: { path: 'api', branch: 'main', head: commit('1') },
      web: { path: 'web', branch: 'trunk', head: commit('5') },
    } });
    expect(importProject).toHaveBeenCalledWith({ projectId: project.id, repository: projectWeb }, { url: 'https://github.com/meadowlark/web.git', branch: 'trunk' }, null);

    const settle = (operationId: string) => vi.waitFor(async () => {
      await runDurableObjectAlarm(authority);
      const operation = await authority.getOperation(operationId);
      if (operation.state !== 'succeeded' && operation.state !== 'failed') throw new Error(`Operation ${operationId} is ${operation.state}`);
      return operation;
    }, { timeout: 10_000, interval: 20 });
    const create = async (name: string, repositories?: string[]) => {
      const queued = await client.workspace.create({ projectId: project.id, name, branch: name.toLowerCase().replaceAll(' ', '-'), sourceKind: 'base', sourceRef: '', ...repositories ? { repositories } : {} });
      if (queued.status === 'error') throw queued.error;
      expect((await settle(queued.value.operation.id)).state).toBe('succeeded');
      return queued.value.workspace.id;
    };
    const both = await create('Both');
    expect((await authority.getWorkspace(both))?.repositories).toEqual(baseList);
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId: both, name: `workspace-${both}`, donor: `workspace-${project.id}`, source: `project-${project.id}`, start: commit('1') });
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId: both, name: artifactsRepositoryOf(baseList, both, 'web'), donor: projectWeb, source: projectWeb, start: commit('5') });
    expect(await env.SPACE_AUTHORITY.getByName(`${userId}:${both}`).runtimeRepositoryState({ projectId: project.id, workspaceId: both }, baseList[0]!)).toMatchObject({ repositories: {
      origin: { path: 'api', branch: 'both', head: commit('1') },
      web: { path: 'web', branch: 'both', head: commit('5') },
    } });

    const webOnly = await create('Web only', ['web']);
    expect((await authority.getWorkspace(webOnly))?.repositories).toEqual([{ repoId: 'web', path: '.' }]);
    expect(artifacts.createRepository).toHaveBeenCalledWith({ workspaceId: webOnly, name: `workspace-${webOnly}`, donor: projectWeb, source: projectWeb, start: commit('5') });
  });

  it('imports a branch a private origin refuses through a machine holding the base checkout, and says so when none is ready', async () => {
    const { client, project, authority, ready } = await cloudProject('Private branches', 'https://github.com/Northwind/Private.git');
    const importRef = vi.spyOn(ArtifactsCodeStore.prototype, 'importSourceRef').mockRejectedValue(new GitDiscoveryError(401));
    try {
      const created = await ready(client.workspace.create({ projectId: project.id, name: 'Staging work', branch: 'work', sourceKind: 'branch', sourceRef: 'staging' }));
      expect(created.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('The project repository is private') });
      expect(importRef).toHaveBeenCalledWith({ projectId: project.id, repository: `project-${project.id}` }, 'https://github.com/Northwind/Private.git', 'refs/heads/staging', null);
      expect(await authority.getWorkspace(created.workspace.id)).toMatchObject({ lifecycle: 'failed', sourceCommit: null });
      // Any other refusal is the origin's answer, not a reason to involve a machine.
      importRef.mockRejectedValue(new GitDiscoveryError(500));
      const retried = await ready(client.workspace.retryCreate({ workspaceId: created.workspace.id }));
      expect(retried.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('Git discovery failed (500)') });
    } finally { importRef.mockRestore(); }
  });

  it('imports a branch of an SSH origin off GitHub through that machine at once, never asking the origin itself', async () => {
    const { client, project, ready } = await cloudProject('SSH branches', 'git@gitlab.example:crumb/menu.git');
    const importRef = vi.spyOn(ArtifactsCodeStore.prototype, 'importSourceRef');
    const machine = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeImportRef').mockRejectedValue(new Error('No machine is attached'));
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Staging work', branch: 'work', sourceKind: 'branch', sourceRef: 'staging' }));
    expect(created.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('No machine is attached') });
    expect(machine).toHaveBeenCalledWith({ projectId: project.id, workspaceId: project.id }, 'refs/heads/staging');
    expect(importRef).not.toHaveBeenCalled();
  });

  it('reads a covered origin only with an installation token and never asks a machine when it refuses', async () => {
    const { client, project, authority, ready } = await cloudProject('Covered branches', 'git@github.com:acme/private.git');
    const tokens = coveredRepositories();
    const credentials: Array<unknown> = [];
    const importRef = vi.spyOn(ArtifactsCodeStore.prototype, 'importSourceRef').mockImplementation(async (_projectId, _url, _ref, read) => {
      credentials.push(await read?.());
      throw new GitDiscoveryError(404);
    });
    const machine = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeImportRef');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Staging work', branch: 'work', sourceKind: 'branch', sourceRef: 'staging' }));
    expect(created.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('Git discovery failed (404)') });
    expect(importRef).toHaveBeenCalledWith({ projectId: project.id, repository: `project-${project.id}` }, 'https://github.com/acme/private.git', 'refs/heads/staging', expect.any(Function));
    expect(credentials).toEqual([{ kind: 'basic', username: 'x-access-token', password: 'ghs_read_acme/private' }]);
    expect(tokens).toHaveBeenCalledWith('acme/private', 'read', project.id);
    expect(machine).not.toHaveBeenCalled();
    expect(await authority.getWorkspace(created.workspace.id)).toMatchObject({ lifecycle: 'failed' });
  });

  it('imports missing public branches for workspace sources and base switches without refreshing cached refs', async () => {
    const { userId, client, project, artifacts, authority, run, ready } = await cloudProject('Public branches', 'https://github.com/octocat/Hello-World.git');
    // The project's alarm checks the origin after the operations it runs; it is answered here, never by the network.
    const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    network.use(
      http.get('https://github.com/octocat/Hello-World.git/info/refs', () => new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet('version 2\n') + packet('ls-refs\n') + packet('fetch=shallow\n') + '0000')),
      http.post('https://github.com/octocat/Hello-World.git/git-upload-pack', () => new HttpResponse(packet(`${commit('1')} refs/heads/main\n`) + '0000')),
    );
    // The base workspace without `remote`, which that origin check records on its own schedule.
    const baseWorkspace = async () => {
      const base = (await authority.listWorkspaces()).find(workspace => workspace.kind === 'base');
      if (!base) throw new Error('Missing base workspace');
      const { remote: _remote, ...rest } = base;
      return rest;
    };
    const importRef = vi.spyOn(ArtifactsCodeStore.prototype, 'importSourceRef').mockImplementation(async ({ repository }, _url, ref) => {
      const hash = ref === 'refs/heads/feature/public' ? commit('2') : ref === 'refs/heads/release/public' ? commit('3') : null;
      if (!hash) throw new Error(`Source ref ${ref} is not advertised by the public origin`);
      artifacts.refs.set(`${repository} ${ref}`, hash);
      return hash;
    });
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Public feature', branch: 'work', sourceKind: 'branch', sourceRef: 'origin/feature/public' }));
    expect(await authority.getWorkspace(created.workspace.id)).toMatchObject({ sourceRef: 'feature/public', sourceCommit: commit('2'), lifecycle: 'active' });
    expect(await env.SPACE_AUTHORITY.getByName(`${userId}:${created.workspace.id}`).runtimeRepositoryCheckpoint({ projectId: project.id, workspaceId: created.workspace.id })).toMatchObject({ branch: 'work', headCommit: commit('2') });

    const identity = { projectId: project.id, workspaceId: project.id };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('1') });
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const baseBefore = await baseWorkspace();
    const missing = await ready(client.workspace.create({ projectId: project.id, name: 'Missing public branch', branch: 'missing', sourceKind: 'branch', sourceRef: 'missing' }));
    expect(missing.operation).toMatchObject({ state: 'failed', error: expect.stringContaining('not advertised by the public origin') });
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'missing' }))).toMatchObject({ state: 'failed', error: expect.stringContaining('not advertised by the public origin') });
    expect(await authority.getProject()).toMatchObject({ baseBranch: 'main', revision: current.revision });
    expect(await baseWorkspace()).toEqual(baseBefore);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('1') });
    expect(await client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision - 1, baseBranch: 'release/public' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('revision conflict') } } });
    expect(artifacts.refs.has(`project-${project.id} refs/heads/release/public`)).toBe(false);
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'release/public' }))).toMatchObject({ state: 'succeeded', summary: 'main → release/public' });
    expect(await authority.getProject()).toMatchObject({ baseBranch: 'release/public' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'release/public', headCommit: commit('3'), indexCommit: commit('3'), worktreeCommit: commit('3') });
    expect((await authority.listWorkspaces()).find(workspace => workspace.kind === 'base')).toMatchObject({ branch: 'release/public', sourceCommit: commit('3') });
    expect((await authority.getWorkspace(created.workspace.id))?.branch).toBe('work');

    importRef.mockRejectedValue(new Error('Origin unavailable'));
    const cached = await ready(client.workspace.create({ projectId: project.id, name: 'Cached public feature', branch: 'cached', sourceKind: 'branch', sourceRef: 'refs/heads/feature/public' }));
    expect((await authority.getWorkspace(cached.workspace.id))?.sourceCommit).toBe(commit('2'));
    const latest = await authority.getProject();
    if (!latest) throw new Error('Missing project');
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: latest.revision, baseBranch: 'feature/public' }))).toMatchObject({ state: 'succeeded' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'feature/public', headCommit: commit('2') });
  });

  it('fails a creation whose source import is refused, keeping the workspace, and Retry finishes it', async () => {
    const { client, project, artifacts, authority, ready } = await cloudProject('Refused import', 'https://github.com/example/source.git');
    const imports = vi.spyOn(ArtifactsCodeStore.prototype, 'importProject');
    const importProject = imports.getMockImplementation();
    imports.mockRejectedValue(new Error('Artifacts refused repository history'));
    const input = { projectId: project.id, name: 'Not yet admitted', branch: 'review', sourceKind: 'base' as const, sourceRef: '' };
    const refused = await ready(client.workspace.create(input));
    expect(refused.operation).toMatchObject({ state: 'failed', error: 'Artifacts refused repository history' });
    expect(await authority.getWorkspace(refused.workspace.id)).toMatchObject({ lifecycle: 'failed' });
    expect(artifacts.forks).toEqual([]);
    expect(artifacts.setBranch).not.toHaveBeenCalled();
    if (!importProject) throw new Error('Missing import fixture');
    imports.mockImplementation(importProject);
    expect(await ready(client.workspace.retryCreate({ workspaceId: refused.workspace.id }))).toMatchObject({ operation: { state: 'succeeded' } });
    expect(await authority.getWorkspace(refused.workspace.id)).toMatchObject({ name: input.name, branch: input.branch, lifecycle: 'active', sourceCommit: commit('1') });
  });

  it('discards a project repository the old origin never reached when the origin moves, and imports the new origin at the base branch asked for', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Moved origin', 'https://github.com/example/too-large.git');
    const identity = { projectId: project.id, workspaceId: project.id };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('1') });
    // The old origin's import never landed: the project repository holds nothing.
    artifacts.refs.delete(`project-${project.id} refs/heads/main`);
    const discard = vi.spyOn(ArtifactsCodeStore.prototype, 'discardEmptyProject').mockResolvedValue(true);
    const imports = vi.spyOn(ArtifactsCodeStore.prototype, 'importProject');
    const importProject = imports.getMockImplementation();
    if (!importProject) throw new Error('Missing import fixture');
    // The new origin has only trunk; once imported, the repository's default branch completes any later import.
    imports.mockImplementation(async (target, source, credentials) => {
      const imported = [...artifacts.refs.keys()].some(key => key.startsWith(`${target.repository} `));
      if (!imported && source.branch !== 'trunk') throw new Error(`The origin has no branch ${source.branch}`);
      if (!imported) artifacts.refs.set(`${target.repository} refs/heads/trunk`, commit('2'));
      return importProject(target, source, credentials);
    });
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const moved = await client.project.setRepository({ projectId: project.id, expectedRevision: current.revision, repositoryUrl: 'https://github.com/example/moved.git' });
    if (moved.status === 'error') throw moved.error;
    expect(discard.mock.calls).toEqual([[{ projectId: project.id, repository: `project-${project.id}` }]]);
    // Setting the same origin again leaves the repository alone.
    const again = await client.project.setRepository({ projectId: project.id, expectedRevision: moved.value.revision, repositoryUrl: 'https://github.com/example/moved.git' });
    if (again.status === 'error') throw again.error;
    expect(discard).toHaveBeenCalledTimes(1);
    await runInDurableObject(space, (_instance, state) => state.storage.put('assignment.source', { repository: `workspace-${project.id}`, remote: 'https://artifacts.example.com/before.git' }));
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: again.value.revision, baseBranch: 'trunk' }))).toMatchObject({ state: 'succeeded' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'trunk', headCommit: commit('2') });
    // The base checkout shares no history with the new origin, so its repository is forked again rather than pushed to.
    expect(artifacts.refork).toHaveBeenCalledWith({ workspaceId: project.id, source: `project-${project.id}`, destination: `workspace-${project.id}`, branch: 'trunk', checkpointRef: `refs/gitspace/spaces/${project.id}/checkpoints`, commit: commit('2') });
    // Where its checkouts come from is no longer taken from the repository it was before.
    expect(await runInDurableObject(space, (_instance, state) => state.storage.get('assignment.source'))).toBeNull();
    expect(imports.mock.calls.map(([, source]) => source)).toContainEqual({ url: 'https://github.com/example/moved.git', branch: 'trunk' });
    expect(await authority.getProject()).toMatchObject({ repositoryReference: 'https://github.com/example/moved.git', baseBranch: 'trunk' });
  });

  it('resumes a failed creation from the cloud and refuses to retry a finished one', async () => {
    const { client, project, artifacts, authority, ready } = await cloudProject('Retry');
    artifacts.setBranch.mockRejectedValueOnce(new Error('Artifacts push unavailable'));
    const failed = await ready(client.workspace.create({ projectId: project.id, name: 'Retried', branch: 'retried', sourceKind: 'base', sourceRef: '' }));
    expect(failed.operation).toMatchObject({
      kind: 'workspace.create', state: 'failed', error: 'Artifacts push unavailable',
      steps: [{ id: 'source', state: 'succeeded' }, { id: 'repository', state: 'succeeded' }, { id: 'branch', state: 'failed', message: 'Artifacts push unavailable' }, { id: 'activate', state: 'queued' }],
    });
    expect(await authority.getWorkspace(failed.workspace.id)).toMatchObject({ lifecycle: 'failed', sourceCommit: commit('1') });
    const retried = await ready(client.workspace.retryCreate({ workspaceId: failed.workspace.id }));
    expect(retried).toMatchObject({ workspace: { id: failed.workspace.id, branch: 'retried' }, operation: { kind: 'workspace.create', state: 'succeeded' } });
    expect(await authority.getWorkspace(failed.workspace.id)).toMatchObject({ lifecycle: 'active', sourceCommit: commit('1') });
    expect(await client.workspace.retryCreate({ workspaceId: failed.workspace.id })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('only a failed or unfinished creation can be retried') } } });
    expect(await client.workspace.retryCreate({ workspaceId: 'missing' })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/workspace-not-found' } });
  });

  it('archives, restores and deletes a workspace, stopping its runtime and detaching its caches in the cloud', async () => {
    const { userId, client, project, artifacts, authority, index, run, ready } = await cloudProject('Archive');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Archived', branch: 'archived', sourceKind: 'base', sourceRef: '' }));
    const workspaceId = created.workspace.id;
    const identity = { projectId: project.id, workspaceId };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
    await space.runtimeSnapshot(identity);
    const cache = RuntimeAttachmentSchema.parse({ ...identity, attachmentId: 'cache-a', machineId: 'gone-machine', generation: 1, role: 'cache', state: 'ready',
      checkout: { kind: 'shared', branch: 'archived' }, capabilities: [], updatedAt: new Date().toISOString(), online: true });
    await runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', cache.attachmentId, JSON.stringify(cache), 'fixture');
    });
    const current = async () => {
      const definition = (await authority.listWorkspaces()).find(workspace => workspace.id === workspaceId);
      if (!definition) throw new Error('Workspace definition is missing');
      return definition;
    };
    // A workspace with no placement is at generation 0, as its Inspector reads count it; a stale generation is refused.
    expect(await client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 1 })).toMatchObject({ status: 'error', error: { data: { message: 'Workspace generation conflict: expected 1, actual 0' } } });
    const archive = () => run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    expect(await archive()).toMatchObject({ kind: 'workspace.archive', workspaceId, state: 'succeeded' });
    expect(await current()).toMatchObject({ lifecycle: 'archived' });
    // A machine's released checkout of it is no longer needed; a workspace the project never held is not answered for.
    expect(await authority.retiredWorkspaces([workspaceId, 'never-held'])).toEqual([workspaceId]);
    expect(await space.runtimeAttachmentRecords(identity)).toMatchObject([{ attachmentId: 'cache-a', state: 'detached' }]);
    expect(await client.space.view({ projectId: project.id, workspaceId })).toMatchObject({ status: 'ok', value: { workspaces: [{ id: workspaceId, closedAt: expect.any(Date) }] } });
    expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { workspaces: [] } });

    expect(await client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 3 })).toMatchObject({ status: 'error' });
    expect(await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0 }))).toMatchObject({ kind: 'workspace.restore', state: 'succeeded' });
    expect(await current()).toMatchObject({ lifecycle: 'active', archivedAt: null });
    expect(await authority.retiredWorkspaces([workspaceId])).toEqual([]);
    expect(await client.workspace.delete({ workspaceId: project.id })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('base workspace') } } });

    expect(await archive()).toMatchObject({ state: 'succeeded' });
    const machinesTold = vi.spyOn(UserRelayDO.prototype, 'notifyMachines'), recorded = vi.spyOn(ProjectAuthorityDO.prototype, 'commitWorkspaceLifecycle');
    expect(await run(client.workspace.delete({ workspaceId }))).toMatchObject({ kind: 'workspace.delete', state: 'succeeded' });
    // Every machine reads its assignments once the project counts the workspace deleted, and then asks about checkouts.
    expect(machinesTold).toHaveBeenLastCalledWith('all', { topics: ['assignments'] });
    expect(machinesTold.mock.invocationCallOrder.at(-1)).toBeGreaterThan(recorded.mock.invocationCallOrder.at(-1) ?? Infinity);
    expect((await authority.listWorkspaces()).some(workspace => workspace.id === workspaceId)).toBe(false);
    expect(await authority.retiredWorkspaces([workspaceId])).toEqual([workspaceId]);
    // A project this account no longer has retires every checkout of it.
    expect(await env.PROJECT_AUTHORITY.getByName(`${userId}:gone-project`).retiredWorkspaces([workspaceId])).toEqual([workspaceId]);
    expect(await index.locateWorkspace(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBeNull();
    expect(artifacts.deleted).toEqual([`workspace-${workspaceId}`]);
    expect(await space.hasCloudRuntime()).toBe(false);
    expect(await client.workspace.delete({ workspaceId })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/workspace-not-found' } });
  });

  /** A project's workspaces created in their phases, each stacked on the one named (by name), and what reads their
   * stack parents back by name. */
  async function stacks(name: string, workspaces: ReadonlyArray<{ name: string; phase: 'plan' | 'code' | 'review' | 'ship'; on?: string }>) {
    const setup = await cloudProject(name);
    const ids = new Map<string, string>();
    for (const workspace of workspaces) {
      const created = await setup.ready(setup.client.workspace.create({ projectId: setup.project.id, name: workspace.name, branch: workspace.name.toLowerCase().replaceAll(' ', '-'), phase: workspace.phase, sourceKind: 'base', sourceRef: '' }));
      ids.set(workspace.name, created.workspace.id);
    }
    const id = (named: string) => ids.get(named) ?? named;
    for (const workspace of workspaces) {
      if (workspace.on) expect(await setup.client.workspace.setRelations({ workspaceId: id(workspace.name), dependsOn: [], relatedTo: [], stackedOn: id(workspace.on) })).toMatchObject({ status: 'ok' });
    }
    const names = new Map([...ids].map(([named, workspaceId]) => [workspaceId, named]));
    const parents = async () => Object.fromEntries(Object.entries(await setup.authority.listWorkspaceRelations()).map(([workspaceId, relations]) => [names.get(workspaceId), relations.stackedOn === null ? null : names.get(relations.stackedOn)]));
    const named = (moves: ReadonlyArray<{ workspaceId: string; from: string | null; to: string | null }>) => moves.map(move => ({ workspace: names.get(move.workspaceId), from: move.from === null ? null : names.get(move.from), to: move.to === null ? null : names.get(move.to) }));
    return { ...setup, id, parents, named };
  }

  it('archiving a head promotes its furthest member to head, restacks the others onto it, and its Undo puts back only what nobody changed since', async () => {
    const { client, project, id, run, parents, named } = await stacks('Archive head', [
      { name: 'Billing export', phase: 'ship' }, { name: 'Billing docs', phase: 'code', on: 'Billing export' },
      { name: 'Billing emails', phase: 'review', on: 'Billing export' }, { name: 'Billing copy', phase: 'plan', on: 'Billing docs' },
    ]);
    const archived = await run(client.workspace.archive({ projectId: project.id, spaceId: id('Billing export'), expectedGeneration: 0 }));
    expect(archived.state).toBe('succeeded');
    // Billing emails is furthest along, so it heads the stack; Billing docs moves onto it, Billing copy stays on Billing docs.
    expect(named(archived.restack?.moved ?? [])).toEqual([
      { workspace: 'Billing emails', from: 'Billing export', to: null },
      { workspace: 'Billing docs', from: 'Billing export', to: 'Billing emails' },
    ]);
    expect(await parents()).toMatchObject({ 'Billing emails': null, 'Billing docs': 'Billing emails', 'Billing copy': 'Billing docs' });

    // Someone unstacks Billing docs; the Undo puts Billing emails back and leaves Billing docs, saying why.
    expect(await client.workspace.setRelations({ workspaceId: id('Billing docs'), dependsOn: [], relatedTo: [], stackedOn: null })).toMatchObject({ status: 'ok' });
    const undone = await run(client.workspace.restore({ spaceId: id('Billing export'), expectedGeneration: 0, undoArchive: archived.id }));
    expect(undone).toMatchObject({ kind: 'workspace.restore', state: 'succeeded' });
    expect(named(undone.restack?.moved ?? [])).toEqual([{ workspace: 'Billing emails', from: null, to: 'Billing export' }]);
    expect(undone.restack?.kept).toEqual([{ workspaceId: id('Billing docs'), from: id('Billing export'), to: id('Billing emails'), reason: 'Billing docs was moved since' }]);
    expect(await parents()).toMatchObject({ 'Billing emails': 'Billing export', 'Billing docs': null, 'Billing copy': 'Billing docs' });
  }, 60_000);

  it('archiving a member moves its members onto its parent, an Undo before the archive ran waits for it, and a workspace with no members moves nothing', async () => {
    const { client, project, id, run, settle, parents, named } = await stacks('Archive member', [
      { name: 'Ledger', phase: 'ship' }, { name: 'Invoices', phase: 'review', on: 'Ledger' },
      { name: 'Receipts', phase: 'plan', on: 'Invoices' }, { name: 'Refunds', phase: 'code', on: 'Invoices' }, { name: 'Search index', phase: 'code' },
    ]);
    // The Undo is queued while the archive has not run yet: it runs after it and puts everything back.
    const queued = await client.workspace.archive({ projectId: project.id, spaceId: id('Invoices'), expectedGeneration: 0 });
    if (queued.status === 'error') throw queued.error;
    const undo = await client.workspace.restore({ spaceId: id('Invoices'), expectedGeneration: 0, undoArchive: queued.value.id });
    if (undo.status === 'error') throw undo.error;
    const archived = await settle(queued.value.id);
    expect(named(archived.restack?.moved ?? [])).toEqual([
      { workspace: 'Refunds', from: 'Invoices', to: 'Ledger' },
      { workspace: 'Receipts', from: 'Invoices', to: 'Ledger' },
    ]);
    const undone = await settle(undo.value.id);
    expect(undone.state).toBe('succeeded');
    expect(named(undone.restack?.moved ?? [])).toEqual([
      { workspace: 'Receipts', from: 'Ledger', to: 'Invoices' },
      { workspace: 'Refunds', from: 'Ledger', to: 'Invoices' },
    ]);
    expect(undone.restack?.kept).toEqual([]);
    expect(await parents()).toMatchObject({ Invoices: 'Ledger', Receipts: 'Invoices', Refunds: 'Invoices' });

    const before = await parents();
    const lone = await run(client.workspace.archive({ projectId: project.id, spaceId: id('Search index'), expectedGeneration: 0 }));
    expect(lone.restack).toEqual({ moved: [], kept: [] });
    expect(await parents()).toEqual(before);
  }, 60_000);

  it("an archive's Undo attaches the computers the workspace had, one that is off too, and none that was detached or removed; restoring it later attaches none", async () => {
    const { client, project, id, run } = await stacks('Archive computers', [{ name: 'Oven timers', phase: 'code' }]);
    const workspaceId = id('Oven timers'), place = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId });
    const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), fleet = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    await listComputers(['oven-mac', 'shelf-mac', 'old-mac', 'spare-mac']);
    await listComputers(['maya-laptop'], env.ACCOUNT_ID);
    const attached = async () => (await space.runtimeAttachedMachines()).toSorted();
    for (const machineId of ['oven-mac', 'shelf-mac', 'old-mac', 'spare-mac', 'maya-laptop']) await space.runtimeCacheAttachmentRequest({ ...place, machineId }, undefined);
    const spare = (await space.runtimeAttachmentRecords(place)).find(item => item.machineId === 'spare-mac');
    if (!spare) throw new Error('spare-mac is not attached');
    await space.runtimeDetach({ ...place, machineId: spare.machineId, attachmentId: spare.attachmentId, generation: spare.generation });

    const archived = await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    expect(await attached()).toEqual([]);
    await runInDurableObject(fleet, (_instance, state) => { state.storage.sql.exec("DELETE FROM fleet_machines WHERE machine_id='old-mac'"); });
    const undone = await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0, undoArchive: archived.id }));
    expect(undone).toMatchObject({ state: 'succeeded', steps: [{ state: 'succeeded' }, { state: 'succeeded' }, { state: 'succeeded' }] });
    // None of them is connected here: each is assigned, and joins when it is back.
    expect(await attached()).toEqual(['maya-laptop', 'oven-mac', 'shelf-mac']);

    await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0 }));
    expect(await attached()).toEqual([]);
    // It had none at its next archive: that one's Undo does not bring those of the archive before.
    const again = await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0, undoArchive: again.id }));
    expect(await attached()).toEqual([]);
  }, 60_000);

  it("an archive's Undo starts the declared services that ran, once each and when their computer is ready again, and says which did not start", async () => {
    const { client, project, id, run } = await stacks('Archive services', [{ name: 'Oven timers', phase: 'code' }]);
    const workspaceId = id('Oven timers'), place = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId });
    const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), fleet = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    await listComputers(['oven-mac', 'shelf-mac']);
    for (const machineId of ['oven-mac', 'shelf-mac']) await fleet.machinePresence(machineId, true);
    const service = (name: string, state: string, source = 'declared') => ({ name, source, terminalName: name, state, url: null, machineUrl: null, ports: [] });
    const here: Record<string, unknown[]> = { 'oven-mac': [service('board', 'ready'), service('docs', 'stopped'), service('dev', 'running', 'process')], 'shelf-mac': [service('timers', 'running')] };
    const started: string[] = [];
    vi.spyOn(AttachmentStore.prototype, 'execute').mockImplementation(async ({ requestId, attemptId, machineId, tool, args }) => {
      const { op, name } = z.object({ op: z.string(), name: z.string().optional() }).parse(args);
      if (tool !== 'service') throw new Error(`Unexpected tool ${tool}`);
      if (op === 'list') return RuntimeToolResultSchema.parse({ requestId, attemptId, status: 'completed', content: [{ type: 'text', text: JSON.stringify(here[machineId]) }] });
      started.push(`${op} ${name} on ${machineId}`);
      return RuntimeToolResultSchema.parse(name === 'timers' ? { requestId, attemptId, status: 'failed', content: [], error: { code: 'service', message: 'Port 4100 is taken' } }
        : { requestId, attemptId, status: 'completed', content: [{ type: 'text', text: JSON.stringify(service(name ?? '', 'ready')) }] });
    });
    const ready = async (machineId: string) => {
      const attachment = (await space.runtimeAttachmentRecords(place)).find(item => item.machineId === machineId && item.state !== 'detached');
      if (!attachment) throw new Error(`${machineId} is not attached`);
      await space.runtimeAttachmentReady({ ...place, machineId, attachmentId: attachment.attachmentId, generation: attachment.generation, commit: commit('1'), prerequisitesComplete: true, capabilities: [] });
    };
    for (const machineId of ['oven-mac', 'shelf-mac']) { await space.runtimeCacheAttachmentRequest({ ...place, machineId }, undefined); await ready(machineId); }

    const archived = await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0, undoArchive: archived.id }));
    expect(started).toEqual([]);
    await ready('oven-mac');
    await vi.waitFor(() => expect(started).toEqual(['start board on oven-mac']));
    await ready('oven-mac');
    await ready('shelf-mac');
    await vi.waitFor(async () => expect(await (await space.runtimeTranscript(place, 'ndjson')).text()).toContain('The service timers ran on shelf-mac before this workspace was archived, and did not start again after the Undo: Port 4100 is taken'));
    expect(started).toEqual(['start board on oven-mac', 'start timers on shelf-mac']);

    // Restored later from Archived, it starts none.
    await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    await run(client.workspace.restore({ spaceId: workspaceId, expectedGeneration: 0 }));
    await space.runtimeCacheAttachmentRequest({ ...place, machineId: 'oven-mac' }, undefined);
    await ready('oven-mac');
    // A start is not waited for: one sent wrongly has arrived by the end of the next archive.
    await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: 0 }));
    expect(started).toHaveLength(2);
  }, 60_000);

  it('a head hands its stack to a member or disbands it in one write, a phase refusal names the members in the way, and the Undo puts back only what nobody moved since', async () => {
    const { client, id, parents, named } = await stacks('Leave stack', [
      { name: 'Billing export', phase: 'ship' }, { name: 'Invoices', phase: 'code', on: 'Billing export' },
      { name: 'Ledger', phase: 'code', on: 'Billing export' }, { name: 'Refunds', phase: 'plan', on: 'Invoices' }, { name: 'Search index', phase: 'code' },
    ]);
    const head = id('Billing export');
    const start = await parents();
    // Refunds is behind the members that would move onto it: refused naming them, and nothing moves.
    expect(await client.workspace.leaveStack({ workspaceId: head, newHeadId: id('Refunds') })).toMatchObject({ status: 'error', error: { data: {
      code: 'WORKSPACE_PHASE_RULE', message: "Refunds can't head Billing export's stack: Refunds is in Plan; Invoices and Ledger are in Work. Move Refunds forward first, or pick another member.",
    } } });
    // Moves computed from a stack read before it changed are refused.
    expect(await client.workspace.leaveStack({ workspaceId: head, newHeadId: id('Invoices'), expected: [{ workspaceId: id('Invoices'), from: head, to: null }] })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_REVISION_INVALID', message: "Billing export's stack changed since; nothing was changed" } } });
    expect(await client.workspace.leaveStack({ workspaceId: head, newHeadId: id('Search index') })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_RELATIONS_INVALID', message: "Search index isn't in Billing export's stack" } } });
    expect(await parents()).toEqual(start);

    const expected = [{ workspaceId: id('Invoices'), from: head, to: null }, { workspaceId: id('Ledger'), from: head, to: id('Invoices') }];
    const left = await client.workspace.leaveStack({ workspaceId: head, newHeadId: id('Invoices'), expected });
    if (left.status === 'error') throw left.error;
    expect(named(left.value.moved)).toEqual([{ workspace: 'Invoices', from: 'Billing export', to: null }, { workspace: 'Ledger', from: 'Billing export', to: 'Invoices' }]);
    expect(left.value.kept).toEqual([]);
    // The old head stays open at the top level; Refunds stays on Invoices.
    expect(await parents()).toMatchObject({ Invoices: null, Ledger: 'Invoices', Refunds: 'Invoices' });
    expect(await client.workspace.disbandStack({ workspaceId: head })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_RELATIONS_INVALID', message: 'Billing export heads no stack' } } });

    // Someone unstacks Ledger; the Undo puts Invoices back and leaves Ledger, saying why.
    expect(await client.workspace.setRelations({ workspaceId: id('Ledger'), dependsOn: [], relatedTo: [], stackedOn: null })).toMatchObject({ status: 'ok' });
    const undone = await client.workspace.undoStackChange({ workspaceId: head, moved: left.value.moved });
    if (undone.status === 'error') throw undone.error;
    expect(named(undone.value.moved)).toEqual([{ workspace: 'Invoices', from: null, to: 'Billing export' }]);
    expect(undone.value.kept).toEqual([{ workspaceId: id('Ledger'), from: head, to: id('Invoices'), reason: 'Ledger was moved since' }]);
    expect(await parents()).toMatchObject({ Invoices: 'Billing export', Ledger: null, Refunds: 'Invoices' });

    // Disbanding moves every member at any depth to the top level in one write; its Undo puts them all back.
    const disbanded = await client.workspace.disbandStack({ workspaceId: head, expected: [{ workspaceId: id('Invoices'), from: head, to: null }, { workspaceId: id('Refunds'), from: id('Invoices'), to: null }] });
    if (disbanded.status === 'error') throw disbanded.error;
    expect(named(disbanded.value.moved)).toEqual([{ workspace: 'Invoices', from: 'Billing export', to: null }, { workspace: 'Refunds', from: 'Invoices', to: null }]);
    expect(await parents()).toMatchObject({ Invoices: null, Ledger: null, Refunds: null });
    expect(await client.workspace.undoStackChange({ workspaceId: head, moved: disbanded.value.moved })).toMatchObject({ status: 'ok', value: { kept: [] } });
    expect(await parents()).toMatchObject({ Invoices: 'Billing export', Refunds: 'Invoices' });
  }, 60_000);

  it('a workspace whose starts keep failing refuses callers until a growing delay passes, then pauses itself', async () => {
    const { userId, client, project, ready } = await cloudProject('Failed starts');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Crashing', branch: 'crashing', sourceKind: 'base', sourceRef: '' }));
    const identity = { projectId: project.id, workspaceId: created.workspace.id };
    // A fresh stub per call: one bound to a reset instance stays broken.
    const space = () => env.SPACE_AUTHORITY.getByName(`${userId}:${created.workspace.id}`);
    const failure = (work: () => Promise<unknown>) => work().then(() => 'opened', (error: unknown) => error instanceof Error ? error.message : String(error));
    // The instance is reset while its runtime opens: the start never settles, and the step it reached stays marked.
    const reset = async (failures: number, startedAt: number) => {
      await runInDurableObject(space(), (_instance, state) => {
        state.storage.sql.exec("INSERT OR REPLACE INTO runtime_running(id,step,detail,started_at) VALUES('open','runtime open','rebuilding the snapshot',?)", startedAt);
        state.storage.sql.exec('UPDATE runtime_starts SET failures=?, running_since=?, last_started_at=?', failures, startedAt, startedAt);
      });
      await failure(() => runInDurableObject(space(), (_instance, state) => { state.abort('reset'); }));
    };
    await space().runtimeSnapshot(identity);
    // Opening leaves a runtime wake due at once (code_search indexing), run whenever the platform's alarm fires. A
    // refused start's retry never postpones an earlier wake, so the wake checked below would be that one until it fired.
    await runInDurableObject(space(), (_instance, state) => { state.storage.sql.exec("DELETE FROM runtime_alarms WHERE owner='runtime'"); });
    const firstAt = Date.now();
    await reset(0, firstAt);
    expect(await failure(() => space().runtimeSnapshot(identity))).toBe(`This workspace failed to start 1 time in a row (last: reset while runtime open: rebuilding the snapshot); it tries again at ${new Date(firstAt + 5_000).toISOString()}`);
    // Its wake moves to the retry: an alarm due meanwhile neither opens it nor fails.
    await runInDurableObject(space(), async (_instance, state) => {
      expect(state.storage.sql.exec<{ timestamp: number }>("SELECT timestamp FROM runtime_alarms WHERE owner='runtime'").one().timestamp).toBe(firstAt + 5_000);
      state.storage.sql.exec("UPDATE runtime_alarms SET timestamp=? WHERE owner='runtime'", Date.now() - 1);
    });
    expect(await runDurableObjectAlarm(space())).toBe(true);
    await runInDurableObject(space(), (_instance, state) => {
      expect(state.storage.sql.exec<{ timestamp: number }>("SELECT timestamp FROM runtime_alarms WHERE owner='runtime'").one().timestamp).toBe(firstAt + 5_000);
      // The delay has passed.
      state.storage.sql.exec('UPDATE runtime_starts SET last_started_at=?', Date.now() - 5_001);
    });
    expect(await failure(() => space().runtimeSnapshot(identity))).toBe('opened');

    const secondAt = Date.now();
    await reset(1, secondAt);
    expect(await failure(() => space().runtimeSnapshot(identity))).toContain(`failed to start 2 times in a row (last: reset while runtime open: rebuilding the snapshot); it tries again at ${new Date(secondAt + 30_000).toISOString()}`);
    // From the fifth failure on, each retry waits an hour.
    await reset(6, secondAt);
    expect(await failure(() => space().runtimeSnapshot(identity))).toContain(`failed to start 7 times in a row (last: reset while runtime open: rebuilding the snapshot); it tries again at ${new Date(secondAt + 3_600_000).toISOString()}`);

    await reset(14, secondAt);
    expect(await failure(() => space().runtimeSnapshot(identity))).toBe('The workspace failed to start 15 times in a row (last: reset while runtime open: rebuilding the snapshot); it is paused until a team administrator resumes it');
    expect(await space().storageBreakerStatus()).toMatchObject({ quarantined: true });
    expect(await env.ACCOUNT_STATE.getByName('account').listStorageIncidents()).toContainEqual(expect.objectContaining({ objectId: space().id.toString(), kind: 'quarantine', reason: expect.stringContaining('failed to start 15 times') }));
    // A resume starts the count over: the next start runs at once.
    expect(await space().resumeStorage()).toMatchObject({ quarantined: false });
    expect(await failure(() => space().runtimeSnapshot(identity))).toBe('opened');
  }, 30_000);

  it('an administrator pauses a workspace, reads its storage without starting it, archives it with its data kept, and resumes it', async () => {
    const { userId, client, project, authority, ready, run } = await cloudProject('Paused', null, ['rpc.read', 'rpc.write', 'account.admin']);
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Runaway', branch: 'runaway', sourceKind: 'base', sourceRef: '' }));
    const workspaceId = created.workspace.id;
    const identity = { projectId: project.id, workspaceId };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
    const objectId = space.id.toString();
    await space.runtimeSnapshot(identity);
    const cache = RuntimeAttachmentSchema.parse({ ...identity, attachmentId: 'cache-a', machineId: 'syncing-machine', generation: 1, role: 'cache', state: 'ready',
      checkout: { kind: 'shared', branch: 'runaway' }, capabilities: [], updatedAt: new Date().toISOString(), online: true });
    await runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', cache.attachmentId, JSON.stringify(cache), 'fixture');
      // What a runaway leaves: one table far larger than the others.
      state.storage.sql.exec('CREATE TABLE flood(i INTEGER, text TEXT)');
      state.storage.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO flood SELECT i, '${'x'.repeat(1000)}' FROM n`);
    });
    const detached = vi.spyOn(FleetCatalogDO.prototype, 'detachMachineWorkspace');

    expect(await client.storageIncidents.pause({ objectId, reason: 'Paused by an administrator' })).toMatchObject({ status: 'ok', value: { quarantined: true } });
    expect(await client.storageIncidents.list({})).toMatchObject({ status: 'ok', value: expect.arrayContaining([expect.objectContaining({ objectId, kind: 'quarantine', reason: 'Paused by an administrator', resolvedAt: null })]) });
    // Caught on the call itself: `expect(...).rejects` leaves the RPC promise's rejection reported as unhandled.
    expect(String(await space.runtimeSnapshot(identity).catch((error: unknown) => error))).toMatch(/quarantined/u);

    const inspected = await client.storageIncidents.inspect({ objectId });
    if (inspected.status === 'error') throw inspected.error;
    expect(inspected.value).toMatchObject({ objectId, className: 'SpaceAuthorityDO', quarantined: true, reason: 'Paused by an administrator' });
    expect(inspected.value.tables).toContainEqual({ name: 'runtime_attachments', rows: 1 });
    expect(inspected.value.tables.map(table => table.rows)).toEqual(inspected.value.tables.map(table => table.rows).sort((left, right) => right - left));
    // The largest table's newest 20 rows, newest first, each value cut short.
    expect(inspected.value.newest[0]?.table).toBe('flood');
    expect(inspected.value.newest[0]?.rows.map(row => row.i)).toEqual(Array.from({ length: 20 }, (_, index) => String(1000 - index)));
    expect(inspected.value.newest[0]?.rows[0]?.text).toBe(`${'x'.repeat(300)}… (1000 characters)`);

    // As the sidebar's Archive does: read the workspace and its placement first, then archive at that generation.
    const view = await client.inspector.view({ projectId: project.id, workspaceId });
    if (view.status === 'error') throw view.error;
    expect(await run(client.workspace.archive({ projectId: project.id, spaceId: workspaceId, expectedGeneration: view.value.placement?.generation ?? 0 }))).toMatchObject({ kind: 'workspace.archive', state: 'succeeded' });
    expect((await authority.listWorkspaces()).find(workspace => workspace.id === workspaceId)).toMatchObject({ lifecycle: 'archived' });
    // The machine syncing it is let go; the workspace stays paused, its rows kept.
    expect(detached).toHaveBeenCalledWith('syncing-machine', workspaceId, true);
    expect(await space.storageBreakerStatus()).toMatchObject({ quarantined: true });
    const kept = await client.storageIncidents.inspect({ objectId });
    if (kept.status === 'error') throw kept.error;
    expect(kept.value.tables).toContainEqual({ name: 'runtime_attachments', rows: 1 });

    expect(await client.storageIncidents.resume({ objectId })).toMatchObject({ status: 'ok', value: { resumed: true } });
    expect(await space.storageBreakerStatus()).toMatchObject({ quarantined: false });
    await runInDurableObject(space, (_instance, state) => {
      expect(state.storage.sql.exec<{ record: string }>('SELECT record FROM workspace_metadata').one().record).toContain('"lifecycle":"archived"');
    });
  });

  it('refuses to pause or inspect an object for a device that may not decide as the person', async () => {
    const { client } = await account(['rpc.read', 'rpc.write', 'account.admin'], 'client');
    const objectId = env.SPACE_AUTHORITY.getByName(crypto.randomUUID()).id.toString();
    expect(await client.storageIncidents.pause({ objectId, reason: 'no' })).toMatchObject({ status: 'error', error: { _tag: 'client/http-failure', data: { status: 403 } } });
    expect(await client.storageIncidents.inspect({ objectId })).toMatchObject({ status: 'error', error: { _tag: 'client/http-failure', data: { status: 403 } } });
    expect(await env.SPACE_AUTHORITY.get(env.SPACE_AUTHORITY.idFromString(objectId)).storageBreakerStatus()).toMatchObject({ quarantined: false });
  });

  it('deletes a workspace in any state: an active one and a creation that never finished', async () => {
    const { userId, client, project, authority, index, run, ready } = await cloudProject('Delete in any state');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Active', branch: 'active', sourceKind: 'base', sourceRef: '' }));
    const active = created.workspace.id;
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${active}`);
    await space.runtimeSnapshot({ projectId: project.id, workspaceId: active });
    expect(await run(client.workspace.delete({ workspaceId: active }))).toMatchObject({ state: 'succeeded' });
    expect(await authority.getWorkspace(active)).toBeNull();
    expect(await space.hasCloudRuntime()).toBe(false);

    const unfinished = await authority.putWorkspace({
      id: 'unfinished-creation', projectId: project.id, kind: 'worktree', name: 'Unfinished', branch: 'unfinished', phase: 'plan',
      sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'provisioning', goalId: null, expectedRevision: 0,
    });
    await index.putWorkspaceLocation(unfinished.id, project.id);
    expect(await run(client.workspace.delete({ workspaceId: unfinished.id }))).toMatchObject({ state: 'succeeded' });
    expect(await index.locateWorkspace(unfinished.id, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBeNull();
  });

  it('archives and deletes workspace first, and the project records it even after a project-side write the workspace never saw', async () => {
    const { userId, client, project, authority, run, ready } = await cloudProject('Workspace first');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Recorded', branch: 'recorded', sourceKind: 'base', sourceRef: '' }));
    const workspaceId = created.workspace.id;
    const identity = { projectId: project.id, workspaceId };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
    await space.runtimeSnapshot(identity);
    const definition = async () => {
      const current = await authority.getWorkspace(workspaceId);
      if (!current) throw new Error('Workspace definition is missing');
      return current;
    };
    const bypass = async () => {
      const { revision, archivedAt: _archivedAt, createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = await definition();
      await authority.putWorkspace({ ...fields, name: `${fields.name}!`, expectedRevision: revision });
    };

    const active = await definition();
    await bypass();
    expect(await runInDurableObject(space, (instance: SpaceAuthorityDO) => instance.archiveWorkspace(active))).toMatchObject({ lifecycle: 'archived' });
    await expect(runInDurableObject(space, (instance: SpaceAuthorityDO) => instance.runtimeAccess(identity, true))).rejects.toThrow('Archived runtime state is read-only');
    expect(await definition()).toMatchObject({ lifecycle: 'archived' });

    await bypass();
    expect(await run(client.workspace.delete({ workspaceId }))).toMatchObject({ state: 'succeeded' });
    expect(await space.hasCloudRuntime()).toBe(false);
    expect(await authority.getWorkspace(workspaceId)).toBeNull();
  });

  it('stores the status its runtime publishes and serves it without opening the runtime or reading the project', async () => {
    const { userId, client, project, ready } = await cloudProject('Stored status');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Status', branch: 'status', sourceKind: 'base', sourceRef: '' }));
    const workspaceId = created.workspace.id;
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
    expect(await space.publishedStatus()).toBeNull();
    expect(await client.runtime.snapshot(RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId }))).toMatchObject({ status: 'ok' });
    const published = await space.publishedStatus();
    if (!published) throw new Error('Opening the runtime publishes its status');
    // A freshly opened runtime has no live task: its main agent waits for the user.
    expect(published).toEqual({ primaryColor: 'blue', agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } });
    // The project view shows it from the account's status row, which the runtime pushes as it publishes.
    await vi.waitFor(async () => expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { workspaces: [{ id: workspaceId, status: published }], statusError: null } }));
    // The project agent's report before any message: nothing waited on, no model admitted, no checkpoint yet.
    const report = await space.workspaceReport();
    expect(report).toMatchObject({ summary: published, phase: 'plan', waiting: { items: [], more: 0 }, planStep: null, failure: null, lastReply: null, model: null, code: null });
    await runInDurableObject(space, async (_instance, state) => {
      // The published snapshot is gone; only the stored summary remains, and the project is unreachable.
      state.storage.sql.exec("DELETE FROM runtime_replica WHERE kind='snapshot'");
      const local = new SpaceAuthorityDO(state, { ...env, PROJECT_AUTHORITY: new Proxy(env.PROJECT_AUTHORITY, { get() { throw new Error('ProjectAuthority was consulted'); } }) });
      await state.blockConcurrencyWhile(async () => {});
      expect(local.publishedStatus()).toEqual(published);
      expect(local.workspaceReport()).toEqual(report);
      // A summary an older release derived from conversation flags is not shown until the runtime publishes again.
      state.storage.sql.exec('UPDATE workspace_status SET summary=? WHERE id=1', JSON.stringify({ primaryColor: 'green', agents: { green: 1, blue: 0, orange: 0, red: 0 }, services: { green: 0, red: 0 }, terminals: { green: 0, red: 0 } }));
      expect(local.publishedStatus()).toBeNull();
    });
  });

  it('reads a project view without reaching any workspace object, statuses from the account rows', async () => {
    const { userId, client, project, index, ready } = await cloudProject('Asleep');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Idle', branch: 'idle', sourceKind: 'base', sourceRef: '' }));
    const status = { primaryColor: 'green' as const, agents: { green: 1, blue: 0, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
    await index.setWorkspaceStatus({ projectId: project.id, workspaceId: created.workspace.id, status, waiting: { items: [], more: 0 }, lastReply: null, cursor: 1 });
    // Every workspace object is unreachable: a view that read one would fail (and would have woken it).
    const asleep = { ...env, SPACE_AUTHORITY: new Proxy(env.SPACE_AUTHORITY, { get() { throw new Error('A workspace object was read'); } }) };
    const view = await readCloudSpaceView(asleep, userId, project.id);
    expect(view.workspaces).toMatchObject([{ id: created.workspace.id, name: 'Idle', status }]);
    expect(view.baseSpace).toMatchObject({ id: project.id, kind: 'base' });
    expect(view.statusError).toBeNull();
  });

  it('still lists workspaces and relations when statuses cannot be read, and says why', async () => {
    const { userId, client, project, ready } = await cloudProject('Status outage');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Listed', branch: 'listed', sourceKind: 'base', sourceRef: '' }));
    const failing = { ...env, USER_PROJECTS: new Proxy(env.USER_PROJECTS, { get() { throw new Error('Internal error in Durable Object storage caused object to be reset'); } }) };
    const view = await readCloudSpaceView(failing, userId, project.id);
    expect(view.workspaces).toMatchObject([{ id: created.workspace.id, name: 'Listed', status: { primaryColor: 'dim' }, relations: { dependsOn: [] } }]);
    expect(view.statusError).toContain('Internal error in Durable Object storage');
  });

  it('switches an opened clean base checkout and keeps the new branch after reopening', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Opened base');
    // A branch introduced after the base fork must bring its objects into that existing repository.
    const identity = { projectId: project.id, workspaceId: project.id };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('1') });
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'develop' }))).toMatchObject({ state: 'succeeded' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'develop', headCommit: commit('2'), indexCommit: commit('2'), worktreeCommit: commit('2') });
    expect((await authority.listWorkspaces()).find(workspace => workspace.kind === 'base')).toMatchObject({ branch: 'develop', sourceRef: 'develop', sourceCommit: commit('2') });
    expect(artifacts.refs.get(`workspace-${project.id} refs/heads/develop`)).toBe(commit('2'));
    // The base checkout shares the project's history, so the new branch is pushed into its repository.
    expect(artifacts.refork).not.toHaveBeenCalled();
    await runInDurableObject(space, async (instance: SpaceAuthorityDO, state) => {
      const reopened = await createAccountWorkspaceRuntime(state, env, RuntimeIdentitySchema.parse(identity), async () => {}, noAttach, instance, noHeldSettles);
      expect(await reopened.cloudFiles.initializeSnapshot()).toMatchObject({ branch: 'develop', headCommit: commit('2') });
      await reopened.wake();
      await reopened.harness.close(BACKGROUND_CONTEXT);
    });
  });

  it('rejects dirty base checkout before changing its branch, refs or canonical metadata', async () => {
    const { userId, client, project, artifacts, authority, index, run } = await cloudProject('Dirty base');
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const identity = { projectId: project.id, workspaceId: project.id };
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    const clean = await space.runtimeRepositoryCheckpoint(identity);
    const dirty = { ...clean, indexTree: commit('3'), worktreeTree: commit('4'), indexCommit: commit('5'), worktreeCommit: commit('6') };
    await runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(dirty));
    });
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const before = await authority.listWorkspaces();
    const refs = [...artifacts.refs];
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'develop' }))).toMatchObject({ state: 'failed', error: expect.stringContaining('uncommitted changes') });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toEqual(dirty);
    expect(await authority.getProject()).toEqual(current);
    expect(await authority.listWorkspaces()).toEqual(before);
    expect((await index.list()).find(entry => entry.id === project.id)?.baseBranch).toBe('main');
    expect([...artifacts.refs]).toEqual(refs);
  });

  it('reports an interrupted ref publication and finishes it on retry without exposing partial metadata', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Branch recovery');
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const copy = artifacts.copyCommit.getMockImplementation();
    if (!copy) throw new Error('Missing copy fixture');
    artifacts.copyCommit.mockImplementationOnce(copy).mockRejectedValueOnce(new Error('Checkpoint push interrupted'));
    const failed = await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'develop' }));
    expect(failed).toMatchObject({ state: 'failed', error: expect.stringContaining('Checkpoint push interrupted'), steps: [{ state: 'succeeded' }, { state: 'failed' }] });
    expect((await authority.getProject())?.baseBranch).toBe('main');
    expect((await authority.listWorkspaces()).find(workspace => workspace.kind === 'base')?.branch).toBe('main');
    expect(await client.runtime.snapshot(identity)).toMatchObject({ status: 'ok' });
    // The project view shows the failure until it is retried or dismissed.
    expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { operations: [{ id: failed.id, state: 'failed', error: expect.stringContaining('Checkpoint push interrupted') }] } });
    // Retry runs the same request again as a new operation, and the failure it replaces leaves the view.
    const retried = await run(client.project.operations.retry({ projectId: project.id, operationId: failed.id }));
    expect(retried).toMatchObject({ kind: 'project.setBaseBranch', state: 'succeeded', summary: 'main → develop' });
    expect(retried.id).not.toBe(failed.id);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'develop', headCommit: commit('2') });
    expect((await authority.listWorkspaces()).find(workspace => workspace.kind === 'base')).toMatchObject({ branch: 'develop', sourceCommit: commit('2') });
    const view = await client.space.view({ projectId: project.id, workspaceId: null });
    if (view.status === 'error') throw view.error;
    expect(view.value.operations.map(operation => operation.id)).toEqual([retried.id]);
    expect(await client.project.operations.retry({ projectId: project.id, operationId: retried.id })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('only a failed operation can be retried') } } });
  });

  it('queues a project change: the call returns before it runs, a second change waits for it, and the view shows it until dismissed', async () => {
    const { userId, client, project, artifacts, authority, settle } = await cloudProject('Queued change');
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    await env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`).runtimeRepositoryCheckpoint(identity);
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const copy = artifacts.copyCommit.getMockImplementation();
    if (!copy) throw new Error('Missing copy fixture');
    // The switch holds at its ref publication until released.
    const release = Promise.withResolvers<void>();
    artifacts.copyCommit.mockImplementationOnce(async (...args) => { await release.promise; return copy(...args); });
    const queued = await client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'develop' });
    if (queued.status === 'error') throw queued.error;
    expect(queued.value).toMatchObject({ kind: 'project.setBaseBranch', summary: 'main → develop', steps: [{ label: 'Copy develop from the origin' }, { label: 'Switch the base checkout and record the branch' }] });
    expect(['queued', 'running']).toContain(queued.value.state);
    expect((await authority.getProject())?.baseBranch).toBe('main');
    expect(await client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'main' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('still running') } } });
    const pending = await client.space.view({ projectId: project.id, workspaceId: null });
    if (pending.status === 'error') throw pending.error;
    expect(pending.value.operations).toMatchObject([{ id: queued.value.id, state: expect.stringMatching(/^(queued|running)$/) }]);
    expect(await client.project.operations.dismiss({ projectId: project.id, operationId: queued.value.id })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('still') } } });

    release.resolve();
    expect(await settle(queued.value.id)).toMatchObject({ state: 'succeeded' });
    expect((await authority.getProject())?.baseBranch).toBe('develop');
    expect(await client.project.operation({ projectId: project.id, operationId: queued.value.id })).toMatchObject({ status: 'ok', value: { state: 'succeeded', steps: [{ state: 'succeeded' }, { state: 'succeeded' }] } });
    // A finished change stays in the view (the base branch row's "just now") until dismissed.
    expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { operations: [{ id: queued.value.id, state: 'succeeded' }] } });
    expect(await client.project.operations.dismiss({ projectId: project.id, operationId: queued.value.id })).toMatchObject({ status: 'ok' });
    expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { operations: [] } });
  });

  it('answers other requests while a base-branch change waits on the git store', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Unblocked branch change');
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    const current = await authority.getProject();
    if (!current) throw new Error('Missing project');
    const copy = artifacts.copyCommit.getMockImplementation();
    if (!copy) throw new Error('Missing copy fixture');
    let answered: [unknown, string] | null = null;
    artifacts.copyCommit.mockImplementationOnce(async (...args) => {
      // Other requests reach the workspace object while the ref publication waits on the git store; a lock would deadlock them here.
      const workspace = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
      answered = [await workspace.directoryPublication(), await workspace.runtimeSnapshot(identity).then(() => 'opened', (error: unknown) => error instanceof Error ? error.message : String(error))];
      return copy(...args);
    });
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: current.revision, baseBranch: 'develop' }))).toMatchObject({ state: 'succeeded' });
    expect(answered).toEqual([expect.objectContaining({ source: 'space' }), 'opened']);
    expect(await client.runtime.snapshot(identity)).toMatchObject({ status: 'ok' });
  });

  it('creates from advertised tags and pull request heads without a machine', async () => {
    const { client, project, artifacts, authority, ready } = await cloudProject('Imported refs');
    artifacts.refs.set(`project-${project.id} refs/tags/v1`, commit('3'));
    artifacts.refs.set(`project-${project.id} refs/pull/12/head`, commit('4'));
    expect(await ready(client.workspace.create({ projectId: project.id, name: 'Tag', branch: 'tag-work', sourceKind: 'tag', sourceRef: 'refs/tags/v1' }))).toMatchObject({ operation: { state: 'succeeded' } });
    expect(await ready(client.workspace.create({ projectId: project.id, name: 'PR', branch: 'pr-work', sourceKind: 'pull-request', sourceRef: '12' }))).toMatchObject({ operation: { state: 'succeeded' } });
    const workspaces = await authority.listWorkspaces();
    expect(workspaces.find(workspace => workspace.name === 'Tag')).toMatchObject({ sourceKind: 'tag', sourceRef: 'v1', sourceCommit: commit('3') });
    expect(workspaces.find(workspace => workspace.name === 'PR')).toMatchObject({ sourceKind: 'pull-request', sourceRef: '12', sourceCommit: commit('4') });
  });

  it('preserves explicit phases and approved plan transitions across runtime reopening', async () => {
    const { userId, client, project, ready } = await cloudProject('Durable phase');
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Reviewed', branch: 'reviewed', phase: 'review', sourceKind: 'base', sourceRef: '' }));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: created.workspace.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${identity.workspaceId}`);
    await runInDurableObject(space, async (instance: SpaceAuthorityDO, state) => {
      const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${project.id}`);
      const runtime = await createAccountWorkspaceRuntime(state, env, identity, async () => {}, noAttach, instance, noHeldSettles);
      expect((await runtime.harness.snapshot(WorkspaceDoc, BACKGROUND_CONTEXT))?.phase).toBe('review');
      await runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'plan' }, true);
      expect((await authority.listWorkspaces()).find(workspace => workspace.id === identity.workspaceId)?.phase).toBe('plan');
      const root = await runtime.harness.root(BACKGROUND_CONTEXT);
      await runtime.harness.commit(async tx => {
        const plan = await tx.doc(PlanDoc, root.id);
        plan.status = 'proposed'; plan.questionId = 'approved-plan';
        (await tx.doc(QuestionsDoc)).items.push({ id: 'approved-plan', conversationId: String(root.id), kind: 'approval', prompt: 'Approve this plan?', choices: [], answer: null });
      }, BACKGROUND_CONTEXT);
      await runtime.snapshot();
      await expect(runtime.answer({ ...identity, questionId: 'approved-plan', answer: true }, { deviceId: 'browser', canApprove: true, starter: null })).rejects.toThrow('An approval answer is { approved, note }');
      await runtime.answer({ ...identity, questionId: 'approved-plan', answer: { approved: true, note: 'Keep the badge behind the flag.' } }, { deviceId: 'browser', canApprove: true, starter: null });
      expect((await runtime.snapshot()).questions.find(question => question.id === 'approved-plan')?.answer).toEqual({ approved: true, note: 'Keep the badge behind the flag.' });
      expect((await authority.listWorkspaces()).find(workspace => workspace.id === identity.workspaceId)?.phase).toBe('code');
      // A person's approval and rejection each become a decision entry of the workspace journal, naming the principal
      // the answering device acts as: the owner, the account ID.
      await runtime.harness.commit(async tx => {
        const plan = await tx.doc(PlanDoc, root.id);
        plan.status = 'proposed'; plan.questionId = 'rejected-plan';
        (await tx.doc(QuestionsDoc)).items.push({ id: 'rejected-plan', conversationId: String(root.id), kind: 'approval', prompt: 'Approve this revision?', choices: [], answer: null });
      }, BACKGROUND_CONTEXT);
      await runtime.answer({ ...identity, questionId: 'rejected-plan', answer: { approved: false, note: 'Keep the flag.' } }, { deviceId: 'browser', canApprove: true, starter: null });
      const journal = await env.SPACE_CONTEXT.getByName(spaceContextName(env, env.ACCOUNT_ID, project.id, identity.workspaceId)).listJournal({ projectId: project.id, spaceId: identity.workspaceId });
      expect(journal.filter(entry => entry.kind === 'decision').map(entry => [entry.title, entry.body, entry.createdBy])).toEqual([
        ['Approved plan revision 1', 'Keep the badge behind the flag.', env.ACCOUNT_ID],
        ['Rejected the proposed plan', 'Keep the flag.', env.ACCOUNT_ID],
      ]);
      await runtime.wake();
      await runtime.harness.close(BACKGROUND_CONTEXT);
      const reopened = await createAccountWorkspaceRuntime(state, env, identity, async () => {}, noAttach, instance, noHeldSettles);
      expect((await reopened.harness.snapshot(WorkspaceDoc, BACKGROUND_CONTEXT))?.phase).toBe('code');
      await reopened.wake();
      await reopened.harness.close(BACKGROUND_CONTEXT);
    });
  });

  it('keeps every phase move and stack within the phase rule: the person\'s control, plan approval and the project agent\'s relations', async () => {
    const { userId, client, project, authority, ready } = await cloudProject('Phase rule');
    const parent = (await ready(client.workspace.create({ projectId: project.id, name: 'Billing export', branch: 'billing-export', phase: 'code', sourceKind: 'base', sourceRef: '' }))).workspace.id;
    const member = (await ready(client.workspace.create({ projectId: project.id, name: 'Billing UI', branch: 'billing-ui', phase: 'code', sourceKind: 'workspace', sourceRef: parent }))).workspace.id;
    const draft = (await ready(client.workspace.create({ projectId: project.id, name: 'Gift cards', branch: 'gift-cards', phase: 'plan', sourceKind: 'base', sourceRef: '' }))).workspace.id;
    const planned = (await ready(client.workspace.create({ projectId: project.id, name: 'Gift codes', branch: 'gift-codes', phase: 'plan', sourceKind: 'workspace', sourceRef: draft }))).workspace.id;
    const phaseOf = async (id: string) => (await authority.getWorkspace(id))?.phase;
    const inRuntime = (workspaceId: string, body: (runtime: WorkspaceRuntime) => Promise<void>) => runInDurableObject(env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`), async (instance: SpaceAuthorityDO, state) => {
      const runtime = await createAccountWorkspaceRuntime(state, env, RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId }), async () => {}, noAttach, instance, noHeldSettles);
      try { await body(runtime); } finally { await runtime.wake(); await runtime.harness.close(BACKGROUND_CONTEXT); }
    });

    // The person's phase control: a member never passes the workspace it is stacked on, and that one never falls behind it.
    await inRuntime(member, async runtime => {
      await expect(runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'review' }, true)).rejects.toThrow("Billing UI can't move to Review: it is stacked on Billing export, which is in Work. Move Billing export forward first, or unstack Billing UI.");
    });
    await inRuntime(parent, async runtime => {
      await expect(runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'plan' }, true)).rejects.toThrow("Billing export can't move to Plan: Billing UI is in Work and stacked on it. Move Billing UI back first, or unstack it.");
      // A move from a phase that is no longer current (an Undo after someone else moved it) changes nothing.
      await expect(runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'review', expectedPhase: 'plan' }, true)).rejects.toThrow('Billing export is in Work now, not Plan; nothing was changed');
      await runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'review', expectedPhase: 'code' }, true);
    });
    await inRuntime(member, async runtime => { await runtime.session(undefined, { type: 'setWorkspacePhase', phase: 'review' }, true); });
    expect([await phaseOf(parent), await phaseOf(member)]).toEqual(['review', 'review']);

    // Approving a plan moves it to Work, refused while the workspace it is stacked on is still in Plan.
    await inRuntime(planned, async runtime => {
      const root = await runtime.harness.root(BACKGROUND_CONTEXT);
      await runtime.harness.commit(async tx => {
        const plan = await tx.doc(PlanDoc, root.id);
        plan.status = 'proposed'; plan.questionId = 'gift-plan';
        (await tx.doc(QuestionsDoc)).items.push({ id: 'gift-plan', conversationId: String(root.id), kind: 'approval', prompt: 'Approve this plan?', choices: [], answer: null });
      }, BACKGROUND_CONTEXT);
      await runtime.snapshot();
      await expect(runtime.answer({ ...RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: planned }), questionId: 'gift-plan', answer: { approved: true, note: 'Print the codes on the receipt.' } }, { deviceId: 'browser', canApprove: true, starter: null }))
        .rejects.toThrow("Gift codes can't move to Work: it is stacked on Gift cards, which is in Plan. Move Gift cards forward first, or unstack Gift codes.");
    });
    expect(await phaseOf(planned)).toBe('plan');

    // The project agent's relation tool: stacking a workspace on one it is further along than is refused.
    const revision = (await authority.getWorkspace(member))?.revision ?? 0;
    await expect(changeAgentWorkspace(env, RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id }), { method: 'setRelations', workspaceId: member, expectedRevision: revision, dependsOn: [], relatedTo: [], stackedOn: draft }, 'project-agent'))
      .rejects.toThrow("Billing UI can't stack on Gift cards: Billing UI is in Review and Gift cards only in Plan. Move Gift cards forward first, or move Billing UI back.");
    expect((await authority.listWorkspaceRelations())[member]).toEqual({ dependsOn: [], relatedTo: [], stackedOn: parent });
  }, 30_000);

  it('archives, restores, rebases and deletes a project in the cloud; the GitSpace project refuses archive and delete', async () => {
    const { userId, client, project, artifacts, authority, index, run, ready } = await cloudProject('Project lifecycle');
    artifacts.refs.set(`project-${project.id} refs/heads/develop`, commit('2'));
    const created = await ready(client.workspace.create({ projectId: project.id, name: 'Child', branch: 'child', sourceKind: 'base', sourceRef: '' }));
    const revision = async () => (await authority.getProject())?.revision ?? -1;
    const child = env.SPACE_AUTHORITY.getByName(`${userId}:${created.workspace.id}`);
    const childIdentity = { projectId: project.id, workspaceId: created.workspace.id };

    expect(await client.project.setBaseBranch({ projectId: project.id, expectedRevision: await revision(), baseBranch: 'bad..branch' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('not a valid branch name') } } });
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: await revision(), baseBranch: 'missing' }))).toMatchObject({ state: 'failed', error: expect.stringContaining('Branch missing does not exist') });
    expect(await run(client.project.setBaseBranch({ projectId: project.id, expectedRevision: await revision(), baseBranch: 'develop' }))).toMatchObject({ state: 'succeeded' });
    expect(await authority.getProject()).toMatchObject({ id: project.id, baseBranch: 'develop', lifecycle: 'active' });
    expect(await client.space.view({ projectId: project.id, workspaceId: null })).toMatchObject({ status: 'ok', value: { project: { baseBranch: 'develop' }, baseSpace: { branch: 'develop' } } });
    expect(await ready(client.workspace.create({ projectId: project.id, name: 'From develop', branch: 'from-develop', sourceKind: 'base', sourceRef: '' }))).toMatchObject({ operation: { state: 'succeeded' } });
    expect(artifacts.setBranch).toHaveBeenLastCalledWith(expect.any(String), 'from-develop', commit('2'));

    expect(await run(client.project.archive({ projectId: project.id, expectedRevision: await revision() }))).toMatchObject({ kind: 'project.archive', state: 'succeeded' });
    expect(await authority.getProject()).toMatchObject({ lifecycle: 'archived', archivedAt: expect.any(String) });
    // Each workspace object learned the archive from the worker and refuses writes on its own.
    await expect(runInDurableObject(child, (instance: SpaceAuthorityDO) => instance.runtimeAccess(childIdentity, true))).rejects.toThrow('Archived runtime state is read-only');
    expect((await index.list('archived')).map(entry => entry.id)).toContain(project.id);
    expect(await run(client.project.restore({ projectId: project.id, expectedRevision: await revision() }))).toMatchObject({ kind: 'project.restore', state: 'succeeded' });
    expect(await authority.getProject()).toMatchObject({ lifecycle: 'active', archivedAt: null });
    await expect(child.runtimeAccess(childIdentity, true)).resolves.toMatchObject({ projectLifecycle: 'active' });
    expect(await run(client.project.archive({ projectId: project.id, expectedRevision: await revision() }))).toMatchObject({ state: 'succeeded' });
    const workspaces = (await authority.listWorkspaces()).map(workspace => workspace.id);
    const machinesTold = vi.spyOn(UserRelayDO.prototype, 'notifyMachines'), tombstoned = vi.spyOn(ProjectAuthorityDO.prototype, 'deleteProject');
    expect(await run(client.project.delete({ projectId: project.id, expectedRevision: await revision() }))).toMatchObject({ kind: 'project.delete', state: 'succeeded' });
    // Every machine reads its assignments once the project counts as deleted, and then asks about its checkouts.
    expect(machinesTold).toHaveBeenLastCalledWith('all', { topics: ['assignments'] });
    expect(machinesTold.mock.invocationCallOrder.at(-1)).toBeGreaterThan(tombstoned.mock.invocationCallOrder.at(-1) ?? Infinity);
    expect(await authority.retiredWorkspaces([created.workspace.id])).toEqual([created.workspace.id]);
    expect((await index.list()).some(entry => entry.id === project.id)).toBe(false);
    expect(await index.locateWorkspace(created.workspace.id, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBeNull();
    expect((await authority.getProject())?.lifecycle).toBe('deleting');
    expect(artifacts.deleted.sort()).toEqual([`project-${project.id}`, ...workspaces.map(id => `workspace-${id}`)].sort());
    expect(await client.project.archive({ projectId: project.id, expectedRevision: 1 })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/project-not-found' } });

    const listed = await client.project.list({ lifecycle: 'all' });
    if (listed.status === 'error') throw listed.error;
    const gitspace = listed.value.find(entry => entry.role === 'gitspace-source');
    if (!gitspace) throw new Error('Every account has the built-in GitSpace project');
    expect(await client.project.archive({ projectId: gitspace.id, expectedRevision: gitspace.revision })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('cannot be archived') } } });
    expect(await client.project.delete({ projectId: gitspace.id, expectedRevision: gitspace.revision })).toMatchObject({ status: 'error' });
    expect((await index.list()).some(entry => entry.id === gitspace.id)).toBe(true);
  });

  it('updates the base from a covered origin: the project copy fast-forwards and the clean idle base checkout follows', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Update base', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('1') });
    coveredRepositories();
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    const read: Array<unknown> = [];
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, url, branch, credentials) => {
      read.push([url, branch, await credentials?.()]);
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('2'));
      return commit('2');
    });
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ kind: 'project.updateBase', state: 'succeeded' });
    expect(read).toEqual([['https://github.com/acme/app.git', 'main', { kind: 'basic', username: 'x-access-token', password: 'ghs_read_acme/app' }]]);
    expect(artifacts.refs.get(`project-${project.id} refs/heads/main`)).toBe(commit('2'));
    expect(artifacts.refs.get(`workspace-${project.id} refs/heads/main`)).toBe(commit('2'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('2'), indexCommit: commit('2'), worktreeCommit: commit('2') });
    expect(notices.mock.calls.map(call => call[1])).toEqual(['Base branch main updated to 2222222 from origin.']);
    expect((await authority.getProject())?.remote).toMatchObject({ head: commit('2'), behind: false });

    // Nothing new on origin: the copy and the checkout already hold its head, and nothing moves.
    const copies = artifacts.copyCommit.mock.calls.length;
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'succeeded' });
    expect(artifacts.copyCommit.mock.calls.length).toBe(copies);
    expect(notices.mock.calls.at(-1)?.[1]).toBe("Base branch main already holds origin's 2222222.");
  });

  it.each([['https://github.com/acme/private-app.git', "Install the team's GitHub App on it"], ['git@gitlab.example:acme/private-app.git', null]])('says %s is read only through a machine when Update base reads it from the cloud', async (url, app) => {
    const { client, project, artifacts, run } = await cloudProject('Unread base', url);
    const read = vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockRejectedValue(new GitDiscoveryError(401));
    const failed = await run(client.project.updateBase({ projectId: project.id }));
    expect(failed).toMatchObject({ state: 'failed', error: expect.stringContaining(`GitSpace reads ${url} only through a machine, with that machine's SSH key: Check origin and Update base on the project page`) });
    // The App covers GitHub only, and the cloud never contacts an SSH address.
    expect(read).toHaveBeenCalledTimes(app === null ? 0 : 1);
    if (app === null) expect(failed.error).not.toContain('GitHub');
    else expect(failed.error).toContain(app);
    expect(artifacts.refs.get(`project-${project.id} refs/heads/main`)).toBe(commit('1'));
  });

  it('finishes Update base from the copy a machine moved for an origin only it reads, reading no origin', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Bridged base', 'https://github.com/acme/private-app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    // The cloud cannot read this origin.
    const reads = vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockRejectedValue(new Error('Git discovery failed (401)'));
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    // The machine fast-forwarded the project's copy from the origin.
    artifacts.refs.set(`project-${project.id} refs/heads/main`, commit('2'));
    expect(await run(client.project.updateBase({ projectId: project.id, copied: { baseBranch: 'main', previous: commit('1'), commit: commit('2') } }))).toMatchObject({ kind: 'project.updateBase', state: 'succeeded' });
    expect(reads).not.toHaveBeenCalled();
    expect(artifacts.refs.get(`workspace-${project.id} refs/heads/main`)).toBe(commit('2'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('2'), worktreeCommit: commit('2') });
    expect(notices.mock.calls.map(call => call[1])).toEqual(['Base branch main updated to 2222222 from origin.']);
    expect((await authority.getProject())?.remote).toMatchObject({ head: commit('2'), behind: false });

    // A copy no longer where the machine left it is not taken for the origin's head.
    expect(await run(client.project.updateBase({ projectId: project.id, copied: { baseBranch: 'main', previous: commit('2'), commit: commit('3') } }))).toMatchObject({
      state: 'failed', error: expect.stringContaining("The project's main is at 2222222, not origin's 3333333 that the machine copied"),
    });
    expect(reads).not.toHaveBeenCalled();
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('2') });
    expect((await authority.getProject())?.remote).toMatchObject({ head: commit('2') });
  });

  it('moves a cloud-only project\'s base checkout on Update base, as the GitSpace project is before any machine opens it', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Cloud-only base', 'https://github.com/acme/app.git');
    await authority.setProjectLifecycle((await authority.getProject())!.revision, 'cloud-only');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('2'));
      return commit('2');
    });
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'succeeded' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('2'), worktreeCommit: commit('2') });
  });

  it('moves the base checkout while a machine is attached to it; the machine follows like any cloud change', async () => {
    const { userId, client, project, artifacts, run } = await cloudProject('Attached base', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    const cache = RuntimeAttachmentSchema.parse({ ...identity, attachmentId: 'base-cache', machineId: 'desktop', generation: 1, role: 'cache', state: 'ready',
      checkout: { kind: 'shared', branch: 'main' }, capabilities: [], updatedAt: new Date().toISOString(), online: true });
    await runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', cache.attachmentId, JSON.stringify(cache), 'fixture');
    });
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('2'));
      return commit('2');
    });
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'succeeded' });
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('2'), worktreeCommit: commit('2') });
    expect(notices.mock.calls.map(call => call[1])).toEqual(['Base branch main updated to 2222222 from origin.']);
    expect(await space.runtimeAttachmentRecords(identity)).toMatchObject([{ attachmentId: 'base-cache', state: 'ready' }]);
  });

  it('restarts a workspace object on a newer release once nothing runs in it, never during a running step', async () => {
    const { userId, project } = await cloudProject('Release restart', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    // A fresh stub per call: one bound to a restarted instance stays broken.
    const space = () => env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    const instance = () => runInDurableObject(space(), (current: SpaceAuthorityDO) => current);
    await space().runtimeSnapshot(identity);
    expect(await space().restartForRelease(WORKER_VERSION ?? '')).toBe('current');

    const idle = await instance();
    expect(await space().restartForRelease('next-release')).toBe('restarting');
    await vi.waitFor(async () => expect(await instance()).not.toBe(idle));

    await space().runtimeSnapshot(identity);
    await runInDurableObject(space(), (_current, state) => { state.storage.sql.exec("INSERT INTO runtime_running(id,step,detail,started_at) VALUES('merge','sync merge','fixture',?)", Date.now()); });
    const busy = await instance();
    expect(await space().restartForRelease('next-release')).toBe('when-idle');
    expect(await instance()).toBe(busy);
    await runInDurableObject(space(), (_current, state) => { state.storage.sql.exec('DELETE FROM runtime_running'); });
    // The object's own 5 s check restarts it; its timer runs in workerd, out of reach of fake timers.
    await vi.waitFor(async () => expect(await instance()).not.toBe(busy), { timeout: 15_000, interval: 500 });
  }, 30_000);

  it('refuses to move a project copy holding commits the origin lacks', async () => {
    const { userId, client, project, artifacts, run } = await cloudProject('Diverged base', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    await space.runtimeRepositoryCheckpoint(identity);
    cloudHistory({ [commit('1')]: [], [commit('3')]: [] });
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('3'));
      return commit('3');
    });
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'failed', error: expect.stringContaining("Origin rewrote main: its head 3333333 does not build on the project's 1111111 (1 new on origin, 1 replaced, 0 only in GitSpace). GitSpace did not move it") });
    expect(artifacts.refs.get(`project-${project.id} refs/heads/main`)).toBe(commit('1'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('1') });
    expect(notices).not.toHaveBeenCalled();
  });

  it('updates the project copy but leaves a dirty base workspace for later, saying so', async () => {
    const { userId, client, project, artifacts, run } = await cloudProject('Busy base', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    const clean = await space.runtimeRepositoryCheckpoint(identity);
    const dirty = { ...clean, worktreeTree: commit('4'), worktreeCommit: commit('6') };
    await runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(dirty));
    });
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('2'));
      return commit('2');
    });
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const result = await run(client.project.updateBase({ projectId: project.id }));
    expect(result).toMatchObject({ state: 'failed', error: expect.stringContaining('Base branch main updated to 2222222 from origin. The base workspace was left for later') });
    expect(result.error).toContain('uncommitted changes');
    expect(artifacts.refs.get(`project-${project.id} refs/heads/main`)).toBe(commit('2'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toEqual(dirty);
    expect(notices.mock.calls.map(call => call[1])).toEqual([expect.stringContaining('The base workspace was left for later')]);
  });

  it('keeps a failed operation hidden once its retry succeeded, after the retry has aged out of the recent list', async () => {
    const { userId, client, project, artifacts, authority, run } = await cloudProject('Retried base', 'https://github.com/acme/app.git');
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    const clean = await space.runtimeRepositoryCheckpoint(identity);
    const setCheckpoint = (checkpoint: unknown) => runInDurableObject(space, (_instance, state) => {
      state.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(checkpoint));
    });
    await setCheckpoint({ ...clean, worktreeTree: commit('4'), worktreeCommit: commit('6') });
    cloudHistory({ [commit('1')]: [], [commit('2')]: [commit('1')] });
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, commit('2'));
      return commit('2');
    });
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const failed = await run(client.project.updateBase({ projectId: project.id }));
    expect(failed).toMatchObject({ state: 'failed' });
    await setCheckpoint(clean);
    expect(await run(client.project.operations.retry({ projectId: project.id, operationId: failed.id }))).toMatchObject({ state: 'succeeded' });
    const updateBases = async () => (await authority.visibleOperations()).filter(operation => operation.kind === 'project.updateBase').map(operation => operation.state);
    expect(await updateBases()).toEqual(['succeeded']);
    // An hour later the retry has left the recent list; the failure it replaced stays hidden.
    await runInDurableObject(authority, (_instance, state) => {
      state.storage.sql.exec("UPDATE operations SET updated_at=? WHERE state='succeeded'", new Date(Date.now() - 60 * 60_000).toISOString());
    });
    expect(await updateBases()).toEqual([]);
  });

  /** Origin rewrote main: the project's copy is at 2 (on 1), origin's main at 4 (3 on 1). */
  const REWRITTEN = { [commit('1')]: [], [commit('2')]: [commit('1')], [commit('3')]: [commit('1')], [commit('4')]: [commit('3')], [commit('5')]: [commit('1')] };

  /** A covered project whose copy of main and clean base checkout are at 2, with origin's head last recorded at 1 and
   * origin now at `origin.head` (4): 2 new on origin, 1 replaced, and 1 (2) only in GitSpace as GitSpace last saw origin. */
  async function rewrittenProject(name: string) {
    const fixture = await cloudProject(name, 'https://github.com/acme/app.git');
    const { userId, project, artifacts, authority } = fixture;
    artifacts.refs.set(`project-${project.id} refs/heads/main`, commit('2'));
    const identity = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id });
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('2') });
    coveredRepositories();
    cloudHistory(REWRITTEN);
    await authority.recordRemoteHeads([{ branch: 'main', head: commit('1') }]);
    const origin = { head: commit('4') };
    vi.spyOn(ArtifactsCodeStore.prototype, 'fetchOriginBranch').mockImplementation(async ({ repository }, _url, branch) => {
      artifacts.refs.set(`${repository} refs/gitspace/origin/heads/${branch}`, origin.head);
      return origin.head;
    });
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const main = () => artifacts.refs.get(`project-${project.id} refs/heads/main`);
    /** The refs keeping replaced heads, without the repository, and the commit each keeps. */
    const kept = () => [...artifacts.refs].flatMap(([key, value]): Array<[string, string]> => key.startsWith(`project-${project.id} refs/gitspace/replaced/main/`) ? [[key.slice(`project-${project.id} `.length), value]] : []);
    return { ...fixture, identity, space, origin, notices, main, kept };
  }

  it('records a rewrite of the base branch with its counts, refuses a reset from a head it no longer holds, resets a confirmed one keeping the replaced head, and restores it', async () => {
    const { client, project, authority, index, run, settle, ready, space, identity, notices, main, kept } = await rewrittenProject('Rewritten base');
    const feature = await ready(client.workspace.create({ projectId: project.id, name: 'Feature', branch: 'feature', sourceKind: 'base', sourceRef: '' }));
    // Update base finds the rewrite, records it with its counts for the project page and moves nothing.
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'failed', error: expect.stringContaining("Origin rewrote main: its head 4444444 does not build on the project's 2222222 (2 new on origin, 1 replaced, 1 only in GitSpace).") });
    const diverged = { branch: 'main', copy: commit('2'), origin: commit('4'), source: 'update', added: 2, replaced: 1, onlyInGitSpace: 1 };
    expect((await authority.getProject())?.rewrite?.diverged).toMatchObject(diverged);
    expect((await index.list()).find(entry => entry.id === project.id)?.rewrite?.diverged).toMatchObject(diverged);
    expect(main()).toBe(commit('2'));

    // A reset from a head other than the copy's is refused, naming the head it holds.
    expect(await client.project.resetBase({ projectId: project.id, to: 'origin', expected: commit('3') })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining("The project's main is at 2222222 now, not the 3333333 you saw") } } });
    expect(kept()).toEqual([]);

    // Confirmed from the head it holds: the replaced head is kept first, then main and the clean base checkout move.
    const reset = await client.project.resetBase({ projectId: project.id, to: 'origin', expected: commit('2') });
    if (reset.status === 'error') throw reset.error;
    expect(reset.value.machine).toBeNull();
    expect(await settle(reset.value.operation?.id ?? '')).toMatchObject({ state: 'succeeded' });
    const [first] = kept();
    expect(kept()).toEqual([[expect.stringMatching(/^refs\/gitspace\/replaced\/main\/\d+$/u), commit('2')]]);
    expect(main()).toBe(commit('4'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ branch: 'main', headCommit: commit('4'), worktreeCommit: commit('4') });
    expect(notices.mock.calls.at(-1)?.[1]).toBe(`Reset main to origin's rewritten history (main 2222222 → 4444444): 2 new on origin, 1 replaced, 0 only in GitSpace. The replaced head is kept as ${first?.[0]}; Restore previous main on the project page puts it back.`);
    expect((await authority.getProject())?.rewrite).toMatchObject({ diverged: null, grant: null, lastReset: { branch: 'main', from: commit('2'), to: commit('4'), kept: first?.[0], kind: 'confirmed', added: 2, replaced: 1, onlyInGitSpace: 0 } });

    // The workspace started from 2, which main no longer reaches: it reads "base rewritten", with the command that moves it.
    expect(await client.workspace.stackStatus({ workspaceId: feature.workspace.id })).toMatchObject({ status: 'ok', value: {
      parentId: null, baseRewritten: true, baseReset: { sourceCommit: commit('2'), head: commit('4') }, instruction: expect.stringContaining(`\`git rebase --onto ${commit('4')} ${commit('2')}\``),
    } });

    // Restore puts 2 back, keeping 4 under a new ref; the base checkout follows and the rewrite shows again.
    const restored = await client.project.resetBase({ projectId: project.id, to: 'previous', expected: commit('4') });
    if (restored.status === 'error') throw restored.error;
    expect(await settle(restored.value.operation?.id ?? '')).toMatchObject({ state: 'succeeded' });
    expect(main()).toBe(commit('2'));
    expect(kept().map(([, value]) => value).sort()).toEqual([commit('2'), commit('4')]);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('2') });
    expect((await authority.getProject())?.rewrite).toMatchObject({ lastReset: { kind: 'restore', from: commit('4'), to: commit('2') }, diverged: { copy: commit('2'), origin: commit('4') } });
    expect(notices.mock.calls.at(-1)?.[1]).toContain('Restored the main an earlier reset replaced (main 4444444 → 2222222)');
    expect(await client.workspace.stackStatus({ workspaceId: feature.workspace.id })).toMatchObject({ status: 'ok', value: { baseRewritten: false } });
  });

  it('resets on its own once the project follows rewrites: on Update base and on the check a force-push queues', async () => {
    const { client, project, authority, run, settle, origin, notices, main, kept } = await rewrittenProject('Followed base');
    expect(await client.project.remote.setFollowRewrites({ projectId: project.id, follow: true })).toMatchObject({ status: 'ok', value: { follow: true } });
    expect(await run(client.project.updateBase({ projectId: project.id }))).toMatchObject({ state: 'succeeded' });
    expect(main()).toBe(commit('4'));
    expect(kept().map(([, value]) => value)).toEqual([commit('2')]);
    expect((await authority.getProject())?.rewrite?.lastReset).toMatchObject({ kind: 'follow', from: commit('2'), to: commit('4') });
    expect(notices.mock.calls.at(-1)?.[1]).toContain("Followed origin's rewrite of main (main 2222222 → 4444444), as this project follows rewrites: 2 new on origin, 1 replaced, 1 only in GitSpace.");
    // Origin force-pushes main again; the check the push queues resets the copy as well.
    origin.head = commit('5');
    const queued = await queueBaseRewriteCheck(env, project.id, 'main', 'push');
    expect(await settle(queued?.id ?? '')).toMatchObject({ state: 'succeeded' });
    expect(main()).toBe(commit('5'));
    expect(kept().map(([, value]) => value).sort()).toEqual([commit('2'), commit('4')]);
    expect((await authority.getProject())?.rewrite?.lastReset).toMatchObject({ kind: 'follow', from: commit('4'), to: commit('5') });
  });

  it('accepts a reset a machine made for an origin only it reads: the confirmation is spent and the base checkout follows', async () => {
    const { userId, project, artifacts, authority, settle, space, identity, notices, main } = await rewrittenProject('Machine-reset base');
    await authority.updateBaseRewrite({ grant: { branch: 'main', expected: commit('2'), expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    // The machine kept 2 and reset main to origin's 4 in one push.
    const keptRef = 'refs/gitspace/replaced/main/1700000000000';
    artifacts.refs.set(`project-${project.id} ${keptRef}`, commit('2'));
    artifacts.refs.set(`project-${project.id} refs/heads/main`, commit('4'));
    const operation = await updateCloudProjectBase(env, userId, project.id, { baseBranch: 'main', previous: commit('2'), commit: commit('4'), reset: { kept: keptRef } });
    expect(await settle(operation.id)).toMatchObject({ state: 'succeeded' });
    expect(main()).toBe(commit('4'));
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: commit('4') });
    expect((await authority.getProject())?.rewrite).toMatchObject({ grant: null, lastReset: { kind: 'confirmed', from: commit('2'), to: commit('4'), kept: keptRef } });
    expect(notices.mock.calls.at(-1)?.[1]).toContain(`The replaced head is kept as ${keptRef}`);
  });

  it('auto-updates base when enabled and prompts the project agent to repair or explain on failure', async () => {
    const { client, project, authority, settle } = await rewrittenProject('Auto-updated base');
    const submitted = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSubmit').mockResolvedValue({ conversationId: 'root', accepted: true, deduplicated: false } as never);

    // Off by default: queueAutoBaseUpdate is a no-op.
    expect(await queueAutoBaseUpdate(env, project.id, 'main', 'push')).toBeNull();
    expect(submitted).not.toHaveBeenCalled();

    // Enable auto-update via RPC.
    expect(await client.project.remote.setAutoUpdateBase({ projectId: project.id, enabled: true })).toMatchObject({ status: 'ok', value: { enabled: true } });
    expect((await authority.getProject())?.rewrite?.autoUpdate).toBe(true);

    // Origin diverged while follow=false: the auto-update fails AND prompts the project agent to repair or explain.
    const queued = await queueAutoBaseUpdate(env, project.id, 'main', 'push');
    expect(queued).not.toBeNull();
    expect(await settle(queued?.id ?? '')).toMatchObject({ state: 'failed' });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(submitted.mock.calls[0]?.[0]).toMatchObject({
      projectId: project.id,
      workspaceId: project.id,
      requestId: `auto-update-base:${queued?.id}`,
      whenBusy: 'followUp',
      text: expect.stringContaining('Automatic Update base for branch `main` from origin failed (triggered by push'),
    });
    expect((submitted.mock.calls[0]?.[0] as { text: string }).text).toContain('repair it if you can safely do so');
  });

  it('does not fail or prompt the project agent when auto-update defers only because the base agent is busy', async () => {
    const { client, project, authority, settle } = await rewrittenProject('Auto-updated busy base');
    await authority.updateBaseRewrite({ follow: true });
    const submitted = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSubmit').mockResolvedValue({ conversationId: 'root', accepted: true, deduplicated: false } as never);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSetBaseBranch').mockRejectedValue(new Error('Stop the base workspace agent before moving it forward'));

    expect(await client.project.remote.setAutoUpdateBase({ projectId: project.id, enabled: true })).toMatchObject({ status: 'ok', value: { enabled: true } });
    const queued = await queueAutoBaseUpdate(env, project.id, 'main', 'push');
    expect(queued).not.toBeNull();
    expect(await settle(queued?.id ?? '')).toMatchObject({ state: 'succeeded' });
    expect(submitted).not.toHaveBeenCalled();
  });

  it('selectRunnableOperations enforces parallel cap, FIFO project barrier, same-workspace serialization, and symmetric stack exclusion', () => {
    const makeOp = (id: string, workspaceId: string | null, kind = 'workspace.create') => ({
      id, projectId: 'proj', workspaceId, kind, state: 'queued' as const, steps: [], error: null,
      summary: null, revision: 1, createdBy: 'account', createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z',
      dismissedAt: null, restack: null, stays: null,
    });
    const parents = new Map<string, string | null>([
      ['w1', null], ['w2', null], ['w3', null], ['w4', 'w1'], ['w5', null],
    ]);
    const op1 = makeOp('op1', 'w1');
    const op2 = makeOp('op2', 'w2');
    const op3 = makeOp('op3', 'w3', 'workspace.archive');
    const op4Stacked = makeOp('op4', 'w4');
    const op5Same = makeOp('op5', 'w1', 'workspace.archive');
    const op6Barrier = makeOp('op6', null, 'project.updateBase');
    const op7AfterBarrier = makeOp('op7', 'w5');

    // 1. Picks up to MAX_CONCURRENT (3) distinct independent workspace ops, skipping stacked w4 and same-ws w1.
    expect(MAX_CONCURRENT_WORKSPACE_OPERATIONS).toBe(3);
    const batch1 = selectRunnableOperations([op1, op4Stacked, op5Same, op2, op3, op6Barrier, op7AfterBarrier], new Map(), new Set(), parents, 3);
    expect(batch1.map(op => op.id)).toEqual(['op1', 'op2', 'op3']);

    // 2. Symmetric stack exclusion: if stacked child w4 is queued/running first, parent w1 cannot run concurrently.
    const childFirst = selectRunnableOperations([op4Stacked, op1, op2], new Map(), new Set(), parents, 3);
    expect(childFirst.map(op => op.id)).toEqual(['op4', 'op2']);

    // 3. Strict FIFO project barrier: while w1 is in flight, project barrier waits AND op7AfterBarrier cannot leapfrog it.
    const blockedByBarrier = selectRunnableOperations([op1, op6Barrier, op7AfterBarrier], new Map([['op1', op1]]), new Set(['op1']), parents, 3);
    expect(blockedByBarrier).toEqual([]);

    // 4. Once in-flight ops drain, project barrier runs solo.
    const barrierSolo = selectRunnableOperations([op6Barrier, op7AfterBarrier], new Map(), new Set(), parents, 3);
    expect(barrierSolo.map(op => op.id)).toEqual(['op6']);

    // 5. While project barrier is running, nothing else dispatches.
    expect(selectRunnableOperations([op6Barrier, op7AfterBarrier], new Map([['op6', op6Barrier]]), new Set(['op6']), parents, 3)).toEqual([]);
  });

  it('populates up to three independent workspaces concurrently inside one project alarm', async () => {
    const { client, project, artifacts, authority, settle } = await cloudProject('Parallel creates');
    const origCreateRepo = artifacts.createRepository.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    let arrived = 0;
    const allThreeInFlight = Promise.withResolvers<void>();
    artifacts.createRepository.mockImplementation(async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      arrived += 1;
      if (arrived === 3) allThreeInFlight.resolve();
      // Rendezvous: only releases once all 3 creates are simultaneously inside createWorkspaceRepository.
      await Promise.race([
        allThreeInFlight.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Expected 3 parallel creates, only saw ${arrived}`)), 5_000)),
      ]);
      try { return await origCreateRepo(input); }
      finally { active -= 1; }
    });

    const [r1, r2, r3] = await Promise.all([
      client.workspace.create({ projectId: project.id, name: 'Parallel 1', branch: 'feat/p1', phase: 'plan', sourceKind: 'base', sourceRef: '' }),
      client.workspace.create({ projectId: project.id, name: 'Parallel 2', branch: 'feat/p2', phase: 'plan', sourceKind: 'base', sourceRef: '' }),
      client.workspace.create({ projectId: project.id, name: 'Parallel 3', branch: 'feat/p3', phase: 'plan', sourceKind: 'base', sourceRef: '' }),
    ]);
    if (r1.status === 'error' || r2.status === 'error' || r3.status === 'error') throw new Error('Expected workspace creates to queue');

    const settled = await Promise.all([
      settle(r1.value.operation.id),
      settle(r2.value.operation.id),
      settle(r3.value.operation.id),
    ]);
    expect(peak).toBe(3);
    expect(settled.map(op => op.state)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    const activeNames = (await authority.listWorkspaces()).filter(w => w.kind === 'worktree' && w.lifecycle === 'active').map(w => w.name).sort();
    expect(activeNames).toEqual(['Parallel 1', 'Parallel 2', 'Parallel 3']);
  });

  it('self-heals a base checkpoint split-brain when checkpointRef holds an earlier clean main commit, but refuses a diverged checkpoint', async () => {
    const { userId, project, artifacts } = await cloudProject('Base checkpoint split-brain');
    const c1 = commit('1'), c2 = commit('2'), c3 = commit('3'), diverged = commit('d');
    cloudHistory({ [c1]: [], [c2]: [c1], [c3]: [c2], [diverged]: [c1] });
    const projectRepo = `project-${project.id}`;
    const baseRepo = `workspace-${project.id}`;
    const checkpointRef = `refs/gitspace/spaces/${project.id}/checkpoints`;
    artifacts.refs.set(`${projectRepo} refs/heads/main`, c1);
    artifacts.refs.set(`${baseRepo} refs/heads/main`, c1);

    // Open base workspace at c1 so DO SQLite persists runtime_code_snapshot = c1.
    const space = env.SPACE_AUTHORITY.getByName(`${userId}:${project.id}`);
    const identity = { projectId: project.id, workspaceId: project.id };
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: c1, worktreeCommit: c1 });

    // Simulate crash after an earlier base update pushed c2 to Artifacts checkpointRef before DO SQLite persisted it,
    // while origin/main has now advanced to c3.
    artifacts.refs.set(`${projectRepo} refs/heads/main`, c3);
    artifacts.refs.set(`${baseRepo} refs/heads/main`, c2);
    artifacts.refs.set(`${baseRepo} ${checkpointRef}`, c2);

    await space.runtimeSetBaseBranch(identity, project.revision, 'main');
    expect(artifacts.refs.get(`${baseRepo} refs/heads/main`)).toBe(c3);
    expect(artifacts.refs.get(`${baseRepo} ${checkpointRef}`)).toBe(c3);
    expect(await space.runtimeRepositoryCheckpoint(identity)).toMatchObject({ headCommit: c3, worktreeCommit: c3 });

    // Now simulate a genuine concurrent diverged commit on checkpointRef — Update base MUST refuse without clobbering it.
    const c4 = commit('4');
    cloudHistory({ [c1]: [], [c2]: [c1], [c3]: [c2], [c4]: [c3], [diverged]: [c1] });
    artifacts.refs.set(`${projectRepo} refs/heads/main`, c4);
    artifacts.refs.set(`${baseRepo} ${checkpointRef}`, diverged);
    await runInDurableObject(space, async instance => {
      await expect(instance.runtimeSetBaseBranch(identity, project.revision, 'main')).rejects.toThrow(/lacks, so it was not moved/);
    });
    expect(artifacts.refs.get(`${baseRepo} ${checkpointRef}`)).toBe(diverged);
  });

  it('fails workspace creation instead of activating when refs/heads/<branch> does not settle in Artifacts', async () => {
    const { client, project, artifacts, authority, settle } = await cloudProject('Unsettled branch ref');
    // Simulate setBranch returning without publishing refs/heads/<branch>.
    artifacts.setBranch.mockImplementation(async () => {});

    const queued = await client.workspace.create({ projectId: project.id, name: 'PR 298', branch: 'parth/pde-11976', phase: 'review', sourceKind: 'base', sourceRef: '' });
    if (queued.status === 'error') throw queued.error;
    const op = await settle(queued.value.operation.id);
    expect(op.state).toBe('failed');
    expect(op.error).toContain('did not settle');
    const ws = await authority.getWorkspace(queued.value.workspace.id);
    expect(ws?.lifecycle).toBe('failed');
  });
});

it('in a team, whoever makes, clones or restores a workspace attaches a machine to it, their own computer or the team’s', async () => {
  const { client, project, index, run, ready } = await cloudProject('Attach in a team');
  await actAs('theo-browser', 'p-theo', 'member');
  await listComputers(['team-mac']);
  await listComputers(['maya-laptop'], env.ACCOUNT_ID);
  const attached = async (workspaceId: string) => {
    const answers = await Promise.all(['team-mac', 'maya-laptop'].map(machineId => client.runtime.attachment.cache.request({ ...RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId }), machineId: RuntimeMachineIdSchema.parse(machineId) })));
    return answers.map(answer => answer.status === 'ok' ? answer.value.attachment.machineId : String(answer.error));
  };
  const made = (await ready(client.workspace.create({ projectId: project.id, name: 'Rye menu', branch: 'rye-menu', phase: 'plan', sourceKind: 'base', sourceRef: '' }))).workspace.id;
  expect(await attached(made)).toEqual(['team-mac', 'maya-laptop']);
  const clone = (await ready(client.workspace.create({ projectId: project.id, name: 'Rye menu 2', branch: 'rye-menu-2', phase: 'plan', sourceKind: 'workspace', sourceRef: made }))).workspace.id;
  expect(await attached(clone)).toEqual(['team-mac', 'maya-laptop']);
  expect(await run(client.workspace.archive({ projectId: project.id, spaceId: made, expectedGeneration: 0 }))).toMatchObject({ state: 'succeeded' });
  expect(await run(client.workspace.restore({ spaceId: made, expectedGeneration: 0 }))).toMatchObject({ state: 'succeeded' });
  expect((await index.workspaceHandle(made, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders.map(holder => holder.principalId)).toEqual([env.ACCOUNT_ID]);
  expect(await attached(made)).toEqual(['team-mac', 'maya-laptop']);
});
