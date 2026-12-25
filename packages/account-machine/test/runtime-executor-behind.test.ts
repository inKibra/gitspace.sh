import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachmentSchema, RuntimeHeartbeatInputSchema, RuntimeSyncMachineCaptureSchema, RuntimeToolDispatchSchema, type RuntimeHeartbeatInput } from '@gitspace/protocol-runtime';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { createGitIntermediateCheckpoint, restoreGitIntermediateCheckpoint, type GitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { createMachineExecutor, type MachineExecutorRuntime } from '../src/runtime-executor.js';
import { ManualWorktreeClock } from './git-worktree-clock.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['git', '-c', 'user.name=Mina', '-c', 'user.email=mina@example.invalid', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
}

const REMOTE = 'https://artifacts.invalid/repository';

/**
 * The Storefront workspace on two machines, with a real repository as its cloud. `other` is the first machine's
 * checkout: `version` sends its files as the cloud's next version. The second machine runs the real executor on
 * `checkout`; `runtime` is the one running now. A version is fetched from the cloud repository each time the executor
 * tries to install it (`tries`). A snapshot sent on an older version is merged into the newest: its `menu.txt` is taken.
 */
async function twoMachines() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitspace-behind-')));
  const [cloud, other, checkout] = [join(root, 'cloud.git'), join(root, 'other'), join(root, 'spaces', 'project', 'workspace')];
  await git(root, 'init', '-q', '--bare', cloud);
  await git(cloud, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  await git(root, 'init', '-q', '-b', 'main', other);
  await writeFile(join(other, '.gitignore'), 'local/\nsettings.env\n');
  await writeFile(join(other, 'menu.txt'), 'bread\n');
  await writeFile(join(other, 'prices.txt'), 'one\n');
  await git(other, 'add', '.');
  await git(other, 'commit', '-q', '-m', 'Storefront');
  let revision = 1, readable = true;
  const checkpointOf = async () => {
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: other, spaceId: 'workspace', revision: revision++ });
    await git(other, 'push', '-q', cloud, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    return checkpoint;
  };
  let current: GitIntermediateCheckpoint = await checkpointOf();
  await mkdir(checkout, { recursive: true });
  await git(checkout, 'init', '-q', '-b', 'main');
  await git(checkout, 'config', `url.${cloud}.insteadOf`, REMOTE);
  await git(checkout, 'fetch', '-q', cloud, `${current.checkpointRef}:${current.checkpointRef}`);
  await restoreGitIntermediateCheckpoint({ repositoryPath: checkout, checkpoint: current, branch: 'main' });

  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 0, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
  const reports: RuntimeHeartbeatInput[] = [], tries: string[] = [], sent: string[] = [];
  class Cloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') {
        if (!readable) throw new Error('The workspace did not answer');
        return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source: null, checkpoint: current }] });
      }
      if (operation === 'runtime.attachment.ready') { attachment = { ...attachment, state: 'ready' }; return schema.parse({ attachment }); }
      if (operation === 'runtime.heartbeat') { reports.push(RuntimeHeartbeatInputSchema.parse(payload)); return schema.parse({ attachment }); }
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class Remote extends ArtifactsGitRemote {
    override async fetchCheckpoint(input: Parameters<ArtifactsGitRemote['fetchCheckpoint']>[0]) {
      if (input.commit) tries.push(input.commit);
      await super.fetchCheckpoint(input);
    }
  }
  const clock = new ManualWorktreeClock();
  let changed: (path: string) => Promise<void> = async () => { throw new Error('The checkout is not watched'); };
  const start = () => createMachineExecutor({
    environmentRevision: async () => null, environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    checkpointClock: clock, checkpointEvents: (_root, event) => { changed = event; return () => {}; },
    cloud: new Cloud({ baseUrl: 'https://behind.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new Remote({ credentials: async () => ({ remote: REMOTE, plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }),
    prepareAttachment: async () => {}, lifecycleRetired: async () => false, originEnvironment: async () => ({}),
    operations: { bash: async () => [{ type: 'text', text: 'done' }] },
    commitSnapshot: async (_local, candidate, previous) => {
      sent.push(candidate.worktreeCommit);
      if (previous === current.worktreeCommit) current = candidate;
      else {
        await writeFile(join(other, 'menu.txt'), `${await git(checkout, 'show', `${candidate.worktreeCommit}:menu.txt`)}\n`);
        current = await checkpointOf();
      }
      return current;
    },
  });
  let runtime = await start();
  cleanups.push(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  await clock.until(runtime.sync(), 20_000);
  const execute = async (executor: MachineExecutorRuntime, tool: string, args: Record<string, string>) => {
    const id = crypto.randomUUID();
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 0, conversationId: 'main', conversationKind: 'main',
      taskId: id, requestId: id, attemptId: id, tool, args, snapshot: current, replay: 'unsafe', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    return clock.until(executor.executor.execute(dispatch, new AbortController().signal), 20_000);
  };
  return {
    checkout, other, clock, reports, tries, sent,
    version: async () => { current = await checkpointOf(); return current; },
    current: () => current.worktreeCommit,
    runtime: () => runtime,
    failure: () => runtime.journal.attachment('attachment')?.attachment.failure ?? null,
    read: (path: string) => readFile(join(checkout, path), 'utf8'),
    refresh: () => clock.until(runtime.refreshWorkspace('workspace'), 20_000),
    bash: () => execute(runtime, 'bash', { command: 'true' }),
    syncNow: () => execute(runtime, 'sync_machine', { op: 'capture' }),
    edited: (path: string) => changed(path),
    unreadable: (hidden: boolean) => { readable = !hidden; },
    restart: async () => { await runtime.close(); runtime = await start(); await clock.until(runtime.sync(), 20_000); },
    /** Moves simulated time on in 5 s steps until `done`, or for `minutes`. The short real wait in each step lets the
     * git processes an attempt started run: they are real, and nothing announces the end of a retry's attempt. */
    pass: async (minutes: number, done: () => boolean = () => false) => { for (let step = 0; step < minutes * 12 && !done(); step++) { clock.advance(5_000); await clock.until(Bun.sleep(5)); } },
    /** The newest report once what changed has settled (`OBSERVATION_SETTLE_MS`) and `matches` holds. */
    reported: async (matches: (report: RuntimeHeartbeatInput) => boolean) => {
      for (let tries = 0; tries < 200; tries++) {
        const report = reports.at(-1);
        if (report && matches(report)) return report;
        clock.advance(1_000);
        await clock.until(Bun.sleep(5));
      }
      throw new Error(`No such report; the newest is ${JSON.stringify(reports.at(-1))}`);
    },
  };
}

test('a version tracking a file ignored here is installed, and the report says where the local file is until it is gone', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.checkout, 'settings.env'), 'OVEN=local\n');
  await writeFile(join(machines.other, 'settings.env'), 'OVEN=shared\n');
  await git(machines.other, 'add', '-f', 'settings.env');
  const version = await machines.version();
  await machines.refresh();
  expect(await machines.read('settings.env')).toBe('OVEN=shared\n');
  expect(await machines.read('settings.env.gitspace-kept-1')).toBe('OVEN=local\n');
  expect(await machines.reported(report => report.cache?.kept !== undefined)).toMatchObject({ failure: null, executionObservation: { materializedCommit: version.worktreeCommit }, cache: { syncProblem: null, kept: { files: [{ path: 'settings.env', kept: 'settings.env.gitspace-kept-1' }], more: 0 } } });
  // It is still said after a restart, and nothing of the kept file is sent.
  machines.reports.length = 0;
  await machines.restart();
  expect((await machines.reported(() => true)).cache?.kept?.files).toHaveLength(1);
  expect(machines.sent).toEqual([]);
  await rm(join(machines.checkout, 'settings.env.gitspace-kept-1'));
  await machines.syncNow();
  await machines.reported(report => report.cache !== undefined && report.cache.kept === undefined);
}, 60_000);

