import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import git from 'isomorphic-git';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachmentSchema, RuntimeGitCheckpointSchema, RuntimeHeartbeatInputSchema, RuntimeSyncMachineDiscardSchema, RuntimeSyncMachineRestoreSchema, RuntimeSyncMachineStatusSchema, RuntimeToolDispatchSchema, type RuntimeCacheObservation } from '@gitspace/protocol-runtime';
import type { GitLfsStore } from '@gitspace/protocol-workspace';
import { ArtifactsGitRemote } from '../../account-machine/src/artifacts-git-remote.js';
import { CloudRuntimeClient } from '../../account-machine/src/cloud-runtime-client.js';
import { createGitIntermediateCheckpoint, readGitWorktreeSnapshot, restoreGitIntermediateCheckpoint, type GitIntermediateCheckpoint } from '../../account-machine/src/git-checkpoint.js';
import type { MachineGitLfsKeeper } from '../../account-machine/src/git-lfs.js';
import { LARGE_FILE_REST_MS } from '../../account-machine/src/large-file-uploads.js';
import { createMachineExecutor } from '../../account-machine/src/runtime-executor.js';
import { ManualWorktreeClock } from '../../account-machine/test/git-worktree-clock.js';
import { planSnapshotMerge } from '../src/artifacts-merge.js';
import { writeArtifactsSnapshot, type ArtifactsFetch } from '../src/artifacts-snapshot.js';

const REMOTE = 'https://artifacts.invalid/repository';
export const VERSIONS = 'refs/gitspace/spaces/workspace/checkpoints';
const REPOSITORIES = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];

/** Every commit made here for a person has the next second as its time, so two runs of one history make the same ones. */
let seconds = 1_700_000_000;
export const resetTime = (): void => { seconds = 1_700_000_000; };
export async function run(cwd: string, ...args: string[]): Promise<string> {
  const date = `@${++seconds} +0000`;
  const child = Bun.spawn(['git', '-c', 'user.name=Maya', '-c', 'user.email=maya@example.invalid', ...args], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_LFS_SKIP_SMUDGE: '1' }, stdout: 'pipe', stderr: 'pipe' });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(`git ${args.join(' ')}: ${stderr}`);
  return stdout.trim();
}

/** One repository's cloud: the merge and the commit writer the workspace runs, over a repository on disk, with the
 * record `CloudFileStore` keeps of them. With `form: 'other'` the writer words its commits differently. */
