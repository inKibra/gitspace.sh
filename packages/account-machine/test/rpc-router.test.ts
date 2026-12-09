import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gitspaceContract, terminalStreamResource, type ProjectCopyOperation } from '@gitspace/protocol/rpc-contract';
import { createBrowserClient, fetchTransport } from 'result-rpc/client';
import { closeDaemonClients, daemonClientForProject } from '@gitspace/supervisor';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { createGitSpaceRpcHandler } from '../src/rpc-router.js';
import { createSignedRpcHandler } from '../src/signed-rpc.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createSignedRpcFetch, type VerifiedDevice } from '@gitspace/protocol';
import { ProjectCopies, readProjectOriginBranches } from '../src/project-lifecycle.js';

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...Bun.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

// Cloud authorities own repository, lifecycle, Inspector, and session regressions.
// This router only owns explicitly addressed machine tools.
test('refuses a launch addressed to another machine before running the builder', async () => {
  let builds = 0;
  const rpc = createGitSpaceRpcHandler({
    machineId: 'machine-a', terminals: new WorkspaceHubTerminalCoordinator('machine-a', { path: () => null, rootFiles: () => null, projectId: () => null, list: () => [], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null }),
    deployment: { launch: () => { builds++; throw new Error('Build source unavailable'); } },
  });
  const client = createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({
    url: 'https://machine.test/rpc', fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => rpc.handler(new Request(input, init)), { preconnect: fetch.preconnect }),
  }) });
  expect(await client.deployment.launch({ source: { kind: 'workspace', workspaceId: 'space' }, machineId: 'machine-b', targets: ['worker'] })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('machine-b') } } });
  expect(builds).toBe(0);
  expect(await client.deployment.launch({ source: { kind: 'workspace', workspaceId: 'space' }, machineId: 'machine-a', targets: ['worker'] })).toMatchObject({ status: 'error', error: { data: { message: 'Build source unavailable' } } });
  expect(builds).toBe(1);
  expect(await client.settings.get({})).toMatchObject({ status: 'error' });
  expect(builds).toBe(1);
});