/** Mina's checkout holds an edit Git was told to overlook, so nothing is sent and every version changing the file is
 * refused. */
async function refusing() {
  const machines = await twoMachines();
  await git(machines.checkout, 'update-index', '--assume-unchanged', 'prices.txt');
  await writeFile(join(machines.checkout, 'prices.txt'), 'local\n');
  await writeFile(join(machines.other, 'prices.txt'), 'two\n');
  const refused = (await machines.version()).worktreeCommit;
  await machines.refresh();
  return { ...machines, refused, attempts: () => machines.tries.filter(commit => commit === refused).length, stopped: () => machines.failure()?.message.includes('after 8 attempts') === true };
}

test('a checkout that refuses a version says so, since when, for as long as it lacks it, whatever syncs meanwhile', async () => {
  const machines = await refusing();
  // Read before any match: Bun's `toMatchObject` leaves its matchers in the object it was given.
  const { at, since } = machines.failure() ?? {};
  expect(since).toBeString();
  expect(machines.failure()).toMatchObject({ operation: 'sync', message: expect.stringContaining('prices.txt') });
  // The retry, a command's fences, another read of the same version and a relay reconnect clear nothing.
  await machines.pass(10, () => machines.attempts() >= 2 && machines.failure()?.at !== at);
  await machines.bash();
  await machines.refresh();
  await machines.clock.until(machines.runtime().sync(), 20_000);
  expect(machines.failure()).toMatchObject({ operation: 'sync', since });
  machines.reports.length = 0;
  await machines.restart();
  expect(machines.failure()).toMatchObject({ operation: 'sync', since });
  const report = await machines.reported(() => true);
  expect(report.failure).toMatchObject({ operation: 'sync', since });
  expect(report.cache?.syncProblem).toContain('prices.txt');
  expect(report.executionObservation.materializedCommit).not.toBe(machines.refused);
}, 60_000);