export class Cloud {
  current: GitIntermediateCheckpoint | null = null;
  readonly known = new Map<string, GitIntermediateCheckpoint>();
  /** The versions made of a snapshot with nothing to merge into, each with that snapshot. One that brings nothing is
   * answered with the version there is, which can be another machine's. */
  readonly adopted = new Map<string, string>();
  private readonly answers = new Map<string, GitIntermediateCheckpoint>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly dir: string, private readonly form: 'own' | 'other' = 'own') {}
  async init(): Promise<void> {
    await run(tmpdir(), 'init', '-q', '--bare', '-b', 'main', this.dir);
    for (const [key, value] of [['uploadpack.allowAnySHA1InWant', 'true'], ['receive.shallowUpdate', 'true'], ['gc.auto', '0']] as const) await run(this.dir, 'config', key, value);
  }
  private readonly repo = {
    readBlob: async (oid: string): Promise<Blob> => new Blob([Uint8Array.from((await git.readBlob({ fs, gitdir: this.dir, oid })).blob)]),
    readCommit: async (oid: string): Promise<ArtifactsCommitMetadata> => {
      const value = (await git.readCommit({ fs, gitdir: this.dir, oid })).commit;
      return { hash: oid, treeHash: value.tree, parents: value.parent, message: value.message, author: value.author, committer: value.committer, authoredAt: value.author.timestamp, committedAt: value.committer.timestamp };
    },
    readTree: async (oid: string): Promise<ArtifactsTreeEntry[]> => (await git.readTree({ fs, gitdir: this.dir, oid })).tree.map(entry => ({ name: entry.path, hash: entry.oid, mode: entry.mode, type: entry.type === 'tree' ? 'tree' : entry.type === 'commit' ? 'gitlink' : entry.mode === '120000' ? 'symlink' : entry.mode === '100755' ? 'exec' : 'blob' })),
    info: async (): Promise<ArtifactsRepoInfo> => ({ id: 'fixture', name: 'fixture', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: REMOTE }),
    createToken: async (): Promise<ArtifactsCreateTokenResult> => ({ id: 'lease', plaintext: 'secret', scope: 'write', expiresAt: '' }),
    revokeToken: async () => true,
  };
  private readonly request: ArtifactsFetch = async (input, init) => {
    const advertise = String(input).includes('/info/refs');
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', 'receive-pack', '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), this.dir], { stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe' });
    const [bytes, stderr, status] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
    if (status !== 0) throw new Error(stderr);
    return new Response(bytes);
  };
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(operation);
    this.queue = next;
    return next;
  }
  private accept(checkpoint: GitIntermediateCheckpoint): GitIntermediateCheckpoint {
    this.current = checkpoint;
    this.known.set(checkpoint.worktreeCommit, checkpoint);
    return checkpoint;
  }
  /** `commitMachine`: one answer per snapshot, however often it is sent. */
  commit(machine: GitIntermediateCheckpoint, previous: string | null): Promise<GitIntermediateCheckpoint> {
    return this.serialize(async () => {
      const answered = this.answers.get(machine.worktreeCommit);
      if (answered) return answered;
      const { current } = this;
      const base = previous === null ? null : this.known.get(previous);
      if (current && !base) throw new Error('Snapshot publication has an unknown predecessor');
      const forcePublication = current === null;
      const plan = await planSnapshotMerge(this.repo, base ?? machine, current ?? machine, machine, { forcePublication });
      const written = await writeArtifactsSnapshot(this.repo, { repository: 'fixture', workspaceId: 'workspace', previous: current ?? machine, ...plan, ...(this.form === 'other' ? { message: 'Worded otherwise\n' } : {}) }, this.request);
      if (written.isErr()) throw written.error;
      if ('adopt' in plan || current === null) this.adopted.set(written.value.worktreeCommit, machine.worktreeCommit);
      this.known.set(machine.worktreeCommit, machine);
      this.answers.set(machine.worktreeCommit, written.value);
      return this.accept(written.value);
    });
  }
  /** A file of the current version, null where it has none. */
  async read(path: string): Promise<string | null> {
    const child = Bun.spawn(['git', 'show', `${this.current?.worktreeCommit}:${path}`], { cwd: this.dir, stdout: 'pipe', stderr: 'ignore' });
    const text = await new Response(child.stdout).text();
    return await child.exited === 0 ? text : null;
  }
  /** A cloud tool's write, or a deletion with null. */
  write(path: string, content: string | null): Promise<GitIntermediateCheckpoint> {
    return this.serialize(async () => {
      if (!this.current) throw new Error('The workspace has no version yet');
      const written = await writeArtifactsSnapshot(this.repo, { repository: 'fixture', workspaceId: 'workspace', previous: this.current, mutations: [{ path, content: content === null ? null : new TextEncoder().encode(content) }] }, this.request);
      if (written.isErr()) throw written.error;
      return this.accept(written.value);
    });
  }
  /** Makes a commit of a person's, the current files with `path` changed, the version: an update of the base branch. It
   * has none of the workspace's versions in its history. */
  updateBase(path: string, content: string): Promise<GitIntermediateCheckpoint> {
    return this.serialize(async () => {
      if (!this.current) throw new Error('The workspace has no version yet');
      const index = { GIT_INDEX_FILE: join(this.dir, 'base-index') };
      const { headCommit, worktreeTree, branch } = this.current;
      const blob = join(this.dir, 'base-blob');
      await writeFile(blob, content);
      const oid = await run(this.dir, 'hash-object', '-w', blob);
      const child = Bun.spawnSync(['sh', '-c', `git read-tree ${worktreeTree} && git update-index --add --cacheinfo "100644,${oid},${path}" && git write-tree`], { cwd: this.dir, env: { ...process.env, ...index } });
      if (child.exitCode !== 0) throw new Error(child.stderr.toString());
      const tree = child.stdout.toString().trim();
      const commit = await run(this.dir, 'commit-tree', tree, ...(headCommit === null ? [] : ['-p', headCommit]), '-m', 'Base branch');
      await run(this.dir, 'update-ref', VERSIONS, commit);
      return this.accept({ checkpointRef: VERSIONS, branch, headCommit: commit, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: tree, worktreeTree: tree });
    });
  }
  /** A repository's first version: a person's commit. */
  async seed(repositoryPath: string): Promise<GitIntermediateCheckpoint> {
    const [commit, tree, branch] = [await run(repositoryPath, 'rev-parse', 'HEAD'), await run(repositoryPath, 'rev-parse', 'HEAD^{tree}'), await run(repositoryPath, 'symbolic-ref', '--short', 'HEAD')];
    await run(repositoryPath, 'push', '-q', '--no-verify', this.dir, `HEAD:${VERSIONS}`);
    return this.accept({ checkpointRef: VERSIONS, branch, headCommit: commit, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: tree, worktreeTree: tree });
  }
}

