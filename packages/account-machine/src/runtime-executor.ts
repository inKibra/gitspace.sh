import { timeoutSignal } from './timeout-signal.js';
import { mkdir, chmod, lstat, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { ExecutorJournal, MachineExecutor, MachineBrowser, runSupervisorCommand, prepareMachineAttachment, checkpointRepository, checkpointRepositories, extraRepoId, isOwnFolder, workspaceTempDir, workspaceTempRoot, type CheckoutRepository, type MachineBrowserOptions, type MachineExecutorOptions } from '@gitspace/runtime-machine';
import { createTrashReaper, discoverDiskCheckouts, killPathsProcesses, moveToTrash } from './checkout-gc.js';
import { listedPathOf, locate } from '@gitspace/protocol/workspace-repositories';
import { RuntimeGitCheckpointSchema, RuntimeAssignmentSchema, RuntimeAssignmentsResultSchema, RuntimeAttachmentReadyResultSchema, RuntimeHeartbeatInputSchema, RuntimeBrowserPublicKeySchema, RuntimeCacheObservationSchema, RuntimeJsonSchema, RuntimeRetiredCheckoutsResultSchema, KEPT_FILES_MAX, browserUnbase64, verifyRuntimeBrowserAuthorization, RuntimeSyncMachineArgumentsSchema, RuntimeSyncMachineCaptureSchema, RuntimeSyncMachineDiffSchema, RuntimeSyncMachineDiscardSchema, RuntimeSyncMachineRestoreSchema, RuntimeSyncMachineStatusSchema, type RuntimeToolDispatch, type RuntimeAttachment, type RuntimeAttachmentFailure, type RuntimeCacheObservation, type RuntimeKeptFiles, type RuntimeOnlyHereFiles, type RuntimeWaitingFiles } from '@gitspace/protocol-runtime';
import { z } from 'zod';
import type { CloudRuntimeClient } from './cloud-runtime-client.js';
import { Database } from 'bun:sqlite';
import { IncrementalGitSnapshots, UnchangedSnapshots, createGitIntermediateCheckpoint, gitCheckoutUnsyncedWork, gitRefsBeyond, gitTreeChanges, gitTreePatch, readGitCheckpointInputStamp, readGitWorktreeSnapshot, resetGitWorktree, mergeGitBackupIntoWorktree, deleteGitRef, restoreGitIntermediateCheckpoint, applyGitCacheCheckpoint, buildAcceptedVersion, gitCheckpointIncludes, readGitCacheBase, sameGitState, saveGitCacheBase } from './git-checkpoint.js';
import { GitCheckpointError } from './git-command.js';
import { waitingFiles, waitingName } from './git-waiting-files.js';
import { MachineHoldsWork, type MachineOnlyWork } from '@gitspace/protocol/machine-discard';
import type { GitIntermediateCheckpoint, GitTreeChange, KeptGitFile } from './git-checkpoint.js';
import { artifactsPublicationRejection, repositoryBindingOf, type ArtifactsGitRemote } from './artifacts-git-remote.js';
import { createHistoryRepairs } from './missing-history.js';
import { spaceGitCheckpointRef } from '@gitspace/protocol-workspace';
import type { LocalAttachment, ExecutorOperationHandler, ExecutorContent, MachineToolOptions } from '@gitspace/runtime-machine';
import { createArtifactsCredentialHelper } from './artifacts-credential-helper.js';
import { daemonClientForProject } from '@gitspace/supervisor';
import { checkoutGitLfs, gitLfsDiverged, gitLfsHeldHere, gitLfsHeldOf, gitLfsPointerFiles, gitLfsRestoreReceipt, hydrateGitLfs, requireGitLfs, uncommittedLfsSource, type MachineGitLfsAccess, type UncommittedLfsObject } from './git-lfs.js';
import { LargeFileUploads } from './large-file-uploads.js';
import { gitWorktreeClock, gitWorktreeEvents, watchGitWorktree, type GitWorktreeClock, type GitWorktreeEvents } from './git-worktree-watch.js';
import { coalesced } from './coalesced.js';
import { originCachePath } from './project-lifecycle.js';

type RuntimeAssignment = z.infer<typeof RuntimeAssignmentSchema>;
const PendingSnapshotSchema = z.object({ checkpoint: RuntimeGitCheckpointSchema, base: z.string().nullable() });

/** Names the attachment operation a failure interrupted, so the recorded failure says what failed. */
class AttachmentOperationFailure extends Error {
  constructor(readonly operation: RuntimeAttachmentFailure['operation'], cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
/** A sync failure already recorded for its repository (`recordSyncFailure`). */
class RecordedSyncFailure extends AttachmentOperationFailure {}
const failedDuring = (operation: RuntimeAttachmentFailure['operation']) => (error: unknown): never => {
  throw error instanceof AttachmentOperationFailure ? error : new AttachmentOperationFailure(operation, error);
};
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** An observation change waits this long, so a burst of commands or setup steps costs one report. */
const OBSERVATION_SETTLE_MS = 1_000;
/** How long closing waits for in-flight work, well inside the 120 s a replacement allows a generation to stop. */
const CLOSE_GRACE_MS = 30_000;
/** A failed attach is tried again after this pause, twice as long after each further failure, up to the maximum, for
 * at most `ATTACH_RETRY_ATTEMPTS` tries (about 45 minutes): each read of the assignments wakes the workspace in the
 * cloud. A notice or an agent's use of the workspace reads them sooner, and after the last try. */
const ATTACH_RETRY_FIRST_MS = 15_000;
const ATTACH_RETRY_MAX_MS = 15 * 60_000;
const ATTACH_RETRY_ATTEMPTS = 8;
/** LFS files without their contents that a checkout's problem names; the rest are counted. */
const POINTER_FILES_NAMED = 5;
/** The first wait before retrying a failed sync, and the longest it doubles to. */
const SYNC_RETRY_FIRST_MS = 5_000;
const SYNC_RETRY_MAX_MS = 300_000;
/** Automatic attempts a failing sync gets, to send or to receive (about 10 minutes on that backoff), before it waits for
 * an edit, a newer cloud version or an explicit sync: each attempt wakes the workspace in the cloud. */
const SYNC_RETRY_ATTEMPTS = 8;
/** Checkout states no retry can change; sync waits for the edit (or explicit sync) that repairs them. */
const PERMANENT_SYNC_FAILURES = [/\bunmerged\b/u, /ref HEAD is not a symbolic ref/u, /HEAD must name a branch/u];
const lastingSyncFailure = (error: unknown): boolean => artifactsPublicationRejection(error) !== null || PERMANENT_SYNC_FAILURES.some(pattern => pattern.test(message(error)));
/** How long a command's answer waits to learn which files its failed sync left out, and how many it names. */
const LEFT_OUT_LOOK_MS = 5_000;
const LEFT_OUT_NAMED = 3;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** How long a released checkout that stayed goes before the machine asks about it again: one kept for work in it unsent,
 * or one whose workspace was still active when no machine-wide read comes first. */
const RETIRE_RECHECK_MS = 60 * 60_000;
/** How long an assignments read may take: the machine's, and one workspace's. Inside the machine-wide read the cloud
 * gives each workspace 15 s and reports one that misses it unavailable. */
const ASSIGNMENTS_READ_DEADLINES = { machine: 45_000, workspace: 20_000 };
/** How long attaching a checkout may take, from the start of the attempt to announcing it ready. */
const ATTACH_DEADLINE_MS = 30 * 60_000;
/** How long the cloud may take to commit a published snapshot. It commits after every base-branch change and cloud
 * edit queued before the snapshot, and finishes a commit whether or not the machine still waits: committing the same
 * snapshot again returns that commit. */
const SNAPSHOT_COMMIT_MS = 5 * 60_000;
/** How long a capture of a ready checkout may take to send its changes when its caller gives no deadline of its own.
 * Past it the capture is dropped, killing its git processes, and the failure is retried like any failed sync. */
const PUBLISH_DEADLINE_MS = 30 * 60_000;
const duration = (ms: number) => ms % 60_000 ? `${ms / 1000} s` : `${ms / 60_000} minutes`;

/** One workspace, named as the cloud addresses it. */
export type WorkspaceIdentity = { projectId: string; workspaceId: string };
/** Nothing here polls the cloud: `sync` reads the machine's assignments (startup, every relay connection, retries of
 * failed attaches) or, given a workspace, that workspace's (each `assignments` notice naming it, each use of it), and
 * `refreshWorkspace` reads one workspace's cloud version (every `workspace.snapshot` notice). */
export type MachineExecutorRuntime = { executor: MachineExecutor; journal: ExecutorJournal; sync(workspace?: WorkspaceIdentity): Promise<void>; refreshWorkspace(workspaceId: string): Promise<void>; drainWorkspace(workspaceId: string): Promise<void>; useWorkspace(workspaceId: string): Promise<void>;
  /** What would be lost with this machine's disk: changes that could not be sent, large files no commit holds. Null when nothing. */
  lostWithDisk(): Promise<MachineHoldsWork | null>;
  working(): string[]; idle(): Promise<void>; close(): Promise<void> };
export async function createMachineExecutor(options: {
  environmentRoot: string; machineId: string; cloud: CloudRuntimeClient;
  managedSpaceRoot?: string;
  gitRemote: ArtifactsGitRemote;
  lfs?: MachineGitLfsAccess;
  /** What people call this machine, for what a command's answer says of it. */
  machineName?(): Promise<string>;
  operations?: Record<string, ExecutorOperationHandler>;
  /** The project's current saved Environment revision's command environment, for agent commands. */
  environmentRevision: MachineToolOptions['environmentRevision'];
  storeImage?: MachineExecutorOptions['storeImage'];
  browser?: Pick<MachineBrowserOptions, 'enabled' | 'services'>;
  /** `repoId` names the workspace repository the checkpoint belongs to; absent for the first. */
  commitSnapshot(local: LocalAttachment, checkpoint: GitIntermediateCheckpoint, previousWorktreeCommit: string | null, signal: AbortSignal, repoId?: string): Promise<GitIntermediateCheckpoint>;
  prepareAttachment(local: LocalAttachment, signal: AbortSignal, progress: (step: RuntimeCacheObservation['setup'][number]) => Promise<void>): Promise<void>;
  /** Called each time the cloud takes an attached checkout as ready, never waited for. */
  attached?(local: LocalAttachment): void;
  /** The commits of a branch's history (`head`) the cloud lacks (`runtime.history.missing`). */
  missingHistory?(checkout: LocalAttachment, repoId: string, head: string): Promise<readonly string[]>;
  /** Whether the checkout's workspace no longer runs its repository's `.gitspace/lifecycle` scripts
   * (`workspaceLifecycleRetired`). */
  lifecycleRetired(local: LocalAttachment): Promise<boolean>;
  /** Resolves once the machine runs the release it should, or goes on without it; null when it need not wait. Versions
   * from elsewhere wait for it, changes made here are sent. */
  upToDate?(): Promise<void> | null;
  /** How Git reaches remotes other than Artifacts from one repository of a checkout (its origin, its submodules). */
  originEnvironment(checkout: LocalAttachment, target: CheckoutRepository): Promise<Record<string, string>>;
  artifactFsBinary?: string;
  checkpointClock?: GitWorktreeClock;
  checkpointEvents?: GitWorktreeEvents;
  /** Overrides `ASSIGNMENTS_READ_DEADLINES`. */
  assignmentsReadDeadlines?: typeof ASSIGNMENTS_READ_DEADLINES;
  /** Overrides `ATTACH_DEADLINE_MS`. */
  attachDeadlineMs?: number;
  /** Overrides `PUBLISH_DEADLINE_MS`. */
  publishDeadlineMs?: number;
  /** When true (shared team machines), immediately retire archived/deleted checkouts even if dirty worktree files remain. */
  forceRetireArchived?: boolean;
  /** Overrides `workspaceTempRoot`. */
  workspaceTmpRoot?: string;
}): Promise<MachineExecutorRuntime> {
  const directory = join(options.environmentRoot, 'executor');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const journal = new ExecutorJournal(join(directory, 'attempts.sqlite'));
  const credentialHelper = await createArtifactsCredentialHelper(join(directory, 'credentials'), options.cloud);
  const stopping = new AbortController();
  const deadlines = options.assignmentsReadDeadlines ?? ASSIGNMENTS_READ_DEADLINES;
  const forceRetireArchived = options.forceRetireArchived ?? process.env.GITSPACE_FORCE_RETIRE_ARCHIVED === '1';
  const spacesRoot = options.managedSpaceRoot ?? join(options.environmentRoot, 'spaces');
  const workspaceTmpRoot = options.workspaceTmpRoot ?? workspaceTempRoot();
  // The environment root can be on another volume than the checkouts, whose own root is then the place to move them.
  const checkoutTrashRoots = [join(options.environmentRoot, 'trash'), join(spacesRoot, '.gitspace-trash')];
  const tmpTrashRoot = join(workspaceTmpRoot, 'trash');
  const trashReaper = createTrashReaper([...checkoutTrashRoots, tmpTrashRoot], { signal: stopping.signal });
  trashReaper.kick();
  /** Assignment reads and snapshot publications are numbered as they start (`order`), and each assignment read by its
   * read's number: what a read answers can arrive after what a later one found. */
  let order = 0;
  const readOrder = new WeakMap<RuntimeAssignment, number>();
  /** The machine's assignments, or one workspace's; a read past its deadline fails naming what it read. */
  const readAssignments = async (workspace: WorkspaceIdentity | null) => {
    const ms = workspace ? deadlines.workspace : deadlines.machine;
    const what = workspace ? `the assignments of workspace ${workspace.workspaceId}` : 'the machine\'s assignments';
    const started = ++order;
    const read = await options.cloud.call('runtime.assignments', { machineId: options.machineId, ...(workspace ? { workspace } : {}) }, RuntimeAssignmentsResultSchema,
      AbortSignal.any([stopping.signal, timeoutSignal(ms, `Reading ${what} timed out after ${ms / 1000} s`)]));
    for (const assignment of read.assignments) readOrder.set(assignment, started);
    return read;
  };
  const snapshots = new Database(join(directory, 'snapshots.sqlite'));
  snapshots.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS snapshots (attachment TEXT PRIMARY KEY, revision INTEGER NOT NULL, pending TEXT, committed TEXT, pending_install TEXT)');
  if (!snapshots.query<{ name: string }, []>('PRAGMA table_info(snapshots)').all().some(col => col.name === 'pending_install')) {
    snapshots.exec('ALTER TABLE snapshots ADD COLUMN pending_install TEXT');
  }
  snapshots.exec('DROP TABLE IF EXISTS snapshot_rejections; DROP TABLE IF EXISTS attachment_failures');
  // Consecutive failed syncs per checkout, and the cloud version last offered to it: a restart must not hand a failing
  // sync its attempts back.
  snapshots.exec('CREATE TABLE IF NOT EXISTS sync_failures (attachment TEXT PRIMARY KEY, failures INTEGER NOT NULL, incoming TEXT)');
  const resetSyncFailures = (key: string) => { snapshots.query('DELETE FROM sync_failures WHERE attachment=?').run(key); };
  const repairs = createHistoryRepairs(snapshots, stopping.signal);
  /** The snapshot journal's key for one repository of a checkout. `repoId` is absent for the first repository, whose
   * key is the attachment's own, as journaled before workspaces had several repositories. */
  const keyOf = (attachment: RuntimeAttachment, repoId?: string) => repoId === undefined ? `${attachment.attachmentId}:${attachment.generation}` : `${attachment.attachmentId}:${attachment.generation}:${JSON.stringify(repoId)}`;
  const snapshotRow = (key: string) => snapshots.query<{ committed: string | null; pending: string | null; pending_install: string | null }, [string]>('SELECT committed,pending,pending_install FROM snapshots WHERE attachment=?').get(key);
  const committedOf = (key: string) => {
    const row = snapshotRow(key);
    return row?.committed ? RuntimeGitCheckpointSchema.parse(JSON.parse(row.committed)) : null;
  };
  const PendingInstallSchema = z.object({ from: RuntimeGitCheckpointSchema, target: RuntimeGitCheckpointSchema });
  const pendingInstallOf = (key: string) => {
    const row = snapshotRow(key);
    if (!row?.pending_install) return null;
    const parsed = PendingInstallSchema.safeParse(JSON.parse(row.pending_install));
    if (parsed.success) return parsed.data;
    snapshots.query('UPDATE snapshots SET pending_install=NULL WHERE attachment=?').run(key);
    return null;
  };
  /** Drains an accepted cloud merge whose local install was interrupted, so the next capture never uploads against a superseded base. */
  const drainPendingInstall = async (local: LocalAttachment, key: string, signal: AbortSignal, target: CheckoutRepository): Promise<boolean> => {
    const pendingInstall = pendingInstallOf(key);
    if (!pendingInstall) return false;
    await install(local, pendingInstall.from, pendingInstall.target, false, signal, target);
    snapshots.query('UPDATE snapshots SET pending=NULL, pending_install=NULL, committed=? WHERE attachment=?').run(JSON.stringify(pendingInstall.target), key);
    await saveGitCacheBase(target.root, pendingInstall.target);
    synced(local);
    return true;
  };
  /** Makes `sent`, a snapshot the cloud holds, what this repository's next changes are sent on. The cloud merged it into a
   * version the checkout does not take, so that version is installed over it like any other, once it can be. */
  const sendFrom = async (target: CheckoutRepository, key: string, sent: GitIntermediateCheckpoint) => {
    snapshots.query('UPDATE snapshots SET pending=NULL, pending_install=NULL, committed=? WHERE attachment=?').run(JSON.stringify(sent), key);
    await saveGitCacheBase(target.root, sent);
  };
  const captures = new Map<string, IncrementalGitSnapshots>();
  const unchangedSnapshots = new Map<string, UnchangedSnapshots>();
  const captureAborts = new Map<string, AbortController>();
  /** Per repository of a checkout: what its last capture held back, and what sends it. */
  const heldBack = new Map<string, readonly UncommittedLfsObject[]>();
  const uploads = new Map<string, LargeFileUploads>();
  /** Stops a capture stream without waiting for it, since a stuck upload never settles: what it has in flight can no
   * longer save or commit. */
  const dropCapture = (key: string, reason: unknown) => {
    captureAborts.get(key)?.abort(reason);
    captureAborts.delete(key);
    captures.delete(key);
  };
  /** Drops a capture stream for a checkout sync is rewriting. Its pending snapshot is forgotten, with the failures
   * sending it; the files are still on disk for the next capture. */
  const abandonCapture = (key: string) => {
    dropCapture(key, new Error('Capture abandoned by sync'));
    snapshots.query('UPDATE snapshots SET pending=NULL WHERE attachment=?').run(key);
    resetSyncFailures(key);
  };
  const clock = options.checkpointClock ?? gitWorktreeClock;
  const lfs = options.lfs;
  const watchers = new Map<string, { close(): void }>();
  const cacheFor = (local: LocalAttachment): RuntimeCacheObservation => local.attachment.cache ?? RuntimeCacheObservationSchema.parse({ state: 'live', platform: process.platform, lastSyncAt: null, setup: [] });
  const saveCache = (local: LocalAttachment, cache: RuntimeCacheObservation): LocalAttachment => {
    const current = journal.attachment(local.attachment.attachmentId) ?? local;
    const updated = { ...current, attachment: { ...current.attachment, cache } };
    journal.installAttachment(updated);
    observe(updated);
    return updated;
  };
  const synced = (local: LocalAttachment) => {
    saveCache(local, { ...cacheFor(journal.attachment(local.attachment.attachmentId) ?? local), lastSyncAt: new Date().toISOString(), unsent: 0 });
  };
  /** Why a repository of a checkout (its journal key) is out of step, by what fails: `publish`, its changes do not reach
   * the cloud, or `sync`, the cloud's do not reach it. Each stands until that direction works again: a checkout that can
   * send but not receive is still behind, and one repository working says nothing of another. */
  const syncFailures = { publish: new Map<string, RuntimeAttachmentFailure>(), sync: new Map<string, RuntimeAttachmentFailure>() };
  /** Each repository whose cloud version is installed except for LFS files that could not be downloaded. */
  const pointerFailures = new Map<string, RuntimeAttachmentFailure>();
  for (const local of journal.attachments()) {
    const { failure, state } = local.attachment;
    if (state === 'detached' || !failure || (failure.operation !== 'sync' && failure.operation !== 'publish')) continue;
    // Recorded by an earlier process, which names a repository other than the first.
    const targets = checkpointRepositories(local);
    const target = targets.find(item => extraRepoId(local, item) !== undefined && failure.message.startsWith(`${item.repo.path}: `)) ?? targets[0];
    if (target) syncFailures[failure.operation].set(keyOf(local.attachment, extraRepoId(local, target)), failure);
  }
  /** Each repository's newest cloud version known here, installed or not, and the `order` of the read or publication that
   * told of it: every attempt installs it. */
  const newest = new Map<string, { version: GitIntermediateCheckpoint; order: number }>();
  /** Notes a version told of by the read or publication numbered `told`, unless a later one told of another. */
  const learn = (key: string, version: GitIntermediateCheckpoint, told: number) => {
    if ((newest.get(key)?.order ?? 0) <= told) newest.set(key, { version, order: told });
  };
  /** Each repository's last cloud version that failed to install here. `stamp`: the checkout that refused it
   * (`readGitCheckpointInputStamp`), null when something else failed, such as its download. */
  const unapplied = new Map<string, { version: GitIntermediateCheckpoint; stamp: string | null }>();
  /** Puts on the attachment what keeps it out of step, or nothing once nothing does. Other operations' failures stay. */
  const showSyncFailure = ({ attachmentId, generation }: RuntimeAttachment) => {
    const local = journal.attachment(attachmentId);
    if (local?.attachment.generation !== generation) return;
    const keys = checkpointRepositories(local).map(target => keyOf(local.attachment, extraRepoId(local, target)));
    const failure = [syncFailures.sync, syncFailures.publish, pointerFailures].flatMap(failures => keys.flatMap(key => failures.get(key) ?? []))[0];
    const operation = local.attachment.failure?.operation;
    if (failure === undefined && operation !== 'sync' && operation !== 'publish') return;
    const updated = { ...local, attachment: { ...local.attachment, failure: failure ?? null } };
    journal.installAttachment(updated);
    observe(updated);
  };
  /** Records why one repository is out of step, since its first failure, and returns the failure to throw. */
  const recordSyncFailure = (local: LocalAttachment, target: CheckoutRepository, operation: keyof typeof syncFailures, error: unknown): RecordedSyncFailure => {
    const repoId = extraRepoId(local, target);
    const key = keyOf(local.attachment, repoId);
    const at = new Date().toISOString();
    const before = syncFailures[operation].get(key);
    // A repository other than the first is named.
    const failure = { operation, message: `${repoId === undefined ? '' : `${target.repo.path}: `}${message(error)}`.slice(0, 2000), at, since: before?.since ?? before?.at ?? at };
    syncFailures[operation].set(key, failure);
    logFailure(local.attachment.attachmentId, failure, error);
    showSyncFailure(local.attachment);
    return new RecordedSyncFailure(operation, error);
  };
  /** One repository holds `version`. What keeps the newest one out stands unless `version` includes it. */
  const received = async (local: LocalAttachment, target: CheckoutRepository, key: string, version: GitIntermediateCheckpoint | null) => {
    const behind = unapplied.get(key)?.version, known = newest.get(key)?.version;
    if (version && behind && known && behind.worktreeCommit === known.worktreeCommit && known.worktreeCommit !== version.worktreeCommit
      && !await gitCheckpointIncludes(target.root, version, known).catch(() => false)) return;
    // Said before what stood is cleared and before the version counts as held: no report between shows the copy as fine.
    await showPointerFiles(local, target, key);
    unapplied.delete(key);
    if (syncFailures.sync.delete(key)) showSyncFailure(local.attachment);
  };
  /** Installs a cloud version. One that fails is kept for the repository's retries, its failure recorded until that
   * version or a newer one is in. */
  const receive = async <T>(local: LocalAttachment, target: CheckoutRepository, version: GitIntermediateCheckpoint, installing: () => Promise<T>): Promise<T> => {
    const key = keyOf(local.attachment, extraRepoId(local, target));
    let installed: T;
    try { installed = await installing(); }
    catch (error) {
      if (stopping.signal.aborted) throw error;
      const stamp = error instanceof GitCheckpointError ? await readGitCheckpointInputStamp(target.root).catch(() => null) : null;
      unapplied.set(key, { version, stamp });
      throw recordSyncFailure(local, target, 'sync', error);
    }
    await received(local, target, key, version);
    return installed;
  };
  /** Whether the checkout refused `version` and nothing has changed since, so another try would be refused the same way. */
  const stillRefused = async (target: CheckoutRepository, key: string, version: GitIntermediateCheckpoint | undefined): Promise<boolean> => {
    const refused = unapplied.get(key);
    return version !== undefined && refused?.version.worktreeCommit === version.worktreeCommit && refused.stamp !== null && refused.stamp === await readGitCheckpointInputStamp(target.root).catch(() => null);
  };
  /** The files kept aside that are still where they were put. */
  const keptStill = async (local: LocalAttachment): Promise<RuntimeKeptFiles | undefined> => {
    const kept = cacheFor(local).kept;
    if (!kept) return undefined;
    const files = (await Promise.all(kept.files.map(file => lstat(join(local.rootPath, file.kept)).then(() => [file], () => [])))).flat();
    return files.length ? { files, more: kept.more } : undefined;
  };
  /** Records ignored files about to be moved aside, by their workspace paths. */
  const recordKept = async (local: LocalAttachment, target: CheckoutRepository, moved: readonly KeptGitFile[]) => {
    const before = await keptStill(journal.attachment(local.attachment.attachmentId) ?? local) ?? { files: [], more: 0 };
    const files = [...before.files, ...moved.map(file => ({ path: listedPathOf(target.repo, file.path), kept: listedPathOf(target.repo, file.kept) }))];
    const current = journal.attachment(local.attachment.attachmentId) ?? local;
    saveCache(current, { ...cacheFor(current), kept: { files: files.slice(-KEPT_FILES_MAX), more: before.more + Math.max(0, files.length - KEPT_FILES_MAX) } });
  };
  /** The files and folders of a checkout that wait for a person (`holdExposedFiles`), by their workspace paths. */
  const waitingIn = async (local: LocalAttachment): Promise<RuntimeWaitingFiles | undefined> => {
    const files = (await Promise.all(checkpointRepositories(local).map(async target => (await waitingFiles(target.root)).map(file => ({ ...file, path: waitingName(listedPathOf(target.repo, file.path)) }))))).flat();
    return files.length ? { files: files.slice(0, KEPT_FILES_MAX), more: Math.max(0, files.length - KEPT_FILES_MAX) } : undefined;
  };
  /** The large files (Git LFS) of a checkout that it holds back until they are sent or committed, by their workspace
   * paths. */
  const onlyHereIn = async (local: LocalAttachment): Promise<RuntimeOnlyHereFiles | undefined> => {
    const waits = new Set<'sending' | 'full' | 'diverged' | null>();
    const files = (await Promise.all(checkpointRepositories(local).map(async target => {
      const held = await gitLfsHeldHere(target.root), diverged = held.length ? await gitLfsDiverged(target.root) : [];
      if (held.some(file => diverged.includes(file.path))) waits.add('diverged');
      if (held.some(file => !diverged.includes(file.path))) waits.add(uploads.get(keyOf(local.attachment, extraRepoId(local, target)))?.waits ?? null);
      return held.map(file => listedPathOf(target.repo, file.path));
    }))).flat();
    if (!files.length) return undefined;
    const inHome = relative(homedir(), local.rootPath);
    return {
      files: files.slice(0, KEPT_FILES_MAX), more: Math.max(0, files.length - KEPT_FILES_MAX), folder: inHome.startsWith('..') || isAbsolute(inHome) ? local.rootPath : join('~', inHome),
      ...waits.has(null) ? {} : { waits: waits.has('diverged') ? 'diverged' : waits.has('full') ? 'full' : 'sending' },
    };
  };
  const stopFollowing = (local: LocalAttachment) => {
    watchers.get(local.rootPath)?.close();
    watchers.delete(local.rootPath);
  };
  /** Installs `checkpoint` over `previous`: a version offered by the cloud when `incoming`, else what the cloud made of
   * `previous`, a snapshot sent from here. That one is not fetched when it only holds what was sent. */
  const install = async (local: LocalAttachment, previous: GitIntermediateCheckpoint, checkpoint: GitIntermediateCheckpoint, incoming = false, signal?: AbortSignal, target: CheckoutRepository = checkpointRepository(local)) => {
    const { root } = target;
    const own = !incoming && sameGitState(previous, checkpoint);
    // Until this install is recorded, the version the snapshot was taken against is the committed one.
    if (!own || !await buildAcceptedVersion({ repositoryPath: root, previous: committedOf(keyOf(local.attachment, extraRepoId(local, target))), sent: previous, accepted: checkpoint, signal })) {
      if (own) console.info(JSON.stringify({ event: 'own_version_fetched', attachmentId: local.attachment.attachmentId, repository: target.repo.repoId, commit: checkpoint.worktreeCommit }));
      await options.gitRemote.fetchCheckpoint({ binding: repositoryBindingOf(local, target.repo), repositoryPath: root, checkpointRef: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit, watch: { signal } });
    }
    if (incoming && await gitCheckpointIncludes(root, previous, checkpoint)) return false;
    await applyGitCacheCheckpoint({ repositoryPath: root, previous, checkpoint, lfs: await lfs?.read(local, target), keep: files => recordKept(local, target, files), signal });
    return true;
  };
  const publishMs = options.publishDeadlineMs ?? PUBLISH_DEADLINE_MS;
  /** Waits while this machine may have to update before it takes what others changed (`upToDate`), or until `sooner`. */
  const versionsMayCome = async (signal: AbortSignal = stopping.signal, sooner?: Promise<void>): Promise<void> => {
    const updated = options.upToDate?.();
    if (!updated) return;
    const ended = Promise.withResolvers<never>(), end = () => ended.reject(signal.reason);
    signal.addEventListener('abort', end, { once: true });
    if (signal.aborted) end();
    try { await Promise.race([updated, ended.promise, ...sooner ? [sooner] : []]); } finally { signal.removeEventListener('abort', end); }
  };
  /** The syncs before and after commands. A command would run on old files, so none waits for an update, nor does an
   * install it queues behind. */
  let forCommands = 0, commanded = Promise.withResolvers<void>();
  const forCommand = async (sync: () => Promise<unknown>): Promise<void> => {
    forCommands++;
    commanded.resolve();
    commanded = Promise.withResolvers<void>();
    try { await sync(); } finally { forCommands--; }
  };
  const installsMayCome = async (signal?: AbortSignal) => { if (forCommands === 0) await versionsMayCome(signal, commanded.promise); };
  /** Has the large files the last capture held back sent (`LargeFileUploads`). */
  const upload = (local: LocalAttachment, target: CheckoutRepository, key: string) => {
    const objects = heldBack.get(key) ?? [], keeper = lfs?.keeper;
    let entry = uploads.get(key);
    if (!entry) {
      if (!keeper || !objects.length) return;
      entry = new LargeFileUploads({
        keeper: keeper(local, target),
        source: (object, signal) => uncommittedLfsSource(target.root, object, signal),
        schedule: (milliseconds, action) => clock.schedule(milliseconds, action),
        answered: arrived => {
          const current = journal.attachment(local.attachment.attachmentId);
          if (current?.attachment.state !== 'ready') return;
          if (!arrived) return observe(current);
          captures.get(key)?.recapture();
          void keepSyncing(current, undefined, [target]).catch((error: unknown) => console.error('[runtime-sync]', local.attachment.attachmentId, message(error)));
        },
      });
      uploads.set(key, entry);
    }
    entry.want(objects);
  };
  /** Sends what changed in one repository of the checkout, the first unless `target` names another. A capture still
   * running when `deadline` ends, `publishMs` without one, is dropped without waiting for it, which stops the git and
   * cloud calls it runs; the snapshot it journaled is sent by the next capture. */
  const capture = async (local: LocalAttachment, deadline?: AbortSignal, target: CheckoutRepository = checkpointRepository(local), immediate = false): Promise<GitIntermediateCheckpoint | null> => {
    if (local.attachment.state === 'detached') return null;
    stopping.signal.throwIfAborted();
    deadline?.throwIfAborted();
    const signal = deadline ?? timeoutSignal(publishMs, `Sending the checkout's changes took longer than ${duration(publishMs)}`);
    const repoId = extraRepoId(local, target);
    const key = keyOf(local.attachment, repoId);
    const binding = repositoryBindingOf(local, target.repo);
    let stream = captures.get(key);
    if (!stream) {
      snapshots.query('INSERT OR IGNORE INTO snapshots (attachment, revision) VALUES (?, ?)').run(key, Date.now());
      const abort = new AbortController();
      captureAborts.set(key, abort);
      const streamSignal = AbortSignal.any([stopping.signal, abort.signal]);
      const repeats = unchangedSnapshots.get(key) ?? new UnchangedSnapshots();
      unchangedSnapshots.set(key, repeats);
      stream = new IncrementalGitSnapshots({
        repositoryPath: target.root,
        spaceId: local.attachment.workspaceId,
        captureId: `cache-${createHash('sha256').update(`${options.machineId}:${key}`).digest('hex')}`,
        lfs: lfs && (publicationId => lfs.publish(local, publicationId, target)),
        uncommitted: objects => { heldBack.set(key, objects); },
        unchangedSnapshots: repeats,
        // One full second of stable dirty-path metadata coalesces editor bursts.
        settleWindowMs: 1000,
        clock: options.checkpointClock,
        signal: streamSignal,
        allocateRevision: async () => {
          const row = snapshots.query<{ revision: number }, [string]>('UPDATE snapshots SET revision=revision+1 WHERE attachment=? RETURNING revision').get(key);
          if (!row) throw new Error('Snapshot journal row missing');
          return row.revision;
        },
        loadPending: async () => {
          const row = snapshotRow(key);
          if (!row?.pending) return null;
          const pending = PendingSnapshotSchema.safeParse(JSON.parse(row.pending));
          if (pending.success) return pending.data;
          // A pending row from before bases were recorded cannot be committed safely; the checkout is recaptured.
          snapshots.query('UPDATE snapshots SET pending=NULL WHERE attachment=?').run(key);
          return null;
        },
        loadCommitted: async () => committedOf(key),
        savePending: async pending => { snapshots.query('UPDATE snapshots SET pending=? WHERE attachment=?').run(JSON.stringify(pending), key); },
        clearPending: async () => { snapshots.query('UPDATE snapshots SET pending=NULL WHERE attachment=?').run(key); },
        publish: (checkpoint, committed) => options.gitRemote.publishCheckpoint({
          binding, repositoryPath: target.root, checkpointRef: checkpoint.checkpointRef, headCommit: checkpoint.headCommit, remoteHead: committed?.headCommit ?? null, watch: { signal: streamSignal },
        }),
        commit: async (checkpoint, base) => {
          const started = ++order;
          const accepted = await options.commitSnapshot(local, checkpoint, base, AbortSignal.any([streamSignal, timeoutSignal(SNAPSHOT_COMMIT_MS, `The cloud did not commit the snapshot within ${duration(SNAPSHOT_COMMIT_MS)}`)]), repoId);
          // The cloud merged this into its version of the moment, which every version told of before is part of.
          learn(key, accepted, started);
          // The changes arrived: installing what they were merged into has its own attempts.
          snapshots.query('UPDATE sync_failures SET failures=0 WHERE attachment=?').run(key);
          if (accepted.worktreeCommit !== checkpoint.worktreeCommit) {
            // Journaled before the install, so one a stopped process leaves half way is finished (`drainPendingInstall`).
            snapshots.query('UPDATE snapshots SET pending=NULL, pending_install=? WHERE attachment=?').run(JSON.stringify({ from: checkpoint, target: accepted }), key);
            try {
              await receive(local, target, accepted, async () => {
                if (!sameGitState(checkpoint, accepted)) await installsMayCome(streamSignal);
                return install(local, checkpoint, accepted, false, streamSignal, target);
              });
            }
            catch (error) {
              if (!streamSignal.aborted) await sendFrom(target, key, checkpoint);
              throw error;
            }
          }
          snapshots.query('UPDATE snapshots SET pending=NULL, pending_install=NULL, committed=? WHERE attachment=?').run(JSON.stringify(accepted), key);
          await saveGitCacheBase(target.root, accepted);
          await received(local, target, key, accepted);
          synced(local);
          return accepted;
        },
      });
      captures.set(key, stream);
    }
    try {
      const { promise: ended, reject } = Promise.withResolvers<never>();
      const end = () => {
        if (captures.get(key) === stream) dropCapture(key, signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener('abort', end, { once: true });
      let checkpoint: GitIntermediateCheckpoint;
      try { checkpoint = await Promise.race([stream.capture({ immediate }), ended]); }
      finally { signal.removeEventListener('abort', end); }
      if (syncFailures.publish.delete(key)) showSyncFailure(local.attachment);
      upload(local, target, key);
      return checkpoint;
    } catch (error) {
      if (stopping.signal.aborted) throw error;
      // The changes arrived; installing what the cloud merged them into failed, and `receive` recorded that.
      if (error instanceof RecordedSyncFailure) {
        if (syncFailures.publish.delete(key)) showSyncFailure(local.attachment);
        throw error;
      }
      // Every failure is the checkout's problem until a capture succeeds, not only a rejection: an internal error or a
      // timeout that repeats forever otherwise reached only this machine's log while the status said all was sent.
      throw recordSyncFailure(local, target, 'publish', error);
    }
  };
  /** Says which files of a repository hold only their LFS pointer. With `held`, the version the checkout holds, they are
   * downloaded first. */
  const showPointerFiles = async (local: LocalAttachment, target: CheckoutRepository, key: string, held?: GitIntermediateCheckpoint, signal?: AbortSignal) => {
    let paths = await gitLfsPointerFiles(target.root);
    if (paths.length && held) {
      await hydrateGitLfs(target.root, [held.worktreeCommit], held.lfs, await lfs?.read(local, target), signal);
      paths = await checkoutGitLfs(target.root, held.worktreeCommit, held.lfs?.heldBack.map(item => item.path) ?? [], signal);
    }
    if (!paths.length) {
      if (pointerFailures.delete(key)) showSyncFailure(local.attachment);
      return;
    }
    const named = paths.slice(0, POINTER_FILES_NAMED).map(path => listedPathOf(target.repo, path)).join(', ');
    const text = `${paths.length === 1 ? 'A large file holds' : `${paths.length} large files hold`} only a Git LFS pointer on this machine, because the contents could not be downloaded: ${named}${paths.length > POINTER_FILES_NAMED ? ` and ${paths.length - POINTER_FILES_NAMED} more` : ''}. Retry sync to try again.`.slice(0, 2000);
    const before = pointerFailures.get(key);
    if (before?.message === text) return;
    const at = new Date().toISOString();
    const failure: RuntimeAttachmentFailure = { operation: 'sync', message: text, at, since: before?.since ?? at };
    pointerFailures.set(key, failure);
    logFailure(local.attachment.attachmentId, failure, text);
    showSyncFailure(local.attachment);
  };
  const reconciling = new Map<string, Promise<void>>();
  /** Per followed repository of a checkout (its journal key), its automatic attempts: `failed` schedules the next after a
   * failure and returns the failure to report, `waiting` says whether one is scheduled, and `succeeded` ends the wait. */
  const retries = new Map<string, { failed(error: unknown): unknown; waiting(): boolean; succeeded(): void }>();
  /** Publishes one repository's local changes, then applies a cloud version of it: `incoming`, or the newest known
   * (`'newest'`), which also stands in for an `incoming` it includes. One reconciliation per repository of a checkout runs
   * at a time, and each repository's runs apart from the others'. `signal` ending stops the capture and the cloud
   * version's download. */
  const reconcile = (local: LocalAttachment, incoming?: GitIntermediateCheckpoint | 'newest' | null, signal?: AbortSignal, target: CheckoutRepository = checkpointRepository(local), immediate = false): Promise<void> => {
    const key = keyOf(local.attachment, extraRepoId(local, target));
    const prior = reconciling.get(key) ?? Promise.resolve();
    const run = prior.catch(() => {}).then(async () => {
      const base = snapshotRow(key);
      const known = newest.get(key)?.version;
      let version = incoming === 'newest' ? known : incoming ?? undefined;
      if (!base?.committed && !base?.pending && !base?.pending_install && version) throw new Error('Cache reconciliation requires its durable applied base');
      // A merge whose install a stopped process or a deadline cut short is finished before anything is sent, so a capture
      // of its files is never taken for changes made here.
      const interrupted = pendingInstallOf(key);
      if (interrupted) {
        try {
          await receive(local, target, interrupted.target, async () => {
            await installsMayCome(signal);
            return drainPendingInstall(local, key, signal ?? timeoutSignal(publishMs, 'Completing pending snapshot install timed out'), target);
          });
        }
        catch (error) {
          if (stopping.signal.aborted || (unapplied.get(key)?.stamp ?? null) === null) throw error;
          await sendFrom(target, key, interrupted.from);
          version ??= interrupted.target;
        }
      }
      if (version && version.worktreeCommit !== known?.worktreeCommit) {
        if (known && await gitCheckpointIncludes(target.root, known, version).catch(() => false)) version = known;
        else newest.set(key, { version, order: newest.get(key)?.order ?? 0 });
      }
      const before = committedOf(key);
      /** Installs `taken` over `from`; false when the checkout already includes it. */
      const take = async (from: GitIntermediateCheckpoint, taken: GitIntermediateCheckpoint) => {
        if (!await receive(local, target, taken, () => install(local, from, taken, true, signal, target))) return false;
        snapshots.query('UPDATE snapshots SET committed=? WHERE attachment=?').run(JSON.stringify(taken), key);
        await saveGitCacheBase(target.root, taken);
        return true;
      };
      let accepted: GitIntermediateCheckpoint | null;
      try {
        // A snapshot the cloud had not accepted is sent as it was taken; what changed since is sent after it.
        const resending = Boolean(snapshotRow(key)?.pending);
        accepted = await capture(local, signal, target, immediate);
        if (resending) accepted = await capture(local, signal, target, immediate);
      } catch (error) {
        // Local changes the cloud refuses (an oversized file) never reached it, so they must not keep cloud changes out:
        const held = committedOf(key);
        if (version && held && artifactsPublicationRejection(error)) await take(held, version);
        throw error;
      }
      // Only a no-op capture may apply the incoming tip; a publication already merged inside the cloud.
      if (version && accepted && before?.worktreeCommit === accepted.worktreeCommit) {
        if (version.worktreeCommit === accepted.worktreeCommit) await received(local, target, key, accepted);
        else if (await take(accepted, version)) synced(local);
      }
      await showPointerFiles(local, target, key, version && version.worktreeCommit === before?.worktreeCommit ? version : undefined, signal);
    });
    reconciling.set(key, run);
    // A pass that only sent leaves a checkout still behind to its retries.
    void run.then(() => {
      if (syncFailures.sync.has(key)) return;
      resetSyncFailures(key);
      retries.get(key)?.succeeded();
    }, () => {});
    return run.finally(() => { if (reconciling.get(key) === run) reconciling.delete(key); });
  };
  /** Publishes local edits shortly after a repository of the checkout changes. A failed sync is retried after 5 s,
   * doubling to 5 minutes, for `SYNC_RETRY_ATTEMPTS` attempts counted across restarts: a failing cloud sees one attempt
   * per wait, not one per edit, a checkout nobody edits is still retried, and one that keeps failing stops waking the
   * workspace. An attempt sends, then installs the newest cloud version known (`newest`). While sending
   * fails, edits during a wait are held back and captured once a sync succeeds (a retry first re-sends the snapshot
   * the cloud has not accepted); an edit after sync stopped starts it again. A checkout state no retry can change waits
   * for an edit. Each repository is watched, counted and retried on its own, so one failing leaves the others syncing. */
  const follow = async (local: LocalAttachment) => {
    if (watchers.has(local.rootPath)) return;
    const closers: Array<() => void> = [];
    for (const target of checkpointRepositories(local)) {
      const key = keyOf(local.attachment, extraRepoId(local, target));
      let cancel: (() => void) | undefined;
      const retry: { cancel: (() => void) | null; held: boolean } = { cancel: null, held: false };
      const attempt = () => {
        // The journal closes once this process stops; a retry can still be due.
        if (stopping.signal.aborted) return;
        const current = journal.attachment(local.attachment.attachmentId);
        if (current?.attachment.state !== 'ready') return;
        void reconcile(current, 'newest', undefined, target).catch(error => {
          if (artifactsPublicationRejection(error) || stopping.signal.aborted) return;
          if (!(error instanceof RecordedSyncFailure)) console.error('[runtime-cache]', message(error));
          failed(error);
        });
      };
      const failed = (error: unknown): unknown => {
        if (lastingSyncFailure(error)) return error;
        const failures = snapshots.query<{ failures: number }, [string]>('INSERT INTO sync_failures (attachment, failures) VALUES (?, 1) ON CONFLICT (attachment) DO UPDATE SET failures=failures+1 RETURNING failures').get(key)?.failures ?? 1;
        retry.cancel?.();
        retry.cancel = null;
        if (failures < SYNC_RETRY_ATTEMPTS) {
          retry.cancel = clock.schedule(Math.min(SYNC_RETRY_FIRST_MS * 2 ** (failures - 1), SYNC_RETRY_MAX_MS), () => { retry.cancel = null; attempt(); });
          return error;
        }
        // Held edits are on disk and ride along with the next attempt; only a new event starts one.
        retry.held = false;
        const receiving = error instanceof AttachmentOperationFailure && error.operation === 'sync';
        const what = receiving ? 'The cloud\'s changes could not be applied on this machine' : 'Changes on this machine could not be sent';
        const text = `${what} after ${failures} attempts: ${message(error)}. ${receiving ? 'Retry' : 'Edit a file or retry'} sync to try again.`;
        return recordSyncFailure(local, target, receiving ? 'sync' : 'publish', new Error(text, { cause: error }));
      };
      const changed = (cause: 'worktree' | 'git') => {
        if (stopping.signal.aborted) return;
        // A sync that stopped waits for an edit: an editor's `git status` refreshing the index is not one.
        if (cause === 'git' && (snapshots.query<{ failures: number }, [string]>('SELECT failures FROM sync_failures WHERE attachment=?').get(key)?.failures ?? 0) >= SYNC_RETRY_ATTEMPTS) return;
        // Sending works while only the cloud's version fails to install, so an edit goes out at once, unless it must
        // wait for the version its last snapshot was merged into.
        if (retry.cancel && (syncFailures.publish.has(key) || !syncFailures.sync.has(key) || pendingInstallOf(key))) { retry.held = true; return; }
        cancel?.();
        // An edit is a new event: a sync that stopped, or waits for a repair, gets its attempts back. Git metadata alone
        // is not: `git status` rewrites the index, and a failing sync must not refill its attempts from that. A snapshot
        // still pending from the failed sync is sent first, so the edit is held for the capture after it.
        cancel = clock.schedule(200, () => {
          cancel = undefined;
          if (cause === 'worktree') resetSyncFailures(key);
          if (snapshotRow(key)?.pending) retry.held = true;
          attempt();
        });
      };
      const watcher = await watchGitWorktree({
        root: target.root, clock, events: options.checkpointEvents ?? gitWorktreeEvents, changed,
        failed: error => console.error('[runtime-cache-watch]', error.message),
      });
      closers.push(() => { cancel?.(); retry.cancel?.(); retries.delete(key); watcher.close(); });
      if (stopping.signal.aborted) { for (const close of closers) close(); return; }
      retries.set(key, {
        failed, waiting: () => retry.cancel !== null,
        succeeded: () => {
          const held = retry.held;
          retry.cancel?.(); retry.cancel = null; retry.held = false;
          // Edits held during the wait; the success already cleared the count.
          if (held) changed('worktree');
        },
      });
    }
    watchers.set(local.rootPath, { close() { for (const close of closers) close(); } });
  };
  /** What an assignment offers one repository of a checkout: where to acquire it (`source`), the checkpoint a new
   * checkout of it restores (`restore`), and the cloud's current checkpoint of it (`cloud`). The first repository's are
   * the assignment's own fields, which a cloud before `checkouts` also sends; another's are its `checkouts` entry. */
  const offerOf = (assignment: RuntimeAssignment, local: LocalAttachment, target: CheckoutRepository) => {
    if (extraRepoId(local, target) === undefined) return { source: assignment.source, restore: assignment.source?.checkpoint ?? assignment.checkpoint, cloud: assignment.checkpoint };
    const entry = assignment.source?.checkouts?.find(item => item.repoId === target.repo.repoId) ?? null;
    return { source: entry, restore: entry?.checkpoint ?? null, cloud: entry?.checkpoint ?? null };
  };
  /** Sync runs while the attachment is ready: the watchers send local edits as they happen, each sync pass captures
   * what the watchers cannot see (such as ignore-rule changes outside the checkout), and `workspace.snapshot` notices
   * bring cloud changes: each repository's checkpoint in `offered`. Every repository of `targets` (all unless given) is
   * reconciled; one failing does not stop the others, and the first failure is thrown once all have run. */
  const keepSyncing = async (local: LocalAttachment, offered?: RuntimeAssignment, targets: readonly CheckoutRepository[] = checkpointRepositories(local)) => {
    await follow(local);
    const outcomes = await Promise.allSettled(targets.map(async target => {
      const key = keyOf(local.attachment, extraRepoId(local, target));
      const applied = committedOf(key);
      const offer = offered && offerOf(offered, local, target).cloud;
      if (offered && offer) learn(key, offer, readOrder.get(offered) ?? 0);
      const version = newest.get(key)?.version;
      const newer = version && applied && applied.worktreeCommit !== version.worktreeCommit ? version : undefined;
      // A cloud version not offered before is a new event; one offered again (every relay connection re-reads it while
      // local changes keep it from applying) is not.
      if (newer) snapshots.query('INSERT INTO sync_failures (attachment, failures, incoming) VALUES (?, 0, ?) ON CONFLICT (attachment) DO UPDATE SET failures=0, incoming=excluded.incoming WHERE incoming IS NOT excluded.incoming').run(key, newer.worktreeCommit);
      if (offered && !newer && !pendingInstallOf(key)) await received(local, target, key, applied);
      // A version this checkout refused waits for its scheduled attempts, or for the checkout to change.
      const refused = await stillRefused(target, key, newer);
      try {
        await reconcile(local, refused ? undefined : 'newest', undefined, target);
      } catch (error) {
        // Retried like a failed edit sync, so a checkout nobody edits does not keep a failure until its next edit.
        throw stopping.signal.aborted ? error : retries.get(key)?.failed(error) ?? error;
      }
    }));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    // Once everything here is saved, what an earlier release left out of the branch's history follows by itself.
    for (const target of targets) void repairs.check(() => {
      const current = journal.attachment(local.attachment.attachmentId), key = keyOf(local.attachment, extraRepoId(local, target)), head = committedOf(key)?.headCommit;
      if (!options.missingHistory || !head || current?.attachment.state !== 'ready' || current.attachment.generation !== local.attachment.generation) return null;
      const ask = options.missingHistory;
      return {
        key, root: target.root, head, missing: () => ask(local, target.repo.repoId, head),
        send: missing => options.gitRemote.linkHistory({ binding: repositoryBindingOf(local, target.repo), repositoryPath: target.root, workspaceId: local.attachment.workspaceId, head, missing, watch: { signal: stopping.signal } }),
      };
    });
  };
  /** An explicit sync of the first repository is a new event: one whose sync stopped gets its attempts back, and if this
   * one fails too, automatic retries start again from the first wait. */
  const syncNow = async <T>(local: LocalAttachment, run: () => Promise<T>): Promise<T> => {
    const key = keyOf(local.attachment);
    resetSyncFailures(key);
    try { return await run(); }
    catch (error) {
      if (!stopping.signal.aborted) retries.get(key)?.failed(error);
      throw error;
    }
  };
  /** An explicit sync both ways: sends what `targets` hold, and applies the cloud's version, one this checkout refused
   * included. The changes are sent even when the cloud's version cannot be read, which then fails the sync. */
  const syncBothWays = async (local: LocalAttachment, targets: readonly CheckoutRepository[]) => {
    const { projectId, workspaceId, attachmentId, generation } = local.attachment;
    for (const target of targets) {
      const key = keyOf(local.attachment, extraRepoId(local, target));
      resetSyncFailures(key);
      const behind = unapplied.get(key);
      if (behind) unapplied.set(key, { ...behind, stamp: null });
    }
    const read = await readAssignments({ projectId, workspaceId }).then(({ assignments }) => ({ assignments, error: null }), (error: unknown) => ({ assignments: [], error }));
    await keepSyncing(local, read.assignments.find(({ grant: { attachment } }) => attachment.attachmentId === attachmentId && attachment.generation === generation), targets);
    if (read.error !== null) throw read.error;
  };
  /** One read per workspace in flight; a notice during it costs one more read. */
  const snapshotReads = new Map<string, () => Promise<void>>();
  /** Each ready checkout of the workspace reads its assignment and applies a newer cloud version. A version read but not
   * installed is recorded and retried on its own; only a failed read is this one's failure, which its caller retries. */
  const refreshWorkspace = (workspaceId: string): Promise<void> => {
    let read = snapshotReads.get(workspaceId);
    if (!read) {
      read = coalesced(async () => {
        await versionsMayCome();
        for (const local of journal.attachments()) {
          const { attachment } = local;
          if (attachment.workspaceId !== workspaceId || attachment.state !== 'ready' || !checkpointRepositories(local).some(target => committedOf(keyOf(attachment, extraRepoId(local, target))))) continue;
          const result = await readAssignments({ projectId: attachment.projectId, workspaceId });
          const assignment = result.assignments.find(item => item.grant.attachment.attachmentId === attachment.attachmentId && item.grant.attachment.generation === attachment.generation);
          const latest = journal.attachment(attachment.attachmentId);
          if (assignment?.grant.attachment.state === 'ready' && latest?.attachment.generation === attachment.generation && latest.attachment.state === 'ready') {
            await keepSyncing(latest, assignment).catch((error: unknown) => { if (!(error instanceof RecordedSyncFailure)) throw error; });
          }
        }
      });
      snapshotReads.set(workspaceId, read);
    }
    return read();
  };
  const trustedBrowserKeys = new Map<string, Promise<CryptoKey>>();
  const browserDirectory = join(homedir(), '.gitspace-browser-profiles', createHash('sha256').update(options.machineId).digest('hex'));
  const browserRelative = relative(resolve(options.environmentRoot), browserDirectory);
  if (options.browser?.enabled && (!browserRelative || (!browserRelative.startsWith('..') && !isAbsolute(browserRelative)))) throw new Error('Browser profiles must be outside the environment root');
  const browser = new MachineBrowser({
    directory: browserDirectory, enabled: options.browser?.enabled === true, services: options.browser?.services,
    verifyAuthorization: async (authorization, dispatch) => {
      const keyId = JSON.stringify([dispatch.projectId, dispatch.workspaceId, dispatch.attachmentId, dispatch.generation]);
      let trustedKey = trustedBrowserKeys.get(keyId);
      if (!trustedKey) {
        trustedKey = options.cloud.call('runtime.browser.authority', {
          projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, machineId: options.machineId,
          attachmentId: dispatch.attachmentId, generation: dispatch.generation,
        }, RuntimeBrowserPublicKeySchema, AbortSignal.any([stopping.signal, timeoutSignal(10_000, 'The cloud did not send the browser authority key within 10 seconds')]))
          .then(result => crypto.subtle.importKey('raw', browserUnbase64(result.publicKey), 'Ed25519', false, ['verify']));
        trustedBrowserKeys.set(keyId, trustedKey);
        void trustedKey.catch(() => { if (trustedBrowserKeys.get(keyId) === trustedKey) trustedBrowserKeys.delete(keyId); });
      }
      return verifyRuntimeBrowserAuthorization(authorization, dispatch, await trustedKey);
    },
  });
  void browser.recover().catch(error => console.error('[runtime-browser-recovery]', message(error)));
  /** The machine half of `sync`. Reads report an in-flight capture as `pending`; writes stop following first, so none races the snapshot stream.
   * Each op acts on one repository: the one `repo` names, else the one holding a diff's `path`, else the first; a
   * capture without `repo` takes every one. Paths and conflicts in replies are workspace paths. */
  const syncMachine = async (dispatch: RuntimeToolDispatch, local: LocalAttachment): Promise<ExecutorContent> => {
    const args = RuntimeSyncMachineArgumentsSchema.parse(dispatch.args);
    const targets = checkpointRepositories(local);
    const list = targets.map(({ repo }) => repo);
    const located = args.op === 'diff' && args.path !== undefined ? locate(list, args.path) : null;
    const repoId = args.repo ?? located?.repo.repoId;
    const target = repoId === undefined ? targets[0] : targets.find(({ repo }) => repo.repoId === repoId);
    if (!target) throw new Error(repoId === undefined ? `Workspace ${local.attachment.workspaceId} has no repositories` : `Repository ${repoId} is not in the workspace`);
    const { repo, root } = target;
    const key = keyOf(local.attachment, extraRepoId(local, target));
    const reply = (value: unknown): ExecutorContent => [{ type: 'text', text: JSON.stringify(value) }];
    if (args.op === 'capture') {
      const chosen = args.repo === undefined ? targets : [target];
      await syncBothWays(local, chosen);
      const latest = journal.attachment(local.attachment.attachmentId);
      // A kept file the person has dealt with leaves the report.
      if (latest) observe(latest);
      return reply(RuntimeSyncMachineCaptureSchema.parse({
        version: committedOf(key)?.worktreeCommit ?? null,
        conflicts: chosen.flatMap(item => (committedOf(keyOf(local.attachment, extraRepoId(local, item)))?.conflicts ?? []).map(path => listedPathOf(item.repo, path))),
      }));
    }
    const binding = repositoryBindingOf(local, repo);
    /** Git reports paths in the repository; the tool's paths are the workspace's. */
    const inWorkspace = (changes: GitTreeChange[]) => changes.map(change => ({ ...change, path: listedPathOf(repo, change.path) }));
    if (args.op === 'status' || args.op === 'diff') {
      const base = committedOf(key);
      const pending = Boolean(snapshotRow(key)?.pending);
      const current = await readGitWorktreeSnapshot(root, local.attachment.workspaceId, base);
      const { changes, truncated } = await gitTreeChanges(root, base?.worktreeTree ?? EMPTY_TREE, current.worktreeTree, 500);
      if (args.op === 'diff') {
        if (args.path !== undefined && located?.repo.repoId !== repo.repoId) throw new Error(`${args.path} is not in repository ${repo.repoId}`);
        const patch = located ? await gitTreePatch(root, base?.worktreeTree ?? EMPTY_TREE, current.worktreeTree, located.repoPath) : null;
        return reply(RuntimeSyncMachineDiffSchema.parse({ base: base?.worktreeCommit ?? null, unsent: inWorkspace(changes), unsentTruncated: truncated, patch }));
      }
      saveCache(local, { ...cacheFor(journal.attachment(local.attachment.attachmentId) ?? local), unsent: changes.length });
      const onlyHere = (current.lfs?.heldBack ?? []).map(file => listedPathOf(repo, file.path));
      return reply(RuntimeSyncMachineStatusSchema.parse({ base: base?.worktreeCommit ?? null, pending, unsent: inWorkspace(changes), unsentTruncated: truncated, onlyHere, lastSyncAt: cacheFor(local).lastSyncAt, problem: local.attachment.failure?.message ?? null }));
    }
    const base = committedOf(key);
    if (args.op === 'restore') {
      stopFollowing(local);
      abandonCapture(key);
      try {
        await options.gitRemote.fetchCheckpoint({ binding, repositoryPath: root, checkpointRef: args.checkpointRef, commit: args.commit });
        await options.gitRemote.fetchCheckpoint({ binding, repositoryPath: root, checkpointRef: args.baseRef, commit: args.base });
        const current = await readGitWorktreeSnapshot(root, local.attachment.workspaceId, base);
        const merged = await mergeGitBackupIntoWorktree({ repositoryPath: root, current, base: args.base, backup: args.commit, keep: files => recordKept(local, target, files) });
        const accepted = await capture(local, undefined, target);
        return reply(RuntimeSyncMachineRestoreSchema.parse({ restored: inWorkspace(merged.changes), mergeConflicts: merged.conflicts.map(path => listedPathOf(repo, path)), version: accepted?.worktreeCommit ?? null, conflicts: (accepted?.conflicts ?? []).map(path => listedPathOf(repo, path)) }));
      } finally { resumeFollowing(local); }
    }
    // Discard: back the changes up to the cloud store, then reset the checkout to its base.
    if (!base) throw new Error('Nothing has synced on this machine yet, so there is no base to reset to');
    stopFollowing(local);
    abandonCapture(key);
    const checkpointRef = `refs/gitspace/backups/${options.machineId}/${Date.now()}`;
    const publication = await lfs?.publish(local, checkpointRef, target);
    // A published backup keeps its LFS pin; the cloud releases it when the backup is pruned.
    let published = false;
    try {
      const snapshot = await createGitIntermediateCheckpoint({ repositoryPath: root, spaceId: local.attachment.workspaceId, revision: Date.now(), checkpointRef, lfs: publication, version: base });
      const { changes } = await gitTreeChanges(root, base.worktreeTree, snapshot.worktreeTree, 10_000);
      if (!changes.length && snapshot.headCommit === base.headCommit) {
        await deleteGitRef(root, checkpointRef);
        const leftHere = (await gitLfsHeldOf(root, snapshot.worktreeCommit, (snapshot.lfs?.heldBack ?? []).map(file => file.path))).map(path => listedPathOf(repo, path));
        return reply(RuntimeSyncMachineDiscardSchema.parse({ discarded: [], leftHere, backup: null, machineId: options.machineId }));
      }
      // No upload, no discard.
      await options.gitRemote.publishCheckpoint({ binding, repositoryPath: root, checkpointRef, headCommit: snapshot.headCommit, remoteHead: base.headCommit });
      published = true;
      const backup = { checkpointRef, commit: snapshot.worktreeCommit, base: base.worktreeCommit };
      let leftHere: string[];
      try {
        leftHere = (await resetGitWorktree({ repositoryPath: root, current: snapshot, base, lfs: await lfs?.read(local, target), keep: files => recordKept(local, target, files) })).map(path => listedPathOf(repo, path));
      } catch (error) {
        // The backup exists in the cloud either way; report it so it is recorded.
        return reply(RuntimeSyncMachineDiscardSchema.parse({ discarded: [], backup, machineId: options.machineId, error: message(error) }));
      }
      // A capture that started while the checkout was being reset may hold part of the discarded changes.
      abandonCapture(key);
      return reply(RuntimeSyncMachineDiscardSchema.parse({ discarded: inWorkspace(changes), leftHere, backup, machineId: options.machineId }));
    } finally {
      if (!published) await publication?.releasePublication?.();
      resumeFollowing(local);
    }
  };
  const resumeFollowing = (local: LocalAttachment) => {
    const current = journal.attachment(local.attachment.attachmentId) ?? local;
    if (current.attachment.state === 'ready') void keepSyncing(current).catch((error: unknown) => console.error('[runtime-sync]', local.attachment.attachmentId, message(error)));
  };
  /** A sync a command's fence ran failed: the repository's own retries take over, unless one is scheduled already. */
  const fenceFailed = (key: string, tag: string) => (error: unknown) => {
    console.error(tag, message(error));
    const retry = retries.get(key);
    if (!stopping.signal.aborted && retry && !retry.waiting()) retry.failed(error);
  };
  /** The state of each repository, as a tree, whose missing files a command's answer named last. */
  const told = new Map<string, string>();
  /** The end of a command's answer when the sync after it failed or took too long: which files the cloud lacks, since a
   * tool that reads there shows their old contents. Null when it lacks none, or the last answer said so of the same
   * state. */
  const leftOut = async (local: LocalAttachment, failures: readonly { target: CheckoutRepository; error: unknown }[]): Promise<string | null> => {
    const files: string[] = [];
    let news = false, unknown = false;
    for (const { target } of failures) {
      const key = keyOf(local.attachment, extraRepoId(local, target));
      // What the cloud took is there, also while the version it made of that waits to be installed.
      const sent = pendingInstallOf(key)?.from ?? committedOf(key);
      let state: string | null = 'unknown';
      try {
        const now = await readGitWorktreeSnapshot(target.root, local.attachment.workspaceId, sent, timeoutSignal(LEFT_OUT_LOOK_MS, 'Looking for unsent files timed out'));
        const { changes } = await gitTreeChanges(target.root, sent?.worktreeTree ?? EMPTY_TREE, now.worktreeTree, 10_000);
        files.push(...changes.map(change => listedPathOf(target.repo, change.path)));
        state = changes.length ? now.worktreeTree : null;
      } catch { unknown = true; }
      if (state === null) continue;
      news ||= told.get(key) !== state;
      told.set(key, state);
    }
    if (!news) return null;
    const named = files.slice(0, LEFT_OUT_NAMED).join(', '), more = files.length - LEFT_OUT_NAMED;
    const what = unknown ? 'files it changed may not be in the cloud yet' : `${named}${more > 0 ? ` and ${more} more` : ''} ${files.length === 1 ? 'is' : 'are'} not in the cloud yet`;
    const lasting = failures.find(({ error }) => lastingSyncFailure(error));
    return `[GitSpace: the command ran as shown, but ${what}, so read, edit, grep, find and code_search may show an old version until GitSpace has sent it, ${lasting ? `which needs a change first: ${message(lasting.error).replace(/\.$/u, '')}` : 'which happens by itself'}.]`;
  };
  /** The large files each attachment's last command said are only here. */
  const toldHere = new Map<string, ReadonlySet<string>>();
  /** The end of a command's answer when large files are only on this machine that the last answer did not name: the sync
   * after the command leaves them out and succeeds. */
  const keptHere = async (local: LocalAttachment): Promise<string | null> => {
    const { attachmentId } = local.attachment, before = toldHere.get(attachmentId);
    const { files, more: unnamed, waits } = await onlyHereIn(local).catch(() => undefined) ?? { files: [], more: 0 };
    toldHere.set(attachmentId, new Set(files));
    if (files.every(file => before?.has(file))) return null;
    const count = files.length + unnamed, more = count - LEFT_OUT_NAMED, one = count === 1;
    const name = await options.machineName?.().catch(() => undefined) ?? 'this machine';
    const until = waits === 'sending' ? `GitSpace has sent ${one ? 'it' : 'them'}, which happens by itself` : `${one ? 'it is' : 'they are'} committed`;
    const why = waits === 'full' ? ' The project has no more room for large files nobody committed.' : waits === 'diverged' ? ' Somebody else changed the same file meanwhile, so one state has to be chosen and committed.' : '';
    return `[GitSpace: ${one ? '1 large file is' : `${count} large files are`} only on ${name} until ${until}: ${files.slice(0, LEFT_OUT_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}.${why} Everybody else has there what ${waits === 'sending' ? 'was there before' : waits === 'diverged' ? 'the other made of it' : 'was last committed'}, or nothing.]`;
  };
  /** Attachments being announced ready, each until the outcome is recorded here. The cloud counts one as ready before it
   * answers, and may send a call along that arrives first, while the answer to an older report has this machine still
   * attaching. */
  const announcing = new Map<string, Promise<void>>();
  const executor = new MachineExecutor({
    machineId: options.machineId, journal, runCommand: runSupervisorCommand, environmentRevision: options.environmentRevision,
    announcing: attachmentId => announcing.get(attachmentId),
    ...(options.storeImage ? { storeImage: options.storeImage } : {}),
    activeChanged: attachmentId => {
      const local = journal.attachment(attachmentId);
      if (local) observe(local);
    },
    operations: {
      ...options.operations,
      ...(options.operations?.bash ? {
        bash: async (dispatch, local, signal, call) => {
          const isCommand = typeof dispatch.args === 'object' && dispatch.args !== null && !Array.isArray(dispatch.args) && 'command' in dispatch.args;
          // A command picked up again is running: its checkout is not changed under it.
          if (isCommand && !call?.resume) {
            // Pre-bash fence (cloud-machine-sync.qnt Fix 1): materialize dispatch.snapshot (or drain pending_install)
            // before mutating disk so bash never runs on a stale checkout behind a cloud write/edit. A version the
            // checkout refused is not tried again before each command.
            const target = checkpointRepository(local), key = keyOf(local.attachment);
            const wanted = pendingInstallOf(key)?.target ?? (committedOf(key)?.worktreeCommit === dispatch.snapshot?.worktreeCommit ? undefined : dispatch.snapshot);
            if (wanted && !await stillRefused(target, key, wanted)) {
              await forCommand(() => reconcile(local, dispatch.snapshot, AbortSignal.any([signal, timeoutSignal(15_000, 'Pre-bash sync timed out')]), target, true).catch(fenceFailed(key, '[runtime-bash-presync]')));
            }
          }
          const content = await options.operations!.bash!(dispatch, local, signal, call);
          if (isCommand) call?.finished(content);
          if (isCommand && !signal.aborted && !stopping.signal.aborted) {
            // Post-bash capture fence (cloud-machine-sync.qnt Fix 2): flush local bash mutations immediately before
            // returning the tool result so the agent's next cloud write/edit builds on top of them cleanly.
            const deadline = AbortSignal.any([stopping.signal, timeoutSignal(15_000, 'Post-bash sync timed out')]);
            const failures: { target: CheckoutRepository; error: unknown }[] = [];
            await forCommand(() => Promise.all(checkpointRepositories(local).map(async target => {
              const key = keyOf(local.attachment, extraRepoId(local, target));
              await reconcile(local, undefined, deadline, target, true).then(() => { told.delete(key); }, error => {
                fenceFailed(key, '[runtime-bash-postsync]')(error);
                failures.push({ target, error });
              });
            })));
            const notes = stopping.signal.aborted ? [] : [await leftOut(local, failures), await keptHere(local)].filter(note => note !== null);
            if (notes.length) return content.map((item, at) => item.type === 'text' && at === content.length - 1 ? { ...item, text: `${item.text}${item.text.endsWith('\n') ? '' : '\n'}${notes.join('\n')}` } : item);
          }
          return content;
        },
      } : {}),
      sync_machine: (dispatch, local) => syncMachine(dispatch, local),
      checkpoint: async (_dispatch, local) => {
        const checkpoint = await syncNow(local, () => capture(local));
        if (!checkpoint) throw new Error('The workspace checkout is not syncing');
        return [{ type: 'text', text: JSON.stringify({ checkpoint }) }];
      },
      browser: (dispatch, local, signal) => browser.execute(dispatch, local, signal),
      browser_control: (dispatch, local, signal) => browser.execute(dispatch, local, signal),
    },
  });
  const baseCapabilities = ['read', 'write', 'edit', 'apply_patch', 'grep', 'find', 'ast_grep', 'ast_edit', 'ast_resolve', 'checkpoint', 'sync_machine', ...Object.keys(options.operations ?? {})];
  const browserCapabilities = (): string[] => options.browser?.enabled === true ? ['browser', 'browser_control', 'browser.headless'] : [];
  let stopped = false;
  /** Per attachment: the observation last accepted by the cloud, the files last read as waiting and as only here, the
   * settle timer of a pending change, and the one report in flight (a change during it costs one more report). */
  const observations = new Map<string, { local: LocalAttachment; sent: string | null; here: [RuntimeWaitingFiles | undefined, RuntimeOnlyHereFiles | undefined]; settling: (() => void) | null; report: () => Promise<void> }>();
  const reports = new Set<Promise<void>>();
  /** Reports the attachment's observation (`runtime.heartbeat`) when it differs from the last one the cloud accepted. */
  const report = async (attachmentId: string) => {
    const entry = observations.get(attachmentId);
    const stored = journal.attachment(attachmentId);
    const local = stored?.attachment.generation === entry?.local.attachment.generation ? stored : entry?.local;
    if (!entry || !local || stopped || local.attachment.state === 'detached') return;
    const materializedOf = (key: string) => {
      const row = snapshotRow(key);
      return row?.committed && !row.pending && !row.pending_install ? RuntimeGitCheckpointSchema.parse(JSON.parse(row.committed)).worktreeCommit : null;
    };
    const materializedCommit = materializedOf(keyOf(local.attachment));
    // A checkout of several repositories reports each other repository's version as well.
    const extras: Record<string, string | null> = {};
    for (const target of checkpointRepositories(local)) {
      const repoId = extraRepoId(local, target);
      if (repoId !== undefined) extras[repoId] = materializedOf(keyOf(local.attachment, repoId));
    }
    const materializedCommits = Object.keys(extras).length ? extras : undefined;
    const failure = local.attachment.failure ?? null;
    const [kept, here] = await Promise.all([keptStill(local), Promise.all([waitingIn(local), onlyHereIn(local)]).catch((error: unknown) => {
      // The rest of the report still goes. A checkout whose own files can't be read can't be captured either, and that
      // failure is in it.
      console.error('[runtime-observation]', attachmentId, 'waiting files', message(error));
      return entry.here;
    })]);
    entry.here = here;
    const observation = {
      projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId,
      machineId: options.machineId, attachmentId, generation: local.attachment.generation,
      activeExecutions: executor.active(attachmentId).length, materializedCommit, materializedCommits,
      browserCapabilities: browserCapabilities(),
      cache: { ...cacheFor(local), kept, waiting: here[0], onlyHere: here[1], platform: process.platform, syncProblem: failure && (failure.operation === 'sync' || failure.operation === 'publish') ? failure.message : null },
      // A recorded failure stays reported until its operation succeeds and clears it.
      failure,
    };
    const fingerprint = JSON.stringify(observation);
    if (entry.sent === fingerprint) return;
    const { activeExecutions, materializedCommit: _materialized, materializedCommits: _extras, ...fields } = observation;
    const observed = await options.cloud.call('runtime.heartbeat', RuntimeHeartbeatInputSchema.parse({
      ...fields, executionObservation: { activeExecutions, observedAt: new Date().toISOString(), materializedCommit, ...materializedCommits && { materializedCommits } },
    }), RuntimeAttachmentReadyResultSchema, AbortSignal.any([stopping.signal, timeoutSignal(15_000, 'The cloud did not confirm the checkout was ready within 15 seconds')]));
    entry.sent = fingerprint;
    const current = journal.attachment(attachmentId);
    if (current?.attachment.generation !== local.attachment.generation) return;
    const remote = observed.attachment;
    if (remote.attachmentId !== current.attachment.attachmentId || remote.generation !== current.attachment.generation || remote.machineId !== options.machineId) throw new Error('Observation report returned a different attachment');
    if (current.attachment.state !== remote.state) journal.installAttachment({ ...current, attachment: { ...current.attachment, state: remote.state } });
  };
  /** The attachment's observation may have changed: report it once it settles. */
  const observe = (local: LocalAttachment) => {
    const { attachmentId } = local.attachment;
    let entry = observations.get(attachmentId);
    if (!entry || entry.local.attachment.generation !== local.attachment.generation) {
      entry?.settling?.();
      entry = { local, sent: null, here: [undefined, undefined], settling: null, report: coalesced(() => report(attachmentId)) };
      observations.set(attachmentId, entry);
    }
    entry.local = local;
    if (entry.settling || stopped) return;
    const pending = entry;
    pending.settling = clock.schedule(OBSERVATION_SETTLE_MS, () => {
      pending.settling = null;
      const sent = pending.report().catch((error: unknown) => console.error('[runtime-observation]', attachmentId, message(error))).finally(() => reports.delete(sent));
      reports.add(sent);
    });
  };
  /** The stack of the innermost cause says which step failed; the recorded message alone often cannot (a timeout). */
  const logFailure = (attachmentId: string, failure: RuntimeAttachmentFailure, error: unknown) => {
    let cause: unknown = error;
    while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
    console.error('[runtime-attachments]', attachmentId, failure.operation, failure.message, cause instanceof Error && cause.stack ? `\n${cause.stack}` : '');
  };
  /** A failure is recorded on the attachment it affected and reported with its observation; it never blocks anything. */
  const recordFailure = (assigned: LocalAttachment, error: unknown) => {
    const { attachmentId, generation } = assigned.attachment;
    const stored = journal.attachment(attachmentId);
    const local = stored?.attachment.generation === generation ? stored : null;
    const operation = error instanceof AttachmentOperationFailure ? error.operation : 'sync';
    const failure: RuntimeAttachmentFailure = { operation, message: message(error).slice(0, 2000), at: new Date().toISOString() };
    logFailure(attachmentId, failure, error);
    const failed = { ...(local ?? assigned), attachment: { ...(local ?? assigned).attachment, failure } };
    if (local) journal.installAttachment(failed);
    observe(failed);
  };
  const clearFailure = (attachment: RuntimeAttachment) => {
    const local = journal.attachment(attachment.attachmentId);
    if (local?.attachment.generation !== attachment.generation || !local.attachment.failure) return;
    const cleared = { ...local, attachment: { ...local.attachment, failure: null } };
    journal.installAttachment(cleared);
    observe(cleared);
  };
  /** A ready checkout is materialized: an earlier attempt's materialize failure (perhaps from an earlier process) no
   * longer describes it. Clearing it cannot wait for the whole assignment run, which goes on to sync. */
  const clearMaterializeFailure = (attachment: RuntimeAttachment) => {
    if (journal.attachment(attachment.attachmentId)?.attachment.failure?.operation === 'materialize') clearFailure(attachment);
  };
  /** Stops sync and commands for an attachment the cloud released. The checkout stays on disk until its workspace is
   * archived or deleted (`retireCheckouts`). */
  const release = async (local: LocalAttachment) => {
    stopFollowing(local);
    for (const target of checkpointRepositories(local)) {
      const key = keyOf(local.attachment, extraRepoId(local, target));
      await captures.get(key)?.settle().catch(() => {});
      captures.delete(key);
      unapplied.delete(key);
      unchangedSnapshots.delete(key);
      uploads.get(key)?.stop();
      uploads.delete(key);
      newest.delete(key);
      pointerFailures.delete(key);
      syncFailures.publish.delete(key);
      syncFailures.sync.delete(key);
    }
    await executor.drain(local);
    await browser.closeAttachment(local);
    const current = journal.attachment(local.attachment.attachmentId) ?? local;
    journal.installAttachment({ ...current, attachment: { ...current.attachment, state: 'detached', updatedAt: new Date().toISOString() } });
    // Clear any cached "not retired" timestamp so archiving right after detach removes the checkout immediately.
    retireAsked.delete(local.rootPath);
  };
  /** What of a repository's files, index and HEAD is only on this disk, or null when its last synced version `base` has
   * it all. A large file nobody committed is in no version, which names it. */
  const onlyIn = async (local: LocalAttachment, target: CheckoutRepository, base: GitIntermediateCheckpoint): Promise<string | null> => {
    if (snapshotRow(keyOf(local.attachment, extraRepoId(local, target)))?.pending) return 'a capture of it was never confirmed';
    const current = await readGitWorktreeSnapshot(target.root, local.attachment.workspaceId, base);
    if (current.headCommit !== base.headCommit || current.branch !== base.branch) return 'its HEAD differs from its last synced version';
    if (current.indexTree !== base.indexTree || current.worktreeTree !== base.worktreeTree) return 'it has changes that never synced';
    const held = await gitLfsHeldOf(target.root, current.worktreeCommit, (current.lfs?.heldBack ?? []).map(file => file.path));
    return held.length ? `large files in it are in no commit: ${held.slice(0, 5).join(', ')}${held.length > 5 ? ` and ${held.length - 5} more` : ''}` : null;
  };
  /** Why a released checkout stays on disk, or null when everything in each of its repositories reached the cloud: its
   * HEAD, branch, index and files equal its last synced version, no capture of it is unconfirmed, no stash exists, and
   * every local branch is contained in HEAD or in its pushed remote branch (`gitRefsBeyond`). `workspace/dematerialize`
   * runs only while a workspace is active, so a checkout declaring it is kept, unless its workspace's lifecycle is retired. */
  const keepReason = async (local: LocalAttachment): Promise<string | null> => {
    const root = local.rootPath;
    const targets = checkpointRepositories(local);
    // A repository below a plain workspace root is named.
    const named = (target: CheckoutRepository) => target.root === root ? '' : `${target.repo.path}: `;
    for (const target of targets) {
      const [own, parent] = await Promise.all([stat(target.root), stat(dirname(target.root))]);
      if (own.dev !== parent.dev) return `${named(target)}it is a mounted filesystem`;
    }
    // Lifecycle scripts are root files, read at the first repository's root (multi-repo flag 6).
    if (await stat(join(checkpointRepository(local).root, '.gitspace', 'lifecycle', 'workspace', 'dematerialize')).then(() => true, () => false)
      && !await options.lifecycleRetired(local)) return 'it declares workspace/dematerialize scripts';
    for (const target of targets) {
      const base = committedOf(keyOf(local.attachment, extraRepoId(local, target)));
      if (!base) return `${named(target)}nothing in it ever synced`;
      const only = await onlyIn(local, target, base);
      if (only) return `${named(target)}${only}`;
      const refs = await gitRefsBeyond(target.root, base.headCommit);
      if (refs.length) return `${named(target)}${refs.join(', ')} hold commits that never synced`;
      if ((await waitingFiles(target.root)).length) return `${named(target)}files in it wait for a person to send them`;
    }
    return null;
  };
  /** When each released checkout was last asked about, and whether its workspace was `retired` then. A checkout this
   * machine keeps (`keepReason`) is checked again after RETIRE_RECHECK_MS; one whose workspace was active is asked about
   * again then, or by the next machine-wide read (`askActive`), which the cloud asks for once it has deleted a workspace
   * or a project. */
  const retireAsked = new Map<string, { at: number; retired: boolean }>();
  let askActive = false;
  /** Checkouts being removed; an assignment for one waits for its removal before preparing it again. */
  const removals = new Map<string, Promise<void>>();
  /** Removes released checkouts whose workspaces are archived or deleted, plus each one's temp folder
   * (`workspaceTempDir`). Kills lingering processes rooted in the checkout first, atomically moves both into trash folders
   * of GitSpace's own, and lets the load-gated idle reaper trickle-unlink them without spiking IOPS. A checkout on disk
   * the journal does not know stays, whatever `forceRetireArchived` says: nothing records what of it reached the cloud.
   * It is only logged. */
  const retireCheckouts = coalesced(async () => {
    const newest = new Map<string, LocalAttachment>();
    const live = new Set<string>();
    for (const local of journal.attachments()) {
      if (local.attachment.state !== 'detached') live.add(local.rootPath);
      else if ((newest.get(local.rootPath)?.attachment.generation ?? -1) < local.attachment.generation) newest.set(local.rootPath, local);
    }
    const now = Date.now();
    const active = askActive;
    askActive = false;
    const answered = (root: string) => {
      const asked = retireAsked.get(root);
      return asked !== undefined && now - asked.at < RETIRE_RECHECK_MS && (asked.retired || !active);
    };
    type RetireCandidate = { projectId: string; workspaceId: string; rootPath: string; local: LocalAttachment | null };
    const candidates = new Map<string, RetireCandidate>();
    for (const [root, local] of newest) {
      if (live.has(root) || lanes.has(root) || answered(root)) continue;
      if (await stat(root).then(() => true, () => false)) {
        candidates.set(root, { projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, rootPath: root, local });
      }
    }
    // Checkouts on disk the journal does not know (e.g. from older daemon generations), so the archived ones are logged.
    for (const disk of await discoverDiskCheckouts(spacesRoot)) {
      if (candidates.has(disk.rootPath) || live.has(disk.rootPath) || lanes.has(disk.rootPath)) continue;
      if (answered(disk.rootPath)) continue;
      candidates.set(disk.rootPath, { ...disk, local: null });
    }
    const held = [...candidates.values()];
    if (!held.length) return;
    const { retired } = await options.cloud.call('runtime.checkouts.retired', {
      machineId: options.machineId, checkouts: held.map(({ projectId, workspaceId }) => ({ projectId, workspaceId })),
    }, RuntimeRetiredCheckoutsResultSchema, stopping.signal);
    for (const item of held) retireAsked.set(item.rootPath, { at: now, retired: retired.includes(item.workspaceId) });
    for (const item of held) {
      if (!retired.includes(item.workspaceId)) continue;
      const root = item.rootPath;
      if (!item.local) {
        console.warn('[runtime-retire]', `kept ${root}: its workspace is archived or deleted, but this machine has no record of what in it reached the cloud. Delete it yourself once you need nothing in it`);
        continue;
      }
      // Always enforce the mount-boundary guard unconditionally (even when forceRetireArchived is true).
      const [ownStat, parentStat] = await Promise.all([stat(root), stat(dirname(root))]).catch(() => [null, null] as const);
      if (ownStat && parentStat && ownStat.dev !== parentStat.dev) {
        console.warn('[runtime-retire]', `kept ${root}: it is a mounted filesystem`);
        continue;
      }
      if (!forceRetireArchived) {
        const reason = await keepReason(item.local).catch((error: unknown) => `it could not be checked: ${message(error)}`);
        if (reason) { console.warn('[runtime-retire]', `kept ${root}: ${reason}`); continue; }
      }
      // An assignment for this checkout may have arrived while it was checked.
      if (lanes.has(root) || journal.attachments().some(other => other.rootPath === root && other.attachment.state !== 'detached')) continue;
      // Another user's folder under that name holds nothing of this workspace.
      const tmpDir = await isOwnFolder(workspaceTmpRoot) ? workspaceTempDir(item.workspaceId, workspaceTmpRoot) : null;
      const removal = (async () => {
        const killed = await killPathsProcesses(tmpDir === null ? [root] : [root, tmpDir], { signal: stopping.signal }).catch(() => []);
        if (killed.length) console.log('[runtime-retire]', `killed ${killed.length} lingering process(es) in ${root}`);
        const movedCheckout = await moveToTrash(root, checkoutTrashRoots, item.workspaceId);
        if (movedCheckout === 'cross-device') await rm(root, { recursive: true, force: true });
        await rmdir(dirname(root)).catch(() => undefined);
        if (tmpDir !== null) await moveToTrash(tmpDir, [tmpTrashRoot], item.workspaceId).catch(() => null);
        for (const other of journal.attachments()) {
          if (other.rootPath !== root) continue;
          for (const target of checkpointRepositories(other)) {
            const key = keyOf(other.attachment, extraRepoId(other, target));
            snapshots.query('DELETE FROM snapshots WHERE attachment=?').run(key);
            resetSyncFailures(key);
          }
          journal.removeAttachment(other.attachment.attachmentId);
        }
        retireAsked.delete(root);
        trashReaper.kick();
        console.log('[runtime-retire]', `retired ${root}`);
      })();
      removals.set(root, removal);
      await removal.finally(() => removals.delete(root));
    }
  });
  const canonicalPathOf = (attachment: RuntimeAttachment) => join(spacesRoot, attachment.projectId, attachment.workspaceId);
  /** The LFS restore receipts of every repository of the checkout, each path the workspace's; none when no repository
   * has one. */
  const lfsRestoredOf = async (local: LocalAttachment) => {
    const receipts = await Promise.all(checkpointRepositories(local).map(async ({ repo, root }) => (await gitLfsRestoreReceipt(root, 'read'))?.map(entry => ({ ...entry, path: listedPathOf(repo, entry.path) }))));
    return receipts.some(receipt => receipt !== undefined) ? receipts.flatMap(receipt => receipt ?? []) : undefined;
  };
  const announceReady = async (local: LocalAttachment, commit: string, signal: AbortSignal) => {
    const { attachment } = local;
    const ready = await options.cloud.call('runtime.attachment.ready', {
      projectId: attachment.projectId, workspaceId: attachment.workspaceId, machineId: options.machineId, attachmentId: attachment.attachmentId, generation: attachment.generation,
      commit, prerequisitesComplete: true, capabilities: [...baseCapabilities, ...browserCapabilities()], lfsRestored: await lfsRestoredOf(local),
    }, RuntimeAttachmentReadyResultSchema, signal);
    const current = journal.attachment(attachment.attachmentId) ?? local;
    const updated = { ...current, attachment: { ...current.attachment, state: ready.attachment.state, capabilities: ready.attachment.capabilities } };
    journal.installAttachment(updated);
    observe(updated);
    for (const { root } of checkpointRepositories(local)) await gitLfsRestoreReceipt(root, 'clear');
    if (updated.attachment.state === 'ready') options.attached?.(updated);
    return updated;
  };
  /** `work` announces an attachment ready and records what came of it; calls for the attachment wait until it has. */
  const announced = async (attachmentId: string, work: Promise<LocalAttachment>): Promise<LocalAttachment> => {
    const settled = work.then(() => undefined, () => undefined);
    announcing.set(attachmentId, settled);
    try { return await work; } finally { if (announcing.get(attachmentId) === settled) announcing.delete(attachmentId); }
  };
  const processAssignment = async (assignment: RuntimeAssignment) => {
    const { attachment } = assignment.grant;
    const prior = journal.attachment(attachment.attachmentId);
    if (attachment.state === 'detached') {
      if (prior && prior.attachment.state !== 'detached') await release(prior);
      return;
    }
    const repositories = assignment.source?.repositories ?? prior?.repositories;
    const key = keyOf(attachment);
    // Once set up, a checkout stays in use; setup runs again only when someone runs it.
    if (prior?.prerequisitesComplete && prior.attachment.generation === attachment.generation) {
      let local: LocalAttachment = { ...prior, repositories, executionSecret: assignment.grant.executionSecret, attachment: { ...attachment, failure: prior.attachment.failure, cache: cacheFor(prior) } };
      journal.installAttachment(local);
      // The cloud's view may predate this process; an unchanged observation is not sent again.
      observe(local);
      if (attachment.state === 'attaching') {
        const commit = committedOf(key)?.worktreeCommit ?? assignment.source?.commit;
        if (!commit) throw new AttachmentOperationFailure('materialize', new Error('The checkout has no synced version to report'));
        local = await announced(attachment.attachmentId, announceReady(local, commit, stopping.signal)).catch(failedDuring('materialize'));
      }
      if (local.attachment.state === 'ready') clearMaterializeFailure(local.attachment);
      if (local.attachment.state === 'ready') await keepSyncing(local, assignment).catch(failedDuring('sync'));
      return;
    }
    const canonicalPath = canonicalPathOf(attachment);
    const source = assignment.source;
    const sourceCheckpoint = source?.checkpoint ?? assignment.checkpoint;
    const attachMs = options.attachDeadlineMs ?? ATTACH_DEADLINE_MS;
    const signal = AbortSignal.any([stopping.signal, timeoutSignal(attachMs, `Preparing the checkout took longer than ${duration(attachMs)}`)]);
    const deadlineAt = new Date(Date.now() + attachMs).toISOString();
    const grant: LocalAttachment = { ...assignment.grant, rootPath: canonicalPath, prerequisitesComplete: false, repositories };
    /** Each repository's Artifacts credential environment, for the remote the assignment sent it (none without one). */
    const environments = new Map(checkpointRepositories(grant).map(target => {
      const remote = offerOf(assignment, grant, target).source?.remote;
      const extra = extraRepoId(grant, target) !== undefined;
      return [target.repo.repoId, remote ? credentialHelper.environment(grant, remote, extra ? repositoryBindingOf(grant, target.repo).repository : undefined) : {}];
    }));
    let setupFailure: unknown = null;
    // Each phase is logged as it starts, with the time since the attach started.
    const started = Date.now();
    let phase = '';
    const enter = (next: string) => {
      phase = next;
      console.log(JSON.stringify({ event: 'attach_step', attachmentId: attachment.attachmentId, generation: attachment.generation, step: phase, ms: Date.now() - started }));
    };
    /** A failure after the deadline names the phase it stopped: the deadline's message alone cannot. */
    const failedAttaching = (error: unknown): never => {
      if (error instanceof AttachmentOperationFailure && !(error instanceof RecordedSyncFailure)) throw error;
      throw new AttachmentOperationFailure('materialize', signal.aborted && !stopping.signal.aborted ? new Error(`${message(signal.reason)}, while ${phase}`, { cause: error }) : error);
    };
    enter('acquiring the checkout');
    const local = await prepareMachineAttachment(journal, {
      enrolled: assignment.grant, canonicalPath, repositories, deadlineAt, signal,
      source: source?.remote ? {
        repositories: checkpointRepositories(grant).flatMap(target => {
          const offer = offerOf(assignment, grant, target);
          const repoSource = offer.source;
          const remote = repoSource?.remote;
          if (!repoSource || !remote) return [];
          const env = environments.get(target.repo.repoId) ?? {};
          const restore = offer.restore;
          // The first repository's daemon keeps the name it had before there were others.
          const daemon = [`artifactfs-${Buffer.from(attachment.attachmentId).toString('base64url')}`, ...(extraRepoId(grant, target) === undefined ? [] : [Buffer.from(target.repo.repoId).toString('base64url')])].join('-');
          return [{
            repoId: target.repo.repoId,
            repository: {
              remote, ref: repoSource.ref, commit: repoSource.commit,
              // The checkpoint restored below needs its layers' objects, not their history.
              layers: restore ? [restore.headCommit, restore.indexCommit, restore.trackedWorktreeCommit].filter(layer => layer !== null) : [],
            },
            requiresFiltersOrSubmodules: repoSource.requiresFiltersOrSubmodules,
            host: {
              binary: options.artifactFsBinary, gitEnvironment: async () => env,
              ensureDaemon: async (spec: { binary: string; args: string[]; env: Record<string, string> }) => {
                const client = await daemonClientForProject(canonicalPath);
                await client.request({ op: 'start', owner: attachment.attachmentId, spec: { name: daemon, application: spec.binary, args: spec.args, cwd: canonicalPath, inheritEnv: true, visibility: 'private', env: spec.env, pty: false, restart: 'on-failure', persist: true, detached: false } });
              },
            },
            hydrateLfs: async (path: string) => {
              if (repoSource.origin) {
                // The settings are idempotent, so each preparation runs them under its own attempt.
                const run = crypto.randomUUID();
                for (const [name, value] of [['remote.origin.url', repoSource.origin], ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']]) {
                  const result = await runSupervisorCommand({ application: 'git', args: ['config', name, value], cwd: path, env, signal, deadlineAt, attemptId: `origin-${attachment.attachmentId}-${run}-${name}`, sequence: 0 });
                  if (result.exitCode !== 0) throw new Error(result.output);
                }
              }
              await hydrateGitLfs(path, [repoSource.commit], restore?.lfs, await lfs?.read(grant, target), signal);
              const leftAsPointers = await checkoutGitLfs(path, repoSource.commit, undefined, signal);
              if (leftAsPointers.length > 0) {
                const existing = await gitLfsRestoreReceipt(path, 'read') ?? [];
                const merged = new Map(existing.map(item => [item.path, item]));
                for (const pointerPath of leftAsPointers) merged.set(pointerPath, { path: pointerPath, outcome: 'pointer' });
                await gitLfsRestoreReceipt(path, [...merged.values()].sort((a, b) => a.path.localeCompare(b.path)));
              }
            },
            submoduleEnvironment: (path: string) => options.originEnvironment(grant, { repo: target.repo, root: path }),
            originCache: originCachePath(options.environmentRoot, attachment.projectId, extraRepoId(grant, target)),
          }];
        }),
      } : null,
      prerequisites: async (prepared, prepareSignal, acquired) => {
        await requireGitLfs();
        const targets = checkpointRepositories(prepared);
        for (const target of targets) {
          const repoKey = keyOf(attachment, extraRepoId(prepared, target));
          const { restore, cloud } = offerOf(assignment, prepared, target);
          const env = environments.get(target.repo.repoId) ?? {};
          const repository = target.root;
          const fresh = acquired.has(target.repo.repoId);
          // A checkout acquired here holds only its source: snapshots journaled for an earlier directory at this path
          // (an acquisition that failed part way) describe files and refs that are gone, and would keep it from restoring.
          if (fresh) {
            abandonCapture(repoKey);
            snapshots.query('DELETE FROM snapshots WHERE attachment=?').run(repoKey);
          }
          const durable = snapshotRow(repoKey);
          if (durable?.committed || durable?.pending) continue;
          let base = await readGitCacheBase(repository);
          if (!base && restore && fresh) {
            enter('restoring the cloud version');
            await restoreGitIntermediateCheckpoint({ repositoryPath: repository, checkpoint: restore, branch: attachment.checkout.branch, lfs: await lfs?.read(prepared, target), signal: prepareSignal });
            base = restore;
          }
          if (!base && cloud) {
            enter('capturing the existing checkout');
            const captureId = `admission-${createHash('sha256').update(attachment.attachmentId).digest('hex')}`;
            const revision = Date.now();
            // Admission only compares trees; its publication pins nothing beyond the comparison.
            const publication = await lfs?.publish(prepared, spaceGitCheckpointRef(captureId, revision), target);
            const observed = await createGitIntermediateCheckpoint({ repositoryPath: repository, spaceId: attachment.workspaceId, captureId, revision, lfs: publication, signal: prepareSignal })
              .finally(async () => { await publication?.releasePublication?.(); });
            if (observed.headCommit !== cloud.headCommit || observed.branch !== cloud.branch || observed.indexTree !== cloud.indexTree || observed.worktreeTree !== cloud.worktreeTree) {
              // A checkout holding nothing the cloud lacks takes the cloud's version, so nothing in it is published as a change.
              enter('checking the existing checkout against the cloud version');
              const unsynced = await gitCheckoutUnsyncedWork({ repositoryPath: repository, observed, cloud, remote: offerOf(assignment, prepared, target).source?.remote ?? null, env, signal: prepareSignal });
              if (unsynced) throw new Error(`The checkout at ${repository} ${unsynced}; move it aside to attach`);
              enter('restoring the cloud version over the existing checkout');
              await restoreGitIntermediateCheckpoint({ repositoryPath: repository, checkpoint: cloud, branch: attachment.checkout.branch, lfs: await lfs?.read(prepared, target), signal: prepareSignal });
              console.log(JSON.stringify({ event: 'checkout_admitted_at_cloud_version', directory: repository, from: observed.headCommit, to: cloud.headCommit }));
            }
            base = cloud;
          }
          if (base) {
            await saveGitCacheBase(repository, base);
            snapshots.query('INSERT OR REPLACE INTO snapshots(attachment,revision,committed) VALUES(?,?,?)').run(repoKey, Date.now(), JSON.stringify(base));
          }
        }
        // The checkout is admitted, on its durable base: a materialize failure an earlier attempt recorded describes a
        // phase this attempt has passed or runs again, and this attempt records its own.
        clearMaterializeFailure(attachment);
        enter('sending the checkout\'s changes and applying the cloud version');
        for (const target of targets) {
          const { cloud } = offerOf(assignment, prepared, target);
          if (cloud) learn(keyOf(attachment, extraRepoId(prepared, target)), cloud, readOrder.get(assignment) ?? 0);
          await reconcile(prepared, cloud && 'newest', prepareSignal, target);
        }
        enter('running setup');
        // Setup scripts record their own results; a failed script never blocks the checkout.
        await options.prepareAttachment(prepared, prepareSignal, async step => {
          const current = journal.attachment(attachment.attachmentId) ?? prepared;
          const cache = cacheFor(current);
          saveCache(current, { ...cache, state: 'setup', setup: [...cache.setup.filter(item => item.phase !== step.phase), step] });
        }).catch((error: unknown) => { setupFailure = error; });
      },
    }).catch(failedAttaching);
    const commit = committedOf(key)?.worktreeCommit ?? sourceCheckpoint?.worktreeCommit ?? source?.commit;
    if (!commit) throw new AttachmentOperationFailure('materialize', new Error('The checkout has no version to report'));
    const live = saveCache(local, { ...cacheFor(journal.attachment(attachment.attachmentId) ?? local), state: 'live' });
    // Announcing the checkout ready is the last step of attaching it.
    enter('announcing the checkout ready');
    const ready = await announced(attachment.attachmentId, announceReady(live, commit, signal).catch((error: unknown) => {
      // Preparing the checkout marked it ready in the journal; it is not until the cloud agrees, which a report can still say.
      const current = journal.attachment(attachment.attachmentId);
      if (current?.attachment.generation === attachment.generation && current.attachment.state === 'ready') journal.installAttachment({ ...current, attachment: { ...current.attachment, state: 'attaching' } });
      return failedAttaching(error);
    }));
    enter('ready');
    clearMaterializeFailure(ready.attachment);
    if (setupFailure !== null) recordFailure(ready, new AttachmentOperationFailure('setup', setupFailure));
    if (ready.attachment.state === 'ready') await keepSyncing(ready).catch(failedDuring('sync'));
  };
  /** Each assignment fails alone: its failure is recorded on its attachment and later assignments still run. */
  const runAssignment = async (assignment: RuntimeAssignment) => {
    const { attachment } = assignment.grant;
    try {
      if (attachment.machineId !== options.machineId) throw new Error('Invalid remote attachment assignment');
      await processAssignment(assignment);
    } catch (error) {
      if (!(error instanceof RecordedSyncFailure)) recordFailure({ ...assignment.grant, rootPath: canonicalPathOf(attachment), prerequisitesComplete: false }, error);
      // A failing sync keeps its own bounded retries; only an attach that failed is tried again here.
      if (error instanceof AttachmentOperationFailure && error.operation === 'materialize') retryLater(attachment.attachmentId);
      else attachPauses.delete(attachment.attachmentId);
      return;
    }
    attachPauses.delete(attachment.attachmentId);
    if (journal.attachment(attachment.attachmentId)?.attachment.failure?.operation === 'materialize') clearFailure(attachment);
    // A version the checkout refused earlier, not tried again by this read, still keeps it out of step.
    else showSyncFailure(attachment);
  };
  /** Each failing attachment's next pause and tries so far; one retry is scheduled at a time and reads every assignment. */
  const attachPauses = new Map<string, { pause: number; tries: number }>();
  let retryScheduled = false;
  let cancelRetry = () => {};
  const retryLater = (attachmentId: string) => {
    const { pause, tries } = attachPauses.get(attachmentId) ?? { pause: ATTACH_RETRY_FIRST_MS, tries: 0 };
    attachPauses.set(attachmentId, { pause: Math.min(pause * 2, ATTACH_RETRY_MAX_MS), tries: tries + 1 });
    if (stopped || retryScheduled || tries >= ATTACH_RETRY_ATTEMPTS) return;
    retryScheduled = true;
    cancelRetry = clock.schedule(pause, () => {
      retryScheduled = false;
      if (stopped) return;
      const waiting = [...attachPauses];
      void sync().catch(error => console.error('[runtime-attachments]', message(error))).finally(() => {
        // An attach this retry did not run, its read having failed or left its workspace unread, is tried again: an
        // attach that runs schedules its own next try or ends its pauses.
        for (const [attachmentId, entry] of waiting) if (attachPauses.get(attachmentId) === entry) retryLater(attachmentId);
      });
    });
  };
  /** Work on one checkout stays serialized while different checkouts proceed independently. A lane busy with
   * earlier work keeps only the newest assignment per attachment and runs it next. */
  const lanes = new Map<string, { workspaceId: string; pending: Map<string, RuntimeAssignment>; idle: Promise<void> }>();
  const enqueue = (assignment: RuntimeAssignment): Promise<void> => {
    const root = canonicalPathOf(assignment.grant.attachment);
    const existing = lanes.get(root);
    if (existing) {
      existing.pending.set(assignment.grant.attachment.attachmentId, assignment);
      return existing.idle;
    }
    const lane = { workspaceId: assignment.grant.attachment.workspaceId, pending: new Map([[assignment.grant.attachment.attachmentId, assignment]]), idle: Promise.resolve() };
    lanes.set(root, lane);
    lane.idle = (async () => {
      try {
        await removals.get(root);
        while (lane.pending.size && !stopped) {
          const batch = [...lane.pending.values()];
          lane.pending.clear();
          for (const item of batch) await runAssignment(item);
        }
      } finally { lanes.delete(root); }
    })();
    return lane.idle;
  };
  /** When each workspace's assignments last failed to read and why, until a read of them succeeds. */
  const readFailures = new Map<string, { at: string; message: string }>();
  const readFailed = (workspaceIds: Iterable<string>, reason: string) => {
    const at = new Date().toISOString();
    for (const workspaceId of workspaceIds) readFailures.set(workspaceId, { at, message: reason });
  };
  /** Queues what a read returned. A local attachment in `scope` that the read omits (it lists no detached ones) was
   * released by the cloud, unless its workspace could not be read. */
  const queueRead = (assignments: RuntimeAssignment[], unavailable: readonly string[], scope: (local: LocalAttachment) => boolean) => {
    const listed = new Set(assignments.map(item => item.grant.attachment.attachmentId));
    const unread = new Set(unavailable);
    const vanished = journal.attachments()
      .filter(local => scope(local) && !listed.has(local.attachment.attachmentId) && local.attachment.state !== 'detached' && !unread.has(local.attachment.workspaceId))
      .map(local => RuntimeAssignmentSchema.parse({ grant: { attachment: { ...local.attachment, state: 'detached' }, executionSecret: local.executionSecret }, source: null }));
    return [...assignments, ...vanished].map(assignment => enqueue(assignment));
  };
  /** One machine-wide read in flight; notices during it cost exactly one more read, which sees what they announced. */
  const readMachine = coalesced(async () => {
    await versionsMayCome();
    const held = new Set(journal.attachments().filter(local => local.attachment.state !== 'detached').map(local => local.attachment.workspaceId));
    const result = await readAssignments(null).catch((error: unknown) => {
      if (!stopping.signal.aborted) readFailed(held, message(error));
      throw error;
    });
    // Every workspace was read but those the cloud reports unavailable.
    readFailures.clear();
    readFailed(result.unavailable, 'the cloud could not read this workspace within the machine-wide read');
    return queueRead(result.assignments, result.unavailable, () => true);
  });
  /** One read per workspace in flight, coalesced like the machine-wide one. It releases only that workspace's checkouts. */
  const workspaceReads = new Map<string, () => Promise<Array<Promise<void>>>>();
  const readWorkspace = (workspace: WorkspaceIdentity) => {
    let read = workspaceReads.get(workspace.workspaceId);
    if (!read) {
      read = coalesced(async () => {
        await versionsMayCome();
        const { assignments } = await readAssignments(workspace).catch((error: unknown) => {
          if (!stopping.signal.aborted) readFailed([workspace.workspaceId], message(error));
          throw error;
        });
        readFailures.delete(workspace.workspaceId);
        return queueRead(assignments, [], local => local.attachment.workspaceId === workspace.workspaceId);
      });
      workspaceReads.set(workspace.workspaceId, read);
    }
    return read();
  };
  let reading: Promise<unknown> = Promise.resolve();
  const workspaceReading = new Map<string, Promise<unknown>>();
  /** Reads the machine's assignments, or one workspace's, and waits for the work they queued. */
  const sync = async (workspace?: WorkspaceIdentity): Promise<void> => {
    const read = workspace ? readWorkspace(workspace) : readMachine();
    if (workspace) workspaceReading.set(workspace.workspaceId, read);
    else reading = read;
    await Promise.all(await read);
    if (!workspace) askActive = true;
    void retireCheckouts().catch(error => console.error('[runtime-retire]', message(error)));
  };
  /** Waits for this workspace's read in flight and the work on its checkouts, never for another workspace's read or
   * long setup. */
  const settled = async (workspaceId: string) => {
    await workspaceReading.get(workspaceId)?.catch(() => undefined);
    const roots = new Set(journal.attachments().filter(item => item.attachment.workspaceId === workspaceId).map(item => item.rootPath));
    await Promise.all([...roots].map(root => lanes.get(root)?.idle));
  };
  // The startup catch-up: assignments, and through them every ready checkout's cloud version.
  void sync().catch(error => console.error('[runtime-attachments]', message(error)));
  return { executor, journal, sync, refreshWorkspace,
    lostWithDisk: async () => {
      const checkouts = new Map(journal.attachments().map(local => [local.rootPath, local])), work: MachineOnlyWork[] = [];
      // Large files that wait to come to rest go now, and the version takes them.
      for (const local of checkouts.values()) for (const target of local.attachment.state === 'ready' ? checkpointRepositories(local) : []) {
        const pending = uploads.get(keyOf(local.attachment, extraRepoId(local, target)));
        if (!pending?.waiting) continue;
        await pending.flush();
        await reconcile(local, undefined, undefined, target).catch((error: unknown) => console.error('[runtime-large-files]', local.attachment.attachmentId, message(error)));
      }
      for (const [root, local] of checkouts) {
        if (!await stat(root).then(() => true, () => false)) continue;
        const only: string[] = [];
        for (const target of checkpointRepositories(local)) {
          // A checkout that never got as far as a version holds nothing of anybody's.
          const base = committedOf(keyOf(local.attachment, extraRepoId(local, target)));
          const what = base && await onlyIn(local, target, base);
          if (what) only.push(`${target.root === root ? '' : `${target.repo.path}: `}${what}`);
        }
        if (only.length) work.push({ projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, what: only.join('; ') });
      }
      return work.length ? new MachineHoldsWork({ message: `This machine has work that is nowhere else. ${work.map(({ workspaceId, what }) => `workspace ${workspaceId}: ${what}`).join('; ')}`, work }) : null;
    },
    /** The workspaces whose checkout is being worked on now: attached, or synced or released. */
    working: () => [...lanes.values()].map(lane => lane.workspaceId),
    /** Settles once no checkout is being worked on, work started meanwhile included. */
    idle: async () => {
      while (lanes.size > 0) await Promise.allSettled([...lanes.values()].map(lane => lane.idle));
    },
    useWorkspace: async workspaceId => {
      await settled(workspaceId);
      const local = journal.attachments().find(item => item.attachment.workspaceId === workspaceId && item.attachment.state !== 'detached');
      if (!local) throw new Error('This machine is not attached to the workspace');
      if (local.attachment.state !== 'ready') {
        const workspace = { projectId: local.attachment.projectId, workspaceId };
        await options.cloud.call('runtime.attachment.cache.request', { ...workspace, machineId: options.machineId }, RuntimeJsonSchema,
          AbortSignal.any([stopping.signal, timeoutSignal(deadlines.workspace, `Requesting the checkout of workspace ${workspaceId} timed out after ${deadlines.workspace / 1000} s`)]));
        // A failed read is recorded and named below.
        await sync(workspace).catch(() => undefined);
      }
      const ready = journal.attachment(local.attachment.attachmentId);
      if (!ready || ready.attachment.state !== 'ready') {
        const read = readFailures.get(workspaceId);
        const reasons = [
          ...(ready?.attachment.failure ? [ready.attachment.failure.message] : []),
          ...(read ? [`the machine's assignments read for this workspace failed at ${read.at}: ${read.message}; the next use of the workspace reads them again`] : []),
        ];
        throw new Error(`The workspace checkout on this machine is not ready${reasons.length ? `: ${reasons.join('; ')}` : ''}`);
      }
      await syncNow(ready, () => reconcile(ready));
    },
    drainWorkspace: async workspaceId => {
      // A machine-wide read in flight may still hand over this workspace's attachment; it lands before the detach.
      await reading.catch(() => undefined);
      await settled(workspaceId);
      for (const local of journal.attachments()) {
        const attachment = local.attachment;
        if (attachment.workspaceId !== workspaceId || attachment.state === 'detached') continue;
        // Send what is unsent first; the checkout stays on disk either way.
        await capture(local).catch((error: unknown) => console.error('[runtime-detach]', attachment.attachmentId, message(error)));
        await options.cloud.call('runtime.detach', { projectId: attachment.projectId, workspaceId, machineId: options.machineId, attachmentId: attachment.attachmentId, generation: attachment.generation }, RuntimeJsonSchema, stopping.signal);
        await release(local);
      }
    },
    close: async () => {
      stopped = true;
      stopping.abort();
      cancelRetry();
      for (const entry of watchers.values()) entry.close();
      for (const entry of uploads.values()) entry.stop();
      for (const entry of observations.values()) entry.settling?.();
      try {
        // Everything in flight resumes in the next process (an unfinished checkout keeps its acquiring marker, a pending
        // capture is journaled), so it gets a bounded wait: a large LFS download in an attach must not hold this
        // generation past its replacement's deadline.
        await Promise.race([
          Promise.allSettled([reading, ...workspaceReading.values(), ...reports, ...[...lanes.values()].map(lane => lane.idle), ...reconciling.values(), ...[...captures.values()].map(capture => capture.settle())]),
          Bun.sleep(CLOSE_GRACE_MS),
        ]);
        await browser.close();
      } finally {
        await credentialHelper.close();
        snapshots.close();
        journal.close();
      }
    } };
}
