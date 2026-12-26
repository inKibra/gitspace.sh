import { testGateway } from './gateway-support.js';
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { checkpointRepositories, ExecutorJournal } from '@gitspace/runtime-machine';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { ArtifactsGitRemote, repositoryBindingOf } from '../src/artifacts-git-remote.js';
import type { GitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { createMachineExecutor } from '../src/runtime-executor.js';
import { ManualWorktreeClock } from './git-worktree-clock.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
}

const REMOTE = 'https://cloud.invalid/project.git';
const TWO: WorkspaceRepository[] = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];

/** Attaches a checkout of one repository, edits it, and returns what the machine sent: the Artifacts repository of each
 * fetch and publication and the `repoId` of each snapshot commit, with the keys of its snapshot journal. */
async function editAndSync() {
  const root = await mkdtemp(join(tmpdir(), 'runtime-repositories-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'cloud');
  await mkdir(repository, { recursive: true });
  await git(repository, 'init', '-b', 'main');
  await git(repository, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  await writeFile(join(repository, 'tracked.txt'), 'head\n');
  await git(repository, 'add', '.');
  await git(repository, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', 'commit', '-m', 'head');
  const head = await git(repository, 'rev-parse', 'HEAD');
  const tree = await git(repository, 'rev-parse', 'HEAD^{tree}');
  const checkpoint: GitIntermediateCheckpoint = { checkpointRef: 'refs/gitspace/spaces/workspace/checkpoints', branch: 'main', headCommit: head, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: tree, worktreeTree: tree };
  const checkout = join(root, 'spaces', 'project', 'workspace');
  await git(root, 'clone', '--quiet', repository, checkout);
  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 6, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: ['read', 'write', 'edit', 'checkpoint'], updatedAt: new Date().toISOString(), failure: null });
  const bindings: string[] = [];
  const commits: Array<string | undefined> = [];
  const committed = Promise.withResolvers<void>();
  let edited: ((path: string) => Promise<void>) | undefined;
  class LocalCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source: { ref: 'refs/heads/main', commit: head, requiresFiltersOrSubmodules: false, remote: REMOTE, origin: null }, checkpoint }] });
      if (operation === 'runtime.attachment.ready') {
        attachment = { ...attachment, state: 'ready' };
        return schema.parse({ attachment });
      }
      if (operation === 'runtime.heartbeat' || operation === 'runtime.attachment.cache.request') return schema.parse({ attachment });
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: [] });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint(input: Parameters<ArtifactsGitRemote['publishCheckpoint']>[0]) { bindings.push(input.binding.repository); }
    override async fetchCheckpoint(input: Parameters<ArtifactsGitRemote['fetchCheckpoint']>[0]) { bindings.push(input.binding.repository); }
  }
  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  const clock = new ManualWorktreeClock();
  const runtime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    cloud: new LocalCloud({ baseUrl: 'https://repositories.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }), prepareAttachment: async () => {}, lifecycleRetired: async () => false,
    commitSnapshot: async (_local, candidate, _previous, _signal, repoId) => {
      commits.push(repoId);
      committed.resolve();
      return candidate;
    },
    submoduleEnvironments: async () => [],
    checkpointClock: clock, checkpointEvents: (_root, changed) => { edited = changed; return () => {}; },
  });
  cleanups.unshift(() => runtime.close());
  await clock.until(runtime.sync(), 20_000);
  expect(attachment.state).toBe('ready');
  if (!edited) throw new Error('The checkout is not followed');
  await writeFile(join(checkout, 'tracked.txt'), 'edited on the machine\n');
  await edited('tracked.txt');
  await clock.until(committed.promise, 10_000);
  const database = new Database(join(root, 'runtime', 'executor', 'snapshots.sqlite'), { readonly: true });
  const keys = database.query('SELECT attachment FROM snapshots').all().map(row => z.object({ attachment: z.string() }).parse(row).attachment);
  database.close();
  return { bindings, commits, keys };
}

test('a checkout of one repository keeps its journal key and Artifacts repository, and commits without a repoId', async () => {
  const { bindings, commits, keys } = await editAndSync();
  expect(keys).toEqual(['attachment:6']);
  expect(new Set(bindings)).toEqual(new Set(['workspace-workspace']));
  expect(commits).toEqual([undefined]);
}, 30_000);