/** What the network and the process do to the next sync; each is spent by the first use. */
export interface Faults {
  /** The cloud has taken the snapshot and made its version; the machine has not heard. */
  answered: (() => Promise<void>) | null;
  /** That answer does not arrive. */
  loseAnswer: boolean;
  /** Runs once an install has the version's commit, before it changes the checkout. */
  obtained: (() => Promise<void>) | null;
  /** While set, nothing can be fetched. */
  offline: boolean;
  /** While set, a fetch ends only when it is given up. */
  stalled: boolean;
  /** While set, this machine may have to update: called each time something waits for that. */
  updating: (() => Promise<void>) | null;
  /** While set, the cloud takes no snapshot, for this reason. */
  refused: Error | null;
}

export interface JournalRow {
  committed: GitIntermediateCheckpoint | null;
  pending: boolean;
  pendingInstall: { from: GitIntermediateCheckpoint; target: GitIntermediateCheckpoint } | null;
}
export type CheckoutState = Pick<GitIntermediateCheckpoint, 'worktreeTree' | 'indexTree' | 'headCommit' | 'branch'> & Pick<NonNullable<GitIntermediateCheckpoint['lfs']>, 'heldBack'>;
type Backup = NonNullable<z.infer<typeof RuntimeSyncMachineDiscardSchema>['backup']>;
/** The cloud's room for large files that nobody committed, over `objects`, its store. */
export class Room {
  /** The contents uploaded, in order. */
  readonly uploads: string[] = [];
  private answered = Promise.withResolvers<void>();
  constructor(private readonly objects: Map<string, Uint8Array>, public maxBytes = Infinity) {}
  /** The next answer, with every upload it asked for done. */
  next(): Promise<void> { return this.answered.promise; }
  keeper(): MachineGitLfsKeeper {
    const missing = new Set<string>();
    const done = () => { if (missing.size) return; this.answered.resolve(); this.answered = Promise.withResolvers<void>(); };
    return {
      keep: async asked => {
        let used = 0;
        const kept = asked.filter(({ size }) => { if (used + size > this.maxBytes) return false; used += size; return true; });
        missing.clear();
        for (const { oid } of kept) if (!this.objects.has(oid)) missing.add(oid);
        const stored = kept.filter(({ oid }) => !missing.has(oid));
        done();
        return { kept, stored };
      },
      put: async (object, source) => {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        for await (const chunk of source) chunks.push(Uint8Array.from(chunk));
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        this.objects.set(object.oid, bytes);
        this.uploads.push(new TextDecoder().decode(bytes));
        missing.delete(object.oid);
        done();
      },
    };
  }
}
/** A machine with the workspace checked out, running the real executor. `position` picks one of its repositories. */
export interface Machine {
  name: string;
  checkout: string;
  folders: string[];
  faults: Faults;
  /** The commits asked of the cloud's repository, in order. */
  fetched: string[];
  /** The versions the cloud made of a snapshot sent from here with nothing to merge into. */
  own: Set<string>;
  /** What each failed `syncNow` said. */
  problems: string[];
  /** A command that changes nothing: what is on disk is sent, and the cloud's version taken, before and after it. What the
   * agent reads: `done`, and what the machine adds. */
  bash(): Promise<string>;
  /** Sync now. A failure is this machine's to show, and is kept in `problems`. */
  syncNow(): Promise<void>;
  /** Discard changes: this machine's unsent ones go into a backup, and its files back to the last synced version. No
   * backup when there was nothing to discard. `leftHere`: the large files it left as they are. */
  discard(): Promise<{ backup: Backup | null; leftHere?: string[] }>;
  /** Puts what a backup holds back as unsent changes, and sends them. The paths both changed. */
  restore(backup: Backup): Promise<string[]>;
  /** The notice that the cloud has another version. */
  refresh(): Promise<void>;
  stop(): Promise<void>;
  start(): Promise<void>;
  /** The workspace is archived: the machine lets go of its checkout and removes the folder, or keeps it. What it says. */
  archive(): Promise<string>;
  /** The machine stops and loses its record of the checkout, whose folder stays, as after an installation anew. */
  forget(): Promise<void>;
  /** The archived workspace is active again and in use on this machine, by an attachment of its own. */
  restored(): Promise<void>;
  /** What the machine says would be lost with its disk. */
  lost(): Promise<string | null>;
  failure(): string | null;
  /** What `sync` says of this machine. */
  status(): Promise<z.infer<typeof RuntimeSyncMachineStatusSchema>>;
  /** What this machine last told the cloud of its checkout. */
  reported(): RuntimeCacheObservation | null;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  /** Time passes until large files that nobody committed have come to rest, or `milliseconds` have, and the cloud has
   * answered and holds what it took. */
  rest(milliseconds?: number): Promise<void>;
  /** What the executor's journal says of a repository. */
  journal(position?: number): JournalRow;
  /** The files, index and HEAD as a snapshot would send them now. */
  state(position?: number): Promise<CheckoutState>;
}
/** `depth`: how many commits of the history the checkout starts with; all of them when absent. `room`: the cloud takes
 * large files that nobody committed. */