test('a refused version is tried 8 times, then only once something changes', async () => {
  const machines = await refusing();
  await machines.pass(120, machines.stopped);
  await machines.pass(60);
  expect(machines.attempts()).toBe(8);
  expect(machines.failure()?.message).toMatch(/^The cloud's changes could not be applied on this machine after 8 attempts: git apply: .*prices\.txt.* Retry sync to try again\.$/su);
  // Reconnects, repeated notices, commands and Git's own bookkeeping change nothing.
  for (let time = 0; time < 5; time++) {
    await machines.clock.until(machines.runtime().sync(), 20_000);
    await machines.refresh();
    await machines.bash();
    await machines.edited('.git/index');
    await machines.pass(1);
  }
  expect(machines.attempts()).toBe(8);
  expect(machines.failure()?.operation).toBe('sync');
  // The edit Git overlooks is undone, and the person syncs.
  await writeFile(join(machines.checkout, 'prices.txt'), 'one\n');
  const synced = await machines.syncNow();
  expect(synced.status).toBe('completed');
  expect(machines.attempts()).toBe(9);
  expect(await machines.read('prices.txt')).toBe('two\n');
  expect(machines.failure()).toBeNull();
}, 60_000);

test('a newer version and an edit each start a refused checkout again', async () => {
  const machines = await refusing();
  await machines.pass(120, machines.stopped);
  await writeFile(join(machines.checkout, 'prices.txt'), 'one\n');
  await writeFile(join(machines.other, 'menu.txt'), 'bread and buns\n');
  await machines.version();
  await machines.refresh();
  expect(await machines.read('prices.txt')).toBe('two\n');
  expect(await machines.read('menu.txt')).toBe('bread and buns\n');
  expect(machines.failure()).toBeNull();

  const edited = await refusing();
  await edited.pass(120, edited.stopped);
  await writeFile(join(edited.checkout, 'prices.txt'), 'one\n');
  await edited.edited('prices.txt');
  await edited.pass(120, () => edited.failure() === null);
  expect(edited.failure()).toBeNull();
  expect(await edited.read('prices.txt')).toBe('two\n');
}, 90_000);

test('an edit still reaches the cloud from a checkout behind it, and the refused merge of it is said and retried like any version', async () => {
  const machines = await refusing();
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.edited('menu.txt');
  await machines.pass(10, () => machines.current() !== machines.refused);
  expect(machines.sent).toHaveLength(1);
  // The cloud merged it with the version refused here, and that merge is refused as well: nothing more is sent on it.
  const merged = machines.current();
  expect(merged).not.toBe(machines.refused);
  await machines.pass(120, machines.stopped);
  const tried = () => machines.tries.filter(commit => commit === merged).length;
  expect(machines.failure()).toMatchObject({ operation: 'sync' });
  const before = tried();
  for (let time = 0; time < 3; time++) { await machines.bash(); await machines.refresh(); }
  expect(tried()).toBe(before);
  expect(machines.sent).toHaveLength(1);
  await writeFile(join(machines.checkout, 'prices.txt'), 'one\n');
  await machines.syncNow();
  expect(await machines.read('prices.txt')).toBe('two\n');
  expect(await machines.read('menu.txt')).toBe('only buns\n');
  expect(machines.failure()).toBeNull();
}, 60_000);

test('Sync now sends this machine\'s changes and applies the cloud\'s, with no notice of either', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.other, 'menu.txt'), 'bread and buns\n');
  const version = await machines.version();
  const applied = await machines.syncNow();
  expect(await machines.read('menu.txt')).toBe('bread and buns\n');
  const reply = (result: typeof applied) => RuntimeSyncMachineCaptureSchema.parse(JSON.parse(result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('')));
  expect(reply(applied)).toEqual({ version: version.worktreeCommit, conflicts: [] });
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  const sent = await machines.syncNow();
  expect(machines.sent).toHaveLength(1);
  expect(reply(sent)).toEqual({ version: machines.sent[0] ?? null, conflicts: [] });
}, 60_000);

test('Sync now still sends when the cloud\'s version cannot be read, and fails saying so', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  machines.unreadable(true);
  const result = await machines.syncNow();
  expect(result).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('The workspace did not answer') } });
  expect(machines.sent).toHaveLength(1);
}, 60_000);

test('a version whose download fails is retried with the version, not forgotten by a retry or a command that only sends', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.other, 'menu.txt'), 'bread and buns\n');
  await machines.version();
  const cloud = join(machines.checkout, '..', '..', '..', 'cloud.git');
  await git(machines.checkout, 'config', '--rename-section', `url.${cloud}`, 'url./nowhere');
  await machines.refresh();
  const { at, since } = machines.failure() ?? {};
  expect(since).toBeString();
  await machines.pass(10, () => machines.failure()?.at !== at);
  // The command's own sync sends nothing and succeeds; the scheduled retry must outlive it.
  await machines.bash();
  expect(machines.failure()).toMatchObject({ operation: 'sync', since });
  await git(machines.checkout, 'config', '--rename-section', 'url./nowhere', `url.${cloud}`);
  await machines.pass(120, () => machines.failure() === null);
  expect(await machines.read('menu.txt')).toBe('bread and buns\n');
}, 60_000);
