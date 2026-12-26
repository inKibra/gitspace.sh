import { testGateway } from './gateway-support.js';
import { afterEach, expect, spyOn, test } from 'bun:test';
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
import { redirectArtifacts, restoreGitConfiguration } from './artifacts-redirect.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { restoreGitConfiguration(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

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
 * tries to install it (`tries`). A snapshot sent on an older version is merged into the newest, `menu.txt` and
 * `prices.txt` each from its base; `whileSending` runs once the cloud has it, before the machine hears so.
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
  let revision = 1, readable = true, accepting = true;
  let whileSending: (() => Promise<void>) | null = null, holding: { reached(): void; released: Promise<void> } | null = null;
  const checkpointOf = async () => {
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: other, spaceId: 'workspace', revision: revision++ });
    await git(other, 'push', '-q', cloud, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    return checkpoint;
  };
  let current: GitIntermediateCheckpoint = await checkpointOf();
  await mkdir(checkout, { recursive: true });
  await git(checkout, 'init', '-q', '-b', 'main');
  await git(checkout, 'config', `url.${cloud}.insteadOf`, REMOTE);
  redirectArtifacts(cloud, REMOTE);
  await git(checkout, 'fetch', '-q', cloud, `${current.checkpointRef}:${current.checkpointRef}`);
  await restoreGitIntermediateCheckpoint({ repositoryPath: checkout, checkpoint: current, branch: 'main' });

  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 0, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
  const reports: RuntimeHeartbeatInput[] = [], tries: string[] = [], sent: string[] = [];
  class Cloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') {
        if (!readable) throw new Error('The workspace did not answer');
        const answer = schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source: null, checkpoint: current }] });
        const held = holding;
        holding = null;
        held?.reached();
        await held?.released;
        return answer;
      }
      if (operation === 'runtime.attachment.ready') { attachment = { ...attachment, state: 'ready' }; return schema.parse({ attachment }); }
      if (operation === 'runtime.heartbeat') { reports.push(RuntimeHeartbeatInputSchema.parse(payload)); return schema.parse({ attachment }); }
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: ['workspace'] });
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
    gateway: testGateway,
    environmentRevision: async () => null, environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    checkpointClock: clock, checkpointEvents: (_root, event) => { changed = event; return () => {}; },
    cloud: new Cloud({ baseUrl: 'https://behind.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new Remote({ credentials: async () => ({ remote: REMOTE, plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }),
    prepareAttachment: async () => {}, lifecycleRetired: async () => false, submoduleEnvironments: async () => [],
    operations: { bash: async () => [{ type: 'text', text: 'done' }] },
    commitSnapshot: async (_local, candidate, previous) => {
      if (!accepting) throw new Error('The cloud did not answer');
      sent.push(candidate.worktreeCommit);
      if (previous === current.worktreeCommit) current = candidate;
      else {
        for (const path of ['menu.txt', 'prices.txt']) {
          const version = async (commit: string | null) => { const file = join(root, `merge-${commit}`); await writeFile(file, `${await git(checkout, 'show', `${commit}:${path}`)}\n`); return file; };
          const [cloudFile, base, machineFile] = [join(other, path), await version(previous), await version(candidate.worktreeCommit)];
          await writeFile(cloudFile, `${await git(other, 'show', `${current.worktreeCommit}:${path}`)}\n`);
          // It exits with the number of conflicts, which it leaves marked in the file.
          await git(root, 'merge-file', cloudFile, base, machineFile).catch(() => undefined);
        }
        current = await checkpointOf();
      }
      const during = whileSending;
      whileSending = null;
      await during?.();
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
    /** Archives the workspace, which releases this checkout, and answers what the machine says of keeping it. */
    archive: async () => {
      const said = Promise.withResolvers<string>();
      const warn = spyOn(console, 'warn').mockImplementation((tag: unknown, text: unknown) => { if (tag === '[runtime-retire]') said.resolve(String(text)); });
      try {
        attachment = { ...attachment, state: 'detached' };
        await clock.until(runtime.sync(), 20_000);
        return await clock.until(said.promise, 20_000);
      } finally { warn.mockRestore(); }
    },
    version: async () => { current = await checkpointOf(); return current; },
    /** Commits `other`'s files and makes that commit the cloud's version, as an update of the base branch does: it has
     * none of the workspace's snapshots in its history. */
    baseUpdate: async () => {
      await git(other, 'commit', '-q', '-a', '-m', 'Base branch');
      const [commit, tree] = [await git(other, 'rev-parse', 'HEAD'), await git(other, 'rev-parse', 'HEAD^{tree}')];
      const checkpointRef = 'refs/gitspace/spaces/workspace/checkpoints/base';
      await git(other, 'push', '-q', '-f', cloud, `HEAD:${checkpointRef}`);
      current = { checkpointRef, branch: 'main', headCommit: commit, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: tree, worktreeTree: tree };
      return current;
    },
    whileSending: (run: () => Promise<void>) => { whileSending = run; },
    accepting: (answers: boolean) => { accepting = answers; },
    /** The next read of the assignments is answered with what the cloud holds as it starts, once `release` is called. */
    holdRead: () => {
      const reached = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
      holding = { reached: reached.resolve, released: released.promise };
      return { reached: reached.promise, release: released.resolve };
    },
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
  redirectArtifacts('/nowhere', REMOTE);
  await machines.refresh();
  const { at, since } = machines.failure() ?? {};
  expect(since).toBeString();
  await machines.pass(10, () => machines.failure()?.at !== at);
  // The command's own sync sends nothing and succeeds; the scheduled retry must outlive it.
  await machines.bash();
  expect(machines.failure()).toMatchObject({ operation: 'sync', since });
  await git(machines.checkout, 'config', '--rename-section', 'url./nowhere', `url.${cloud}`);
  redirectArtifacts(cloud, REMOTE);
  await machines.pass(120, () => machines.failure() === null);
  expect(await machines.read('menu.txt')).toBe('bread and buns\n');
}, 60_000);

/** Mina edits the menu here while the cloud holds new prices this machine has not heard of, and changes the prices too
 * while the cloud's merge of her menu is on its way back: this machine refuses that merge. */
async function refusingMerge() {
  const machines = await twoMachines();
  await writeFile(join(machines.other, 'prices.txt'), 'two\n');
  await machines.version();
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  machines.whileSending(() => writeFile(join(machines.checkout, 'prices.txt'), 'three\n'));
  await machines.edited('menu.txt');
  await machines.pass(60, () => machines.failure() !== null);
  expect(machines.failure()).toMatchObject({ operation: 'sync', message: expect.stringContaining('prices.txt') });
  return machines;
}

test('an edit made while the cloud\'s merge comes back is sent, and stops nothing', async () => {
  const machines = await refusingMerge();
  await writeFile(join(machines.checkout, 'menu.txt'), 'only cakes\n');
  await machines.edited('menu.txt');
  await machines.pass(60, () => machines.failure() === null);
  expect(machines.failure()).toBeNull();
  expect(await machines.read('menu.txt')).toBe('only cakes\n');
  // Both prices are there, for a person to choose from.
  const prices = await machines.read('prices.txt');
  expect(prices).toContain('two\n');
  expect(prices).toContain('three\n');
  expect(await git(machines.other, 'show', `${machines.current()}:menu.txt`)).toBe('only cakes');
  expect(`${await git(machines.other, 'show', `${machines.current()}:prices.txt`)}\n`).toBe(prices);
}, 60_000);

test('a version offered while the cloud\'s merge of an edit is refused is installed once the checkout takes it', async () => {
  const machines = await refusing();
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.edited('menu.txt');
  await machines.pass(60, () => machines.current() !== machines.refused && machines.tries.includes(machines.current()));
  await writeFile(join(machines.other, 'hours.txt'), 'nine to five\n');
  await git(machines.other, 'add', '.');
  const newest = (await machines.version()).worktreeCommit;
  await machines.refresh();
  expect(machines.failure()).toMatchObject({ operation: 'sync' });
  await writeFile(join(machines.checkout, 'prices.txt'), 'one\n');
  await machines.edited('prices.txt');
  await machines.pass(60, () => machines.failure() === null);
  expect(machines.failure()).toBeNull();
  expect(await machines.read('hours.txt')).toBe('nine to five\n');
  expect(await machines.read('prices.txt')).toBe('two\n');
  expect(await machines.read('menu.txt')).toBe('only buns\n');
  expect((await machines.reported(report => report.executionObservation.materializedCommit === newest)).failure).toBeNull();
}, 60_000);

test('a read of the assignments answered after a newer version was refused neither clears that nor stops its retries', async () => {
  const machines = await twoMachines();
  const held = machines.holdRead();
  const connected = machines.runtime().sync();
  await held.reached;
  await writeFile(join(machines.checkout, 'prices.txt'), 'local\n');
  await git(machines.checkout, 'update-index', '--assume-unchanged', 'prices.txt');
  await writeFile(join(machines.other, 'prices.txt'), 'two\n');
  await machines.version();
  await machines.refresh();
  const { since } = machines.failure() ?? {};
  expect(since).toBeString();
  held.release();
  await machines.clock.until(connected, 20_000);
  expect(machines.failure()).toMatchObject({ operation: 'sync', since });
  await writeFile(join(machines.checkout, 'prices.txt'), 'one\n');
  await machines.pass(30, () => machines.failure() === null);
  expect(await machines.read('prices.txt')).toBe('two\n');
}, 60_000);

test('a read of the assignments answered after a base branch update never puts the files from before it back', async () => {
  const machines = await twoMachines();
  const held = machines.holdRead();
  const connected = machines.runtime().sync();
  await held.reached;
  await writeFile(join(machines.other, 'prices.txt'), 'two\n');
  const update = await machines.baseUpdate();
  await machines.refresh();
  expect(await machines.read('prices.txt')).toBe('two\n');
  held.release();
  await machines.clock.until(connected, 20_000);
  expect(await machines.read('prices.txt')).toBe('two\n');
  expect(await git(machines.checkout, 'rev-parse', 'HEAD')).toBe(update.worktreeCommit);
}, 60_000);

test('a large file whose contents could not be downloaded holds nothing else back, is named, and is filled in by Sync now', async () => {
  const machines = await twoMachines();
  const contents = 'A photo of the shop front';
  const oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  await writeFile(join(machines.other, 'front.jpg'), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n`);
  await writeFile(join(machines.other, 'menu.txt'), 'bread and buns\n');
  await git(machines.other, 'add', '.');
  const version = await machines.version();
  await machines.refresh();
  expect(await machines.read('menu.txt')).toBe('bread and buns\n');
  const { since } = machines.failure() ?? {};
  expect(machines.failure()).toMatchObject({ operation: 'sync', message: 'A large file holds only a Git LFS pointer on this machine, because the contents could not be downloaded: front.jpg. Retry sync to try again.' });
  expect((await machines.reported(report => report.executionObservation.materializedCommit === version.worktreeCommit)).cache?.syncProblem).toContain('front.jpg');
  // Still said after a command's own sync and a restart.
  await machines.bash();
  expect(machines.failure()).toMatchObject({ since });
  await machines.restart();
  expect(machines.failure()?.message).toContain('front.jpg');
  // No report in between shows the version as here and nothing missing.
  const holding = machines.reports.filter(report => report.executionObservation.materializedCommit === version.worktreeCommit);
  expect(holding.map(report => report.cache?.syncProblem?.includes('front.jpg') ?? false)).not.toContain(false);
  const object = join(machines.checkout, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4));
  await mkdir(object, { recursive: true });
  await writeFile(join(object, oid), contents);
  await machines.syncNow();
  expect(await machines.read('front.jpg')).toBe(contents);
  expect(machines.failure()).toBeNull();
  expect(machines.sent).toEqual([]);
}, 60_000);

test('a file ignored here stays here when a version from elsewhere stops ignoring it, whatever else changes in .gitignore, is named in the report, and is sent once added to Git by name', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.checkout, 'settings.env'), 'OVEN_KEY=mina\n');
  await writeFile(join(machines.other, '.gitignore'), 'local/\n');
  await machines.version();
  await machines.refresh();
  expect((await machines.reported(report => report.cache?.waiting !== undefined)).cache?.waiting).toEqual({ files: [{ path: 'settings.env', named: false }], more: 0 });
  const cloudFiles = async () => (await git(machines.checkout, 'ls-tree', '-r', '--name-only', machines.current())).split('\n');
  // Neither the version's own arrival, another edit, a command, Sync now, a restart nor a new rule sends it.
  await machines.edited('.gitignore');
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.edited('menu.txt');
  await machines.pass(60, () => machines.sent.length > 0);
  await machines.bash();
  await machines.syncNow();
  await machines.restart();
  await writeFile(join(machines.checkout, '.gitignore'), 'local/\ndist/\n');
  await machines.edited('.gitignore');
  await machines.syncNow();
  expect(await git(machines.checkout, 'show', `${machines.current()}:.gitignore`)).toContain('dist/');
  expect(await cloudFiles()).not.toContain('settings.env');
  expect(await machines.read('settings.env')).toBe('OVEN_KEY=mina\n');
  await git(machines.checkout, 'add', '-f', 'settings.env');
  await machines.syncNow();
  expect(await cloudFiles()).toContain('settings.env');
  await machines.reported(report => report.cache !== undefined && report.cache.waiting === undefined);
}, 60_000);

test('archiving a workspace keeps the checkout whose files wait for a person', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.checkout, 'settings.env'), 'OVEN_KEY=mina\n');
  await writeFile(join(machines.other, '.gitignore'), 'local/\n');
  await machines.version();
  await machines.refresh();
  expect(await machines.archive()).toContain('files in it wait for a person to send them');
  expect(await machines.read('settings.env')).toBe('OVEN_KEY=mina\n');
}, 60_000);

test('a folder ignored here is named once in the report when a version from elsewhere stops ignoring it, and everything else is still reported', async () => {
  const machines = await twoMachines();
  const waiting = async (...paths: string[]) => (await machines.reported(report => JSON.stringify(report.cache?.waiting?.files.map(file => file.path) ?? []) === JSON.stringify(paths))).cache?.waiting;
  await mkdir(join(machines.checkout, 'local', 'keys'), { recursive: true });
  for (const name of ['mina.key', 'theo.key']) await writeFile(join(machines.checkout, 'local', 'keys', name), 'OVEN_KEY=mina\n');
  await writeFile(join(machines.other, '.gitignore'), 'settings.env\n');
  await machines.version();
  await machines.refresh();
  expect(await waiting('local/')).toEqual({ files: [{ path: 'local/', named: false }], more: 0 });
  // Another file waiting later, and an edit, are reported beside it.
  await writeFile(join(machines.checkout, 'settings.env'), 'OVEN_KEY=mina\n');
  await writeFile(join(machines.other, '.gitignore'), 'none\n');
  await machines.version();
  await machines.refresh();
  await waiting('local/', 'settings.env');
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.syncNow();
  const { worktreeCommit } = { worktreeCommit: machines.current() };
  await machines.reported(report => report.executionObservation.materializedCommit === worktreeCommit);
  expect(await git(machines.checkout, 'ls-tree', '-r', '--name-only', worktreeCommit)).not.toContain('key');
  await git(machines.checkout, 'add', '-f', 'local/');
  await machines.syncNow();
  await waiting('settings.env');
  expect(await git(machines.checkout, 'ls-tree', '-r', '--name-only', machines.current())).toContain('local/keys/theo.key');
  await writeFile(join(machines.checkout, '.gitignore'), 'settings.env\n');
  await machines.syncNow();
  await waiting();
}, 60_000);

test('a checkout whose list of waiting files cannot be read still reports the rest', async () => {
  const machines = await twoMachines();
  await writeFile(join(machines.checkout, 'settings.env'), 'OVEN_KEY=mina\n');
  await writeFile(join(machines.other, '.gitignore'), 'local/\n');
  await machines.version();
  await machines.refresh();
  await machines.reported(report => report.cache?.waiting !== undefined);
  await writeFile(join(machines.checkout, '.git', 'gitspace-waiting-files.json'), 'not a list');
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.syncNow();
  // What was read before still stands, with the failure to send beside it.
  expect(await machines.reported(report => report.failure !== null)).toMatchObject({ failure: { operation: 'publish' }, cache: { waiting: { files: [{ path: 'settings.env' }] } } });
}, 60_000);

test('edits made while sending had stopped follow the snapshot the cloud then accepts', async () => {
  const machines = await twoMachines();
  machines.accepting(false);
  await writeFile(join(machines.checkout, 'menu.txt'), 'only buns\n');
  await machines.edited('menu.txt');
  await machines.pass(60, () => machines.failure() !== null);
  // Held back during a wait, then dropped as the attempts run out.
  await writeFile(join(machines.checkout, 'menu.txt'), 'only cakes\n');
  await machines.edited('menu.txt');
  await machines.pass(120, () => machines.failure()?.message.includes('after 8 attempts') === true);
  machines.accepting(true);
  // A reconnect, not an edit.
  await machines.clock.until(machines.runtime().sync(), 20_000);
  await machines.pass(10);
  expect(machines.failure()).toBeNull();
  expect(await git(machines.checkout, 'show', `${machines.current()}:menu.txt`)).toBe('only cakes');
}, 60_000);