test('starts a project copy on the machine it was sent to and answers at once, then reports how it ended', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-project-copy-'));
  try {
    const origin = join(root, 'origin');
    git(root, 'init', '-q', '-b', 'trunk', origin);
    writeFileSync(join(origin, 'README.md'), 'widgets\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-qm', 'first');
    const head = git(origin, 'rev-parse', 'HEAD');
    const blank = join(root, 'blank');
    git(root, 'init', '-q', '--bare', blank);
    // The account's origins, and the local repositories this machine's git identity reaches them as.
    const origins: Record<string, string> = { widgets: 'https://github.com/acme-labs/widgets.git', blank: 'https://github.com/acme-labs/blank.git' };
    const reached: Record<string, string> = { 'https://github.com/acme-labs/widgets.git': origin, 'https://github.com/acme-labs/blank.git': blank };
    const published: Array<{ repository: string; ref: string; commit: string }> = [];
    // Publishing waits until the test lets it finish.
    const publishing = Promise.withResolvers<void>();
    const copies = new ProjectCopies({
      project: async id => ({ repositoryReference: origins[id] ?? null, baseBranch: 'HEAD' }),
      root, checkouts: () => [],
      gitEnvironment: url => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${reached[url]}.insteadOf`, GIT_CONFIG_VALUE_0: url }),
      projectRepository: {
        async readRef() { return null; },
        async clearStaging() { return 0; },
        async publishRef(input) { await publishing.promise; published.push({ repository: input.binding.repository, ref: input.ref, commit: input.commit }); },
        async advanceRef() { throw new Error('An empty project repository is never advanced'); },
        async resetRef() { throw new Error('An empty project repository is never reset'); },
      },
      updateBase: async () => { throw new Error('Only copies are asked for here'); },
    });
    const rpc = createGitSpaceRpcHandler({
      machineId: 'machine-a', terminals: new WorkspaceHubTerminalCoordinator('machine-a', { path: () => null, rootFiles: () => null, projectId: () => null, list: () => [], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null }),
      projects: {
        seed: projectId => copies.start(projectId),
        seedOperation: (projectId, operationId) => copies.read(projectId, operationId),
        originBranches: async () => { throw new Error('Only copies are asked for here'); },
      },
    });
    const client = createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({
      url: 'https://machine.test/rpc', fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => rpc.handler(new Request(input, init)), { preconnect: fetch.preconnect }),
    }) });
    /** The copy as the machine reports it, once `until` holds. */
    const follow = async (projectId: string, operationId: string, until: (copy: ProjectCopyOperation) => boolean): Promise<ProjectCopyOperation> => {
      for (;;) {
        const read = await client.project.seedOperation({ projectId, machineId: 'machine-a', operationId });
        if (read.status === 'error') throw read.error;
        if (until(read.value)) return read.value;
        // The copy runs real git in the background; callers follow it by reading it.
        await Bun.sleep(10);
      }
    };
    expect(await client.project.seed({ projectId: 'widgets', machineId: 'machine-b' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('machine-b') } } });
    const started = await client.project.seed({ projectId: 'widgets', machineId: 'machine-a' });
    if (started.status === 'error') throw started.error;
    expect(started.value).toMatchObject({ projectId: 'widgets', state: 'running', commit: null, error: null });
    const { operationId } = started.value;
    expect(await follow('widgets', operationId, copy => copy.phase === 'publishing')).toMatchObject({ state: 'running', baseBranch: 'trunk' });
    // A second copy while one runs is the same copy.
    expect(await client.project.seed({ projectId: 'widgets', machineId: 'machine-a' })).toMatchObject({ status: 'ok', value: { operationId, state: 'running' } });
    expect(published).toEqual([]);
    publishing.resolve();
    expect(await follow('widgets', operationId, copy => copy.state !== 'running')).toMatchObject({ state: 'moved', phase: null, baseBranch: 'trunk', previous: null, commit: head, error: null });
    expect(published).toEqual([{ repository: 'project-widgets', ref: 'refs/heads/trunk', commit: head }]);
    expect(await client.project.seedOperation({ projectId: 'widgets', machineId: 'machine-a', operationId: 'another' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('holds no copy another') } } });
    // A repository with nothing in it has nothing to copy, and says so.
    const blankCopy = await client.project.seed({ projectId: 'blank', machineId: 'machine-a' });
    if (blankCopy.status === 'error') throw blankCopy.error;
    expect(await follow('blank', blankCopy.value.operationId, copy => copy.state !== 'running')).toMatchObject({ state: 'failed', error: 'https://github.com/acme-labs/blank.git has no commits for GitSpace to copy yet: push a first commit to it, then copy again' });
    expect(published).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reads the named branches of a project origin with the machine git identity, only on the machine it was sent to', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-project-branches-'));
  try {
    const origin = join(root, 'origin');
    git(root, 'init', '-q', '-b', 'trunk', origin);
    writeFileSync(join(origin, 'README.md'), 'widgets\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-qm', 'first');
    const trunk = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'checkout', '-qb', 'feature/sparkle');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'sparkle');
    const feature = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'tag', 'v1');
    // Branches nobody named, one ending in a named branch's whole name.
    git(origin, 'branch', 'release/trunk');
    git(origin, 'branch', 'unrelated');
    const url = 'https://github.com/acme-labs/widgets.git';
    const project = { project: async (id: string) => id === 'widgets' ? { repositoryReference: url, baseBranch: 'trunk' } : null, gitEnvironment: () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`, GIT_CONFIG_VALUE_0: url }) };
    const rpc = createGitSpaceRpcHandler({
      machineId: 'machine-a', terminals: new WorkspaceHubTerminalCoordinator('machine-a', { path: () => null, rootFiles: () => null, projectId: () => null, list: () => [], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null }),
      projects: {
        seed: async () => { throw new Error('Only origin reads are asked for here'); },
        seedOperation: async () => { throw new Error('Only origin reads are asked for here'); },
        originBranches: (projectId, branches) => readProjectOriginBranches(project, projectId, branches),
      },
    });
    const client = createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({
      url: 'https://machine.test/rpc', fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => rpc.handler(new Request(input, init)), { preconnect: fetch.preconnect }),
    }) });
    expect(await client.project.remote.branches({ projectId: 'widgets', machineId: 'machine-b', branches: ['trunk'] })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('machine-b') } } });
    const read = await client.project.remote.branches({ projectId: 'widgets', machineId: 'machine-a', branches: ['trunk', 'feature/sparkle', 'v1', 'gone'] });
    if (read.status === 'error') throw read.error;
    expect([...read.value].sort((a, b) => a.branch.localeCompare(b.branch))).toEqual([{ branch: 'feature/sparkle', commit: feature }, { branch: 'trunk', commit: trunk }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runs a shell in an explicit ready cache without a held workspace and fences other machines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-rpc-cache-'));
  const checkout = join(root, 'workspace');
  mkdirSync(checkout);
  let announced = Promise.withResolvers<void>();
  const terminals = new WorkspaceHubTerminalCoordinator('machine-a', {
    path: spaceId => spaceId === 'workspace-a' ? checkout : null,
    rootFiles: spaceId => spaceId === 'workspace-a' ? checkout : null,
    projectId: spaceId => spaceId === 'workspace-a' ? 'project-a' : null,
    list: () => ['workspace-a'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  }, undefined, () => {
    announced.resolve();
    announced = Promise.withResolvers<void>();
  });
  const rpc = createGitSpaceRpcHandler({ machineId: 'machine-a', terminals });
  const client = createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({
    url: 'https://machine.test/rpc', fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => rpc.handler(new Request(input, init)), { preconnect: fetch.preconnect }),
  }) });
  try {
    expect(await client.terminals.create({ spaceId: 'workspace-a', machineId: 'machine-b' })).toMatchObject({ status: 'error' });
    const created = await client.terminals.create({ spaceId: 'workspace-a', machineId: 'machine-a' });
    if (created.status === 'error') throw created.error;
    expect(created.value).toMatchObject({ kind: 'user', cwd: checkout, machineId: 'machine-a' });
    const target = { spaceId: 'workspace-a', machineId: 'machine-a', name: created.value.name };
    expect(await client.terminals.send({ ...target, machineId: 'machine-b', data: 'exit\r' })).toMatchObject({ status: 'error' });
    expect(await client.terminals.send({ ...target, data: "printf '%s%s\\n' rpc- cache-output\r" })).toMatchObject({ status: 'ok' });
    // Each read returns the events after its cursor; a notice prompts the next read.
    const follow = async (after: number | null): Promise<void> => {
      const noticed = announced.promise;
      const read = await client.terminals.events({ ...target, after });
      if (read.status === 'error') throw read.error;
      if (read.value.some((event) => event.type !== 'resync' && event.value.output?.data.includes('rpc-cache-output'))) return;
      await noticed;
      return follow(read.value.at(-1)?.cursor ?? after);
    };
    await follow(null);
    terminals.unwatched(terminalStreamResource('workspace-a', 'machine-a', target.name), Number.MAX_SAFE_INTEGER);
    const output = await client.terminals.read({ ...target, cursor: null });
    expect(output).toMatchObject({ status: 'ok', value: { data: expect.stringContaining('rpc-cache-output') } });
    expect(await client.terminals.stop({ ...target, machineId: 'machine-b' })).toMatchObject({ status: 'error' });
    expect(await client.terminals.stop(target)).toMatchObject({ status: 'ok' });
    await expect(terminals.runLifecyclePlan('workspace-a', 'workspace/materialize', [], {}, {
      directory: join(root, 'detached-recovery'), interactive: true,
    })).rejects.toThrow('detached recovery checkout');

    const started = Promise.withResolvers<void>();
    const execution = terminals.runLifecyclePlan('workspace-a', 'workspace/materialize', [{
      id: 'authenticate', kind: 'script', command: '/approved/authenticate.sh', content: "printf 'private-auth-prompt'; IFS= read -r answer",
    }], { PATH: process.env.PATH ?? '' }, { directory: checkout, interactive: true, runId: 'protected-rpc', onStarted: async () => started.resolve() });
    await Promise.race([started.promise, execution.then(() => { throw new Error('Lifecycle exited before terminal attachment'); })]);
    const protectedTarget = { ...target, name: 'life-protected-rpc' };
    try {
      // Only a browser session reads protected output; the machine never attaches for anyone else.
      expect(await client.terminals.live({ ...protectedTarget, after: null })).toMatchObject({ status: 'error' });
      expect(await client.terminals.send({ ...protectedTarget, data: 'unauthorized\\n' })).toMatchObject({ status: 'error' });
      expect(await client.terminals.stop(protectedTarget)).toMatchObject({ status: 'error' });
      const metadata = await client.terminals.read({ ...protectedTarget, cursor: null });
      expect(metadata).toMatchObject({ status: 'ok' });
      if (metadata.status === 'error') throw metadata.error;
      expect(metadata.value.data).not.toContain('private-auth-prompt');
    } finally {
      await terminals.cancelLifecycleRun('workspace-a', protectedTarget.name, checkout);
      await execution;
    }
  } finally {
    const daemon = await daemonClientForProject(checkout);
    await daemon.request({ op: 'shutdown' });
    await closeDaemonClients();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test('starts a person\'s shell with the device that signed for it, so git in it pushes as that device\'s person', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-rpc-device-'));
  const checkout = join(root, 'workspace');
  mkdirSync(checkout);
  const devices: Array<string | null> = [];
  class RecordingTerminals extends WorkspaceHubTerminalCoordinator {
    override async createShell(spaceId: string, deviceId: string | null) {
      devices.push(deviceId);
      return super.createShell(spaceId, deviceId);
    }
  }
  const terminals = new RecordingTerminals('machine-a', {
    path: spaceId => spaceId === 'workspace-a' ? checkout : null,
    rootFiles: spaceId => spaceId === 'workspace-a' ? checkout : null,
    projectId: spaceId => spaceId === 'workspace-a' ? 'project-a' : null,
    list: () => ['workspace-a'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  });
  const rpc = createGitSpaceRpcHandler({ machineId: 'machine-a', terminals });
  const key = ed25519.utils.randomSecretKey();
  const deviceId = crypto.randomUUID();
  const signed = createSignedRpcHandler({
    handler: rpc.handler,
    lookupDevice: async () => ({ deviceId, kind: 'browser', label: 'Ada’s browser', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: rpc.procedureKind,
    workspaceProject: () => 'project-a',
  });
  const client = createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({
    url: 'https://machine.test/rpc',
    fetch: createSignedRpcFetch({ deviceId, signingPrivateKey: key, fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => signed(new Request(input, init)), { preconnect: fetch.preconnect }) }),
  }) });
  try {
    const created = await client.terminals.create({ spaceId: 'workspace-a', machineId: 'machine-a' });
    if (created.status === 'error') throw created.error;
    expect(devices).toEqual([deviceId]);
    const described = await (await daemonClientForProject(checkout)).request({ op: 'describe', name: created.value.name });
    if (described.op !== 'describe') throw new Error('Expected Hub describe response');
    expect(described.spec.envNames).toContain('GITSPACE_GIT_PERSON');
  } finally {
    await (await daemonClientForProject(checkout)).request({ op: 'shutdown' }).catch(() => undefined);
    await closeDaemonClients();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