export async function machine(root: string, name: string, clouds: readonly Cloud[], objects: Map<string, Uint8Array> = new Map(), depth?: number, room?: Room): Promise<Machine> {
  const home = join(root, name), checkout = join(home, 'spaces', 'project', 'workspace');
  const several = clouds.length > 1;
  const folders = clouds.map((cloud, position) => ({ cloud, repoId: several ? REPOSITORIES[position]!.repoId : undefined, path: several ? join(checkout, REPOSITORIES[position]!.path) : checkout }));
  for (const { cloud, path } of folders) {
    if (!cloud.current) throw new Error('A machine joins a workspace that has a version');
    await mkdir(path, { recursive: true });
    await run(path, 'init', '-q', '-b', 'main');
    await run(path, 'config', `url.${cloud.dir}.insteadOf`, REMOTE);
    await run(path, 'fetch', '-q', '--update-shallow', ...(depth === undefined ? [] : [`--depth=${depth}`]), cloud.dir, `${cloud.current.worktreeCommit}:${VERSIONS}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: path, checkpoint: cloud.current, branch: cloud.current.branch });
  }
  const first = folders[0]!;
  const faults: Faults = { answered: null, loseAnswer: false, obtained: null, offline: false, stalled: false, updating: null, refused: null };
  const fetched: string[] = [], problems: string[] = [], own = new Set<string>();
  let attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', machineId: name, attachmentId: 'attachment', generation: 0, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
  let reported: RuntimeCacheObservation | null = null, archived = false;
  const source = () => {
    if (!several) return null;
    const checkouts = folders.map(({ cloud, repoId }) => ({ repoId, ref: VERSIONS, commit: cloud.current?.worktreeCommit, requiresFiltersOrSubmodules: false, remote: REMOTE, origin: null, checkpoint: cloud.current }));
    return { ref: VERSIONS, commit: first.cloud.current?.worktreeCommit, requiresFiltersOrSubmodules: false, remote: REMOTE, origin: null, checkpoint: first.cloud.current, repositories: REPOSITORIES, checkouts };
  };
  class Client extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') return schema.parse({ assignments: archived ? [] : [{ grant: { attachment, executionSecret: 'secret' }, source: source(), checkpoint: first.cloud.current }] });
      if (operation === 'runtime.attachment.ready') { attachment = { ...attachment, state: 'ready' }; return schema.parse({ attachment }); }
      if (operation === 'runtime.heartbeat') { reported = RuntimeHeartbeatInputSchema.parse(payload).cache ?? null; return schema.parse({ attachment: archived ? { ...attachment, state: 'detached' } : attachment }); }
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: archived ? ['workspace'] : [] });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  class Remote extends ArtifactsGitRemote {
    override async fetchCheckpoint(input: Parameters<ArtifactsGitRemote['fetchCheckpoint']>[0]): Promise<void> {
      if (faults.offline) throw new Error('The repository did not answer');
      if (faults.stalled) {
        const signal = input.watch?.signal, given = Promise.withResolvers<never>();
        signal?.addEventListener('abort', () => given.reject(signal.reason), { once: true });
        await given.promise;
      }
      if (input.commit) fetched.push(input.commit);
      await super.fetchCheckpoint(input);
    }
  }
  const store: GitLfsStore = {
    has: async object => objects.has(object.oid),
    put: async (object, bytes) => { objects.set(object.oid, new Uint8Array(await new Response(new ReadableStream({ async start(controller) { for await (const chunk of bytes) controller.enqueue(chunk); controller.close(); } })).arrayBuffer())); },
    get: async object => { const bytes = objects.get(object.oid); return bytes ? (async function* () { yield bytes; })() : null; },
  };
  const access = { store, originEnvironment: async () => ({}), canonicalOrigin: null };
  const clock = new ManualWorktreeClock();
  const start = () => createMachineExecutor({
    environmentRevision: async () => null, environmentRoot: join(home, 'runtime'), managedSpaceRoot: join(home, 'spaces'), machineId: name,
    checkpointClock: clock, checkpointEvents: () => () => {},
    cloud: new Client({ baseUrl: 'https://sync-machines.invalid', userId: 'account', machineId: name, signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new Remote({ credentials: async () => ({ remote: REMOTE, plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }),
    prepareAttachment: async () => {}, lifecycleRetired: async () => false, originEnvironment: async () => ({}), upToDate: () => faults.updating?.() ?? null,
    machineName: async () => `${name[0]?.toUpperCase()}${name.slice(1)}'s laptop`,
    operations: { bash: async () => [{ type: 'text', text: 'done' }] },
    lfs: {
      read: async () => { const { obtained } = faults; faults.obtained = null; await obtained?.(); return access; },
      publish: async () => access,
      ...room ? { keeper: () => room.keeper() } : {},
    },
    commitSnapshot: async (_local, candidate, previous, _signal, repoId) => {
      if (faults.refused) throw faults.refused;
      const target = folders.find(folder => folder.repoId === repoId) ?? first;
      const accepted = await target.cloud.commit(candidate, previous);
      if (target.cloud.adopted.get(accepted.worktreeCommit) === candidate.worktreeCommit) own.add(accepted.worktreeCommit);
      const { answered, loseAnswer } = faults;
      faults.answered = null; faults.loseAnswer = false;
      await answered?.();
      if (loseAnswer) throw new Error('The answer did not arrive');
      return accepted;
    },
  });
  let runtime = await start();
  await clock.until(runtime.sync(), 60_000);
  if (attachment.state !== 'ready') throw new Error(`${name} did not attach: ${runtime.journal.attachment(attachment.attachmentId)?.attachment.failure?.message}`);
  const execute = async (tool: string, args: Record<string, string>) => {
    const id = crypto.randomUUID();
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: name, attachmentId: attachment.attachmentId, generation: attachment.generation, conversationId: 'main', conversationKind: 'main',
      taskId: id, requestId: id, attemptId: id, tool, args, snapshot: first.cloud.current, replay: 'unsafe', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    return clock.until(runtime.executor.execute(dispatch, new AbortController().signal), 60_000);
  };
  /** What the machine answers, as JSON; a failed answer throws. */
  const syncMachine = async (args: Record<string, string>): Promise<unknown> => {
    const result = await execute('sync_machine', args), [content] = result.content;
    if (result.status === 'failed') throw new Error(result.error.message);
    if (content?.type !== 'text') throw new Error('The machine answered with no text');
    return JSON.parse(content.text);
  };
  return {
    name, checkout, faults, fetched, problems, own,
    folders: folders.map(folder => folder.path),
    bash: async () => { const [content] = (await execute('bash', { command: 'true' })).content; return content?.type === 'text' ? content.text : ''; },
    syncNow: async () => { try { await syncMachine({ op: 'capture' }); } catch (error) { problems.push(String(error)); } },
    // A sync follows a discard by itself; the notice's waits for it.
    discard: async () => {
      const { backup, error, leftHere } = RuntimeSyncMachineDiscardSchema.parse(await syncMachine({ op: 'discard' }));
      if (error) throw new Error(error);
      await clock.until(runtime.refreshWorkspace('workspace'), 60_000);
      return { backup, leftHere };
    },
    restore: async backup => {
      const { mergeConflicts } = RuntimeSyncMachineRestoreSchema.parse(await syncMachine({ op: 'restore', ...backup, baseRef: VERSIONS }));
      await clock.until(runtime.refreshWorkspace('workspace'), 60_000);
      return mergeConflicts;
    },
    refresh: () => clock.until(runtime.refreshWorkspace('workspace'), 60_000),
    stop: () => clock.until(runtime.close(), 60_000),
    start: async () => { runtime = await start(); await clock.until(runtime.sync(), 60_000); },
    archive: async () => {
      const said = Promise.withResolvers<string>(), hear = (tag: unknown, text: unknown) => { if (tag === '[runtime-retire]') said.resolve(String(text)); };
      const spies = [spyOn(console, 'warn').mockImplementation(hear), spyOn(console, 'log').mockImplementation(hear), spyOn(console, 'error').mockImplementation(hear)];
      archived = true;
      try { await clock.until(runtime.sync(), 60_000); return await clock.until(said.promise, 60_000); } finally { for (const spy of spies) spy.mockRestore(); }
    },
    lost: async () => (await clock.until(runtime.lostWithDisk(), 60_000))?.message ?? null,
    forget: async () => {
      await clock.until(runtime.close(), 60_000);
      await rm(join(home, 'runtime'), { recursive: true });
      for (const { path } of folders) await rm(join(path, '.git', 'gitspace-replica-base.json'));
      attachment = { ...attachment, state: 'attaching' };
    },
    restored: async () => {
      archived = false;
      attachment = { ...attachment, attachmentId: crypto.randomUUID(), generation: attachment.generation + 1, state: 'attaching' };
      await clock.until(runtime.sync(), 60_000);
    },
    failure: () => runtime.journal.attachment(attachment.attachmentId)?.attachment.failure?.message ?? null,
    status: async () => RuntimeSyncMachineStatusSchema.parse(await syncMachine({ op: 'status' })),
    reported: () => reported,
    read: path => readFile(join(checkout, path), 'utf8'),
    write: async (path, content) => { await mkdir(join(checkout, path, '..'), { recursive: true }); await writeFile(join(checkout, path), content); },
    rest: async (milliseconds = LARGE_FILE_REST_MS) => {
      if (!room) throw new Error('This cloud takes no large files that nobody committed');
      const answered = room.next();
      clock.advance(milliseconds);
      await clock.until(answered, 60_000);
      await setImmediate();
    },
    journal: (position = 0) => {
      const database = new Database(join(home, 'runtime', 'executor', 'snapshots.sqlite'), { readonly: true });
      try {
        const row = z.object({ committed: z.string().nullable(), pending: z.string().nullable(), pending_install: z.string().nullable() }).parse(database.query('SELECT committed,pending,pending_install FROM snapshots ORDER BY attachment LIMIT 1 OFFSET ?').get(position));
        return {
          committed: row.committed === null ? null : RuntimeGitCheckpointSchema.parse(JSON.parse(row.committed)),
          pending: row.pending !== null,
          pendingInstall: row.pending_install === null ? null : z.object({ from: RuntimeGitCheckpointSchema, target: RuntimeGitCheckpointSchema }).parse(JSON.parse(row.pending_install)),
        };
      } finally { database.close(); }
    },
    state: async (position = 0) => {
      const { worktreeTree, indexTree, headCommit, branch, lfs } = await readGitWorktreeSnapshot(folders[position]!.path, 'workspace');
      return { worktreeTree, indexTree, headCommit, branch, heldBack: lfs?.heldBack ?? [] };
    },
  };
}