test('a checkout of two repositories names workspace-<id> for the first and repo-<digest> for the second', () => {
  const local = { attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 6, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString(), failure: null }), rootPath: '/spaces/workspace', executionSecret: 'secret', prerequisitesComplete: true, repositories: TWO };
  const named = checkpointRepositories(local).map(({ repo, root }) => ({ repoId: repo.repoId, root, repository: repositoryBindingOf(local, repo).repository }));
  expect(named).toEqual([
    { repoId: 'origin', root: '/spaces/workspace/app', repository: 'workspace-workspace' },
    { repoId: 'lib', root: '/spaces/workspace/lib', repository: expect.stringMatching(/^repo-[0-9a-f]{32}$/u) },
  ]);
});

test('a repository whose publication fails leaves another repository of the checkout syncing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-repositories-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // The checkout of `app` and `lib` is journaled as synced, each repository at its own commit.
  const checkout = join(root, 'spaces', 'project', 'workspace');
  const synced: GitIntermediateCheckpoint[] = [];
  for (const [folder, file] of [['app', 'tracked.txt'], ['lib', 'util.txt']] as const) {
    const repository = join(checkout, folder);
    await mkdir(repository, { recursive: true });
    await git(repository, 'init', '-b', 'main');
    await writeFile(join(repository, file), `${folder}\n`);
    await git(repository, 'add', '.');
    await git(repository, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', 'commit', '-m', 'head');
    const head = await git(repository, 'rev-parse', 'HEAD');
    const tree = await git(repository, 'rev-parse', 'HEAD^{tree}');
    synced.push({ checkpointRef: `refs/gitspace/spaces/workspace/checkpoints/${folder}`, branch: 'main', headCommit: head, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: tree, worktreeTree: tree });
  }
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 6, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['read', 'write', 'edit', 'checkpoint'], updatedAt: new Date().toISOString(), failure: null });
  const directory = join(root, 'runtime', 'executor');
  await mkdir(directory, { recursive: true });
  const journal = new ExecutorJournal(join(directory, 'attempts.sqlite'));
  journal.installAttachment({ attachment, rootPath: checkout, executionSecret: 'secret', prerequisitesComplete: true, repositories: TWO });
  const seeded = new Database(join(directory, 'snapshots.sqlite'));
  seeded.exec('CREATE TABLE snapshots (attachment TEXT PRIMARY KEY, revision INTEGER NOT NULL, pending TEXT, committed TEXT)');
  for (const [key, checkpoint] of [['attachment:6', synced[0]], ['attachment:6:"lib"', synced[1]]] as const) seeded.query('INSERT INTO snapshots (attachment, revision, committed) VALUES (?, 1, ?)').run(key, JSON.stringify(checkpoint));
  seeded.close();
  const commits: Array<string | undefined> = [];
  class LocalCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      // The machine-wide read leaves the workspace to its own read, so the journaled checkout is not released.
      if (operation === 'runtime.assignments') return schema.parse(payload.workspace ? { assignments: [{ grant: { attachment, executionSecret: 'secret' }, source: null, checkpoint: synced[0] }] } : { assignments: [], unavailable: ['workspace'] });
      if (operation === 'runtime.heartbeat') return schema.parse({ attachment });
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: [] });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint() {}
    override async fetchCheckpoint() {}
  }
  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  const clock = new ManualWorktreeClock();
  const runtime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    cloud: new LocalCloud({ baseUrl: 'https://repositories.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }), prepareAttachment: async () => {}, lifecycleRetired: async () => false,
    commitSnapshot: async (_local, candidate, _previous, _signal, repoId) => {
      if (repoId === undefined) throw new Error('The cloud refused the first repository');
      commits.push(repoId);
      return candidate;
    },
    submoduleEnvironments: async () => [],
    checkpointClock: clock, checkpointEvents: () => () => {},
  });
  cleanups.unshift(() => runtime.close());
  await clock.until(runtime.sync(), 20_000);

  // Both repositories change; the first one's publication fails, and `lib`'s is sent all the same.
  await writeFile(join(checkout, 'app', 'tracked.txt'), 'edited on the machine\n');
  await writeFile(join(checkout, 'lib', 'util.txt'), 'lib edited on the machine\n');
  await clock.until(runtime.refreshWorkspace('workspace').catch(() => undefined), 20_000);
  expect(commits).toEqual(['lib']);
  // The failure is counted against the first repository only.
  const database = new Database(join(directory, 'snapshots.sqlite'), { readonly: true });
  const failures = database.query('SELECT attachment, failures FROM sync_failures').all().map(row => z.object({ attachment: z.string(), failures: z.number() }).parse(row));
  database.close();
  expect(failures).toEqual([{ attachment: 'attachment:6', failures: 1 }]);
  // `lib` syncing says nothing of the first repository, which is still out of step.
  const failing = () => runtime.journal.attachment('attachment')?.attachment.failure;
  const since = failing()?.since;
  const syncNow = async (args: Record<string, string>) => {
    const id = crypto.randomUUID();
    const dispatch = RuntimeToolDispatchSchema.parse({ version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 6, conversationId: 'main', conversationKind: 'main', taskId: id, requestId: id, attemptId: id, tool: 'sync_machine', args: { op: 'capture', ...args }, replay: 'unsafe', deadlineAt: new Date(Date.now() + 60_000).toISOString() });
    return clock.until(runtime.executor.execute(dispatch, new AbortController().signal), 20_000);
  };
  expect((await syncNow({ repo: 'lib' })).status).toBe('completed');
  expect(failing()).toMatchObject({ operation: 'publish', message: 'The cloud refused the first repository', since });
  // Sync now with no repository named takes every one: `lib`'s next edit goes out, and the first's refusal is the answer.
  await writeFile(join(checkout, 'lib', 'util.txt'), 'lib edited again\n');
  expect(await syncNow({})).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('The cloud refused the first repository') } });
  expect(commits).toEqual(['lib', 'lib']);
}, 40_000);

test('a checkout of two repositories admits each at its own cloud checkpoint, and retiring it removes both folders and their journal rows, and nothing from a person\'s own trash', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-repositories-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'spaces', 'project', 'workspace');
  const checkpoints: GitIntermediateCheckpoint[] = [];
  for (const folder of ['app', 'lib']) {
    const repository = join(checkout, folder);
    await mkdir(repository, { recursive: true });
    await git(repository, 'init', '-b', 'main');
    await writeFile(join(repository, 'tracked.txt'), `${folder}\n`);
    await git(repository, 'add', '.');
    await git(repository, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', 'commit', '-m', 'head');
    const head = await git(repository, 'rev-parse', 'HEAD');
    const tree = await git(repository, 'rev-parse', 'HEAD^{tree}');
    checkpoints.push({ checkpointRef: `refs/gitspace/spaces/workspace/checkpoints/${folder}`, branch: 'main', headCommit: head, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: tree, worktreeTree: tree });
  }
  const [app, lib] = checkpoints;
  if (!app || !lib) throw new Error('Both repositories need a checkpoint');
  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 6, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: ['read', 'write', 'edit', 'checkpoint'], updatedAt: new Date().toISOString(), failure: null });
  const checkoutOf = (repoId: string, checkpoint: GitIntermediateCheckpoint) => ({ repoId, ref: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit, requiresFiltersOrSubmodules: false, remote: `${REMOTE}/${repoId}`, origin: null, checkpoint });
  const { repoId: _first, ...first } = checkoutOf('origin', app);
  const source = { ...first, repositories: TWO, checkouts: [checkoutOf('origin', app), checkoutOf('lib', lib)] };
  const retired = Promise.withResolvers<void>();
  let releasing = false;
  class LocalCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source, checkpoint: app }] });
      if (operation === 'runtime.attachment.ready') {
        attachment = { ...attachment, state: 'ready' };
        return schema.parse({ attachment });
      }
      if (operation === 'runtime.heartbeat') return schema.parse({ attachment });
      if (operation === 'runtime.checkouts.retired') {
        if (!releasing) return schema.parse({ retired: [] });
        retired.resolve();
        return schema.parse({ retired: ['workspace'] });
      }
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint() {}
    override async fetchCheckpoint() {}
  }
  // Beside the checkouts' folder, as a Mac's own Trash is when that folder is in the home folder.
  await mkdir(join(root, '.trash'));
  await writeFile(join(root, '.trash', 'holiday.jpg'), 'a person\'s own');
  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  const clock = new ManualWorktreeClock();
  const runtime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    cloud: new LocalCloud({ baseUrl: 'https://repositories.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }), prepareAttachment: async () => {}, lifecycleRetired: async () => false,
    commitSnapshot: async (_local, candidate) => candidate,
    submoduleEnvironments: async () => [],
    checkpointClock: clock, checkpointEvents: () => () => {},
  });
  cleanups.unshift(() => runtime.close());
  await clock.until(runtime.sync(), 20_000);
  expect(attachment.state).toBe('ready');
  const rows = () => {
    const database = new Database(join(root, 'runtime', 'executor', 'snapshots.sqlite'), { readonly: true });
    const read = database.query('SELECT attachment, committed FROM snapshots ORDER BY attachment').all().map(row => z.object({ attachment: z.string(), committed: z.string().nullable() }).parse(row));
    database.close();
    return read;
  };
  // Each repository's durable base is its own cloud checkpoint.
  expect(rows().map(row => [row.attachment, row.committed === null ? null : JSON.parse(row.committed).worktreeCommit])).toEqual([['attachment:6', app.worktreeCommit], ['attachment:6:"lib"', lib.worktreeCommit]]);

  // The cloud releases the checkout and its workspace is archived: both repositories' folders go.
  attachment = { ...attachment, state: 'detached' };
  releasing = true;
  await clock.until(runtime.sync(), 20_000);
  await clock.until(retired.promise, 20_000);
  // The removal runs after the retired-checkouts answer, with nothing the test can await: wait for its effect.
  for (let attempt = 0; attempt < 200 && existsSync(checkout); attempt++) await Bun.sleep(25);
  expect(existsSync(join(checkout, 'app'))).toBe(false);
  expect(existsSync(join(checkout, 'lib'))).toBe(false);
  for (let attempt = 0; attempt < 200 && runtime.journal.attachments().length; attempt++) await Bun.sleep(25);
  expect(runtime.journal.attachments()).toEqual([]);
  expect(rows()).toEqual([]);
  expect(existsSync(join(root, 'runtime', 'trash'))).toBe(true);
  expect(existsSync(join(root, '.trash', 'holiday.jpg'))).toBe(true);
}, 40_000);