/** A folder for one test, with `clouds` repositories holding `files` and one empty checkout to seed them from. */
export async function workspace(files: Record<string, string>, options: { clouds?: number; form?: 'own' | 'other' } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitspace-sync-machines-')));
  const clouds: Cloud[] = [];
  for (let position = 0; position < (options.clouds ?? 1); position++) {
    const cloud = new Cloud(join(root, `cloud-${position}.git`), options.form), seed = join(root, `seed-${position}`);
    await cloud.init();
    await run(root, 'init', '-q', '-b', 'main', seed);
    for (const [path, content] of Object.entries(files)) { await mkdir(join(seed, path, '..'), { recursive: true }); await writeFile(join(seed, path), content); }
    await run(seed, 'add', '.');
    await run(seed, 'commit', '-q', '-m', 'Storefront');
    await cloud.seed(seed);
    clouds.push(cloud);
  }
  return { root, clouds, cloud: clouds[0]!, close: () => rm(root, { recursive: true, force: true }) };
}

let revision = 0;
/** A snapshot of `repositoryPath`, sent to `cloud` as a machine sends it. `lfs` replaces the lists it would send. */
export async function send(repositoryPath: string, cloud: Cloud, previous: GitIntermediateCheckpoint | null, lfs?: GitIntermediateCheckpoint['lfs']) {
  const captured = await createGitIntermediateCheckpoint({ repositoryPath, spaceId: 'workspace', captureId: 'machine', revision: ++revision, checkpointRef: 'refs/gitspace/spaces/machine/snapshot', committedLfs: previous?.lfs, version: previous });
  const sent = lfs ? { ...captured, lfs } : captured;
  await run(repositoryPath, 'push', '-q', '-f', '--no-verify', cloud.dir, `${sent.checkpointRef}:${sent.checkpointRef}`);
  return { sent, accepted: await cloud.commit(sent, previous?.worktreeCommit ?? null) };
}