/** Attaches a checkout whose repository declares `workspace/dematerialize` scripts, then releases it and archives its
 * workspace. Resolves whether the checkout was removed, once the machine asked whether its lifecycle is retired. */
async function retireDeclaringDematerialize(lifecycleRetired: boolean): Promise<boolean> {
  const root = await mkdtemp(join(tmpdir(), 'runtime-dematerialize-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'spaces', 'project', 'workspace');
  await mkdir(join(checkout, '.gitspace', 'lifecycle', 'workspace', 'dematerialize'), { recursive: true });
  await git(checkout, 'init', '-b', 'main');
  await writeFile(join(checkout, '.gitspace', 'lifecycle', 'workspace', 'dematerialize', '01-stop.sh'), 'echo stop\n');
  await git(checkout, 'add', '.');
  await git(checkout, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', 'commit', '-m', 'head');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  const tree = await git(checkout, 'rev-parse', 'HEAD^{tree}');
  const checkpoint: GitIntermediateCheckpoint = { checkpointRef: 'refs/gitspace/spaces/workspace/checkpoints/head', branch: 'main', headCommit: head, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: tree, worktreeTree: tree };
  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: ['read', 'write', 'edit', 'checkpoint'], updatedAt: new Date().toISOString(), failure: null });
  const source = { ref: checkpoint.checkpointRef, commit: head, requiresFiltersOrSubmodules: false, remote: REMOTE, origin: null };
  let releasing = false;
  class LocalCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source, checkpoint }] });
      if (operation === 'runtime.attachment.ready') {
        attachment = { ...attachment, state: 'ready' };
        return schema.parse({ attachment });
      }
      if (operation === 'runtime.heartbeat') return schema.parse({ attachment });
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: releasing ? ['workspace'] : [] });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint() {}
    override async fetchCheckpoint() {}
  }
  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  const asked = Promise.withResolvers<void>();
  const clock = new ManualWorktreeClock();
  const runtime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    cloud: new LocalCloud({ baseUrl: 'https://dematerialize.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }), prepareAttachment: async () => {},
    lifecycleRetired: async () => { asked.resolve(); return lifecycleRetired; },
    commitSnapshot: async (_local, candidate) => candidate,
    submoduleEnvironments: async () => [],
    checkpointClock: clock, checkpointEvents: () => () => {},
  });
  cleanups.unshift(() => runtime.close());
  await clock.until(runtime.sync(), 20_000);
  expect(attachment.state).toBe('ready');
  attachment = { ...attachment, state: 'detached' };
  releasing = true;
  await clock.until(runtime.sync(), 20_000);
  await clock.until(asked.promise, 20_000);
  // The removal runs after the answer and exposes no promise or event (as in the test above), so this polls the
  // filesystem: until the checkout goes, or for one second to see that it stays.
  for (let attempt = 0; attempt < 40 && existsSync(checkout); attempt++) await Bun.sleep(25);
  return !existsSync(checkout);
}

test('a released checkout declaring workspace/dematerialize scripts is kept while its workspace runs the repository lifecycle', async () => {
  expect(await retireDeclaringDematerialize(false)).toBe(false);
}, 40_000);

test('once its project\'s Environment retired the repository lifecycle, a released checkout declaring workspace/dematerialize scripts is removed', async () => {
  expect(await retireDeclaringDematerialize(true)).toBe(true);
}, 40_000);
