import { z } from 'zod';
import { Result, TaggedError } from 'better-result';
import { applyTextEdits, canonicalJson, RuntimeGitCheckpointSchema, RuntimeToolResultSchema, RuntimeReadArgumentsSchema, RuntimeWriteArgumentsSchema, RuntimeEditArgumentsSchema, RuntimeFindArgumentsSchema, ApplyPatchArgumentsSchema, prepareV4APatch, WorkspaceStateSchema, type RuntimeToolResult, type WorkspaceState } from '@gitspace/protocol-runtime';
import { collectBytes, GitLfsSnapshotSchema, parseGitLfsPointer, sameGitLfsSnapshot, type GitLfsConfirmedObject, type GitLfsObject, type GitLfsStore } from '@gitspace/protocol-workspace';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { AttachmentStore } from './attachments.js';
import type { ArtifactsCodeStore, ArtifactsSnapshotError } from './artifacts.js';
import { validateSnapshotPath } from './artifacts-snapshot.js';
import type { RepositoryConflicts } from './conflicts.js';
import type { SaveSteps, SaveTimes } from './save-times.js';
import { LargeFilesHeld } from './large-files-held.js';
import { parseEnvironmentBundleJson } from '@gitspace/protocol-environment';
import { artifactsRepositoryOf, listedPathOf, locate, workspaceRepositories, type LocatedPath, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { advanceWorkspaceState, checkpointIdentity, keyByRepository, readWorkspaceState, repositoryKey, singletonOf, workspaceRepositoryState } from './workspace-state.js';

/** `resolve_head` keeps the cloud's branch head over a machine's: it clears the HEAD conflict and changes no file. */
const InvocationSchema = z.object({ tool: z.enum(['read', 'edit', 'write', 'find', 'apply_patch', 'resolve_head']), args: z.unknown(), requestId: z.string(), attemptId: z.string() });
const PathSchema = z.object({ path: z.string().min(1) });
type Checkpoint = z.infer<typeof RuntimeGitCheckpointSchema>;
type Invocation = z.infer<typeof InvocationSchema>;
/** `conflicts`: the conflict list the write leaves, when it settles one no file holds (HEAD). `previous` is the
 * checkpoint of the repository written, `repoId` its key (`repositoryKey`), absent for the first. `planned`: every
 * checkpoint an attempt was about to move the ref to; more than one when another release planned it differently. */
const PendingSchema = z.object({ input: InvocationSchema, previous: RuntimeGitCheckpointSchema, mutations: z.array(z.object({ path: z.string(), content: z.string().nullable() })), conflicts: z.array(z.string()).optional(), repoId: z.string().optional(), planned: z.array(RuntimeGitCheckpointSchema).optional() });
/** `repoId` names the repository whose HEAD conflict is settled, the first when absent. */
const ResolveHeadArgumentsSchema = z.object({ repoId: z.string().optional() });
/** `repoId`: the repository key (`repositoryKey`) of a repository other than the first. `planned`: as a cloud write's. */
const MachinePendingSchema = z.object({ checkpoint: RuntimeGitCheckpointSchema, previous: z.string().nullable(), current: RuntimeGitCheckpointSchema.nullable(), base: RuntimeGitCheckpointSchema.nullable(), machineId: z.string(), repoId: z.string().optional(), takesLargeFiles: z.literal(true).optional(), namesUncommitted: z.literal(true).optional(), planned: z.array(RuntimeGitCheckpointSchema).optional() });
type MachineSays = Pick<z.infer<typeof MachinePendingSchema>, 'takesLargeFiles' | 'namesUncommitted'>;
/** The base-branch updates that were about to move the first repository's ref from the snapshot `from`. */
const BASE_UPDATES = 'runtime.base-updates';
const BaseUpdatesSchema = z.array(z.object({ from: z.string(), checkpoint: RuntimeGitCheckpointSchema }));
const RetentionCheckpointSchema = RuntimeGitCheckpointSchema.extend({ publicationId: z.string().optional(), acceptedPublicationIds: z.array(z.string()).optional() });
const CLOUD_FILE_READ_LIMIT = 8 * 1024 * 1024;
const LFS_POINTER_LIMIT = 1024;
/** A `.gitattributes` text longer than this is kept in memory only: a stored row must fit SQLite's value limit. */
const ATTRIBUTE_TEXT_STORE_LIMIT = 256 * 1024;
/** Recorded snapshots kept behind the current one, whatever their age: the search index measures how far its commit is
 * behind along them, up to this many. */
export const KEPT_PREDECESSORS = 100;
/** Recorded snapshots and settled machine publications are kept this long; a later sync names a base by commit id, and
 * a machine retries a publication by its id. */
const HISTORY_KEPT_MS = 24 * 60 * 60 * 1000;
/** Rows deleted per pass; a full batch lets the next publication prune again, otherwise passes are an hour apart. */
const HISTORY_PRUNE_BATCH = 1_000;
const HISTORY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function assertCloudReadSize(size: number, path: string): void {
  if (size > CLOUD_FILE_READ_LIMIT) throw new Error(`File ${path} (${size} bytes) exceeds the 8 MiB cloud read limit; use a machine to read its content.`);
}

/** The committed environment definition must stay loadable: an edit that breaks its schema never reaches the working copy.
 * Mutation paths are paths in the first repository, and the bundle is read from that repository's root. */
function assertValidMutations(mutations: z.infer<typeof PendingSchema>['mutations']): void {
  for (const mutation of mutations) if (mutation.path === '.gitspace/bundle.json' && mutation.content !== null) parseEnvironmentBundleJson(mutation.content);
}

/** Where a repository's cloud files are: the Artifacts repository holding its commits, and its checkpoint. */
export interface CloudCheckout { repository: string; checkpoint: Checkpoint }
type StateRepositories = WorkspaceState['repositories'];
/** The Artifacts repository holding `repo`'s commits (`artifactsRepositoryOf`). The first repository always has a cloud
 * checkout; another has one once the workspace state holds its entry, and `repositories` is that state's entries. */
export function cloudRepositoryOf(list: readonly WorkspaceRepository[], workspaceId: string, repo: WorkspaceRepository, repositories?: StateRepositories): string {
  if (repo.repoId !== list[0]?.repoId && !repositories?.[repo.repoId]) throw new Error(`Repository ${repo.repoId} at ${repo.path} has no cloud checkout`);
  return artifactsRepositoryOf(list, workspaceId, repo.repoId);
}
/** Each repository's checkout: its checkpoint in the workspace state, in the repository `cloudRepositoryOf` names. */
export function cloudCheckoutOf(list: readonly WorkspaceRepository[], workspaceId: string): (repo: WorkspaceRepository, repositories: StateRepositories) => CloudCheckout {
  return (repo, repositories) => {
    const entry = repositories[repo.repoId];
    if (!entry) throw new Error(`Repository ${repo.repoId} at ${repo.path} has no cloud checkout`);
    return { repository: cloudRepositoryOf(list, workspaceId, repo, repositories), checkpoint: entry.checkpoint };
  };
}
/** The repository holding a workspace path, its path there, and the Artifacts repository holding its commits; a path in
 * no repository is refused. */
export function locateCloudPath(list: readonly WorkspaceRepository[], workspaceId: string, path: string): LocatedPath & { repository: string } {
  const found = locate(list, path);
  if (!found) throw new Error(`${path} is in no repository of the workspace`);
  return { ...found, repository: cloudRepositoryOf(list, workspaceId, found.repo) };
}
/** A workspace path's repository checkout and its path there. */
type Located = CloudCheckout & { repo: WorkspaceRepository; repoPath: string };

/** A text page without a range: at most this many lines and characters. With the blank line and note after it, a page
 * is 2,000 lines, which the agent harness keeps whole. */
const TEXT_PAGE_LINES = 1_998;
const TEXT_PAGE_CHARACTERS = 40_000;
/** The lines a text read asked for; with no limit, one page and a note naming where the rest starts, so a long file or
 * converted document never fills a context. */
export function textPage(text: string, offset?: number, limit?: number): string {
  const lines = text.split('\n');
  const start = (offset ?? 1) - 1;
  let end = start + (limit ?? TEXT_PAGE_LINES);
  if (limit === undefined) {
    let characters = 0;
    for (let index = start; index < Math.min(end, lines.length); index++) {
      characters += lines[index]!.length + 1;
      if (characters > TEXT_PAGE_CHARACTERS) { end = Math.max(index, start + 1); break; }
    }
  }
  const page = lines.slice(start, end).join('\n');
  return lines.length > end ? `${page}\n\n[${lines.length - end} more lines; read again with offset ${end + 1}]` : page;
}
export class CloudPublicationUncertain extends TaggedError('CloudPublicationUncertain')<{ attemptId: string; message: string }> {}
/** The provider proved the machine publication never reached the checkpoint ref; `unarrived`, not even the machine's
 * snapshot is there. */
export class MachinePublicationRejected extends TaggedError('MachinePublicationRejected')<{ attemptId: string; message: string; unarrived?: true }> {}

/** Read canonical checkpoint without constructing a runtime or waking inference. */
export async function readCurrentCheckpoint(storage: DurableObjectStorage): Promise<Checkpoint | null> {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
  let row = storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
  if (!row) {
    const legacy = await storage.get('runtime.code');
    if (legacy !== undefined) storage.sql.exec('INSERT OR IGNORE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(RuntimeGitCheckpointSchema.parse(legacy)));
    row = storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
  }
  return row ? RuntimeGitCheckpointSchema.parse(JSON.parse(row.checkpoint)) : null;
}
/** Durable publication serialization belongs to the cloud, never to a machine. */
export class CloudFileStore {
  private readonly running = new Map<string, Promise<RuntimeToolResult>>();
  private readonly machineRunning = new Map<string, Promise<Checkpoint>>();
  private readonly largeFiles: LargeFilesHeld;
  private retaining: Promise<void> | undefined;
  private prunedAt = 0;
  private admission: Promise<void> = Promise.resolve();
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admission.then(operation);
    this.admission = result.then(() => {}, () => {});
    return result;
  }
  /** `repositories` reads the workspace's list of repositories; without it the workspace is its one repository at `.`.
   * `initialCheckpoint` is a repository's first checkpoint, null while it has none to start from. */
  constructor(private readonly storage: DurableObjectStorage, private readonly attachments: Pick<AttachmentStore, 'list'>, private readonly code: Pick<ArtifactsCodeStore, 'readFile' | 'writeSnapshot' | 'mergeSnapshot' | 'listSnapshotPaths' | 'changedSnapshotPaths'> & Partial<Pick<ArtifactsCodeStore, 'readCommit'>>, private readonly workspaceId: string, private readonly publish: (source?: string) => void, private readonly lfs: GitLfsStore, private readonly retainLfs: (checkpoint: Checkpoint, publicationId: string | undefined, uncommitted: GitLfsObject[]) => Promise<void>, private readonly initialCheckpoint?: (repo: WorkspaceRepository) => Promise<Checkpoint | null>, private readonly documentMarkdown?: (name: string, bytes: Uint8Array<ArrayBuffer>) => Promise<string | null>, readonly repositories: () => readonly WorkspaceRepository[] = () => workspaceRepositories({}), private readonly saves?: SaveTimes) {
    storage.sql.exec('DROP TABLE IF EXISTS runtime_cloud_writer');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_cloud_files(id TEXT PRIMARY KEY, input TEXT NOT NULL, pending TEXT, result TEXT)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS runtime_cloud_files_pending ON runtime_cloud_files(id) WHERE pending IS NOT NULL');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_commits(commit_id TEXT PRIMARY KEY, predecessor TEXT, checkpoint TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_lfs_retention_outbox(commit_id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL, previous TEXT)');
    keyByRepository(storage, 'runtime_lfs_retention_last', "CREATE TABLE IF NOT EXISTS runtime_lfs_retention_last(repo TEXT NOT NULL DEFAULT '' PRIMARY KEY, singleton INTEGER UNIQUE CHECK(singleton=1), lfs TEXT NOT NULL)");
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_attribute_texts(commit_id TEXT NOT NULL, directory TEXT NOT NULL, text TEXT, PRIMARY KEY(commit_id, directory))');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_machine_publications(id TEXT PRIMARY KEY, input TEXT NOT NULL, pending TEXT, checkpoint TEXT)');
    if (storage.sql.exec<{ name: string }>('PRAGMA table_info(runtime_machine_publications)').toArray().some(column => column.name === 'abandoned')) storage.sql.exec('ALTER TABLE runtime_machine_publications DROP COLUMN abandoned');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS runtime_machine_publications_pending ON runtime_machine_publications(id) WHERE pending IS NOT NULL');
    // When a row was recorded, for retention; rows from before the column existed have none and count as old. A recorded
    // snapshot's repository key (`repositoryKey`); rows from before the column are the first repository's.
    for (const table of ['runtime_code_commits', 'runtime_machine_publications']) {
      if (!storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some(column => column.name === 'recorded_at')) storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN recorded_at INTEGER`);
    }
    if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(runtime_code_commits)').toArray().some(column => column.name === 'repo')) storage.sql.exec("ALTER TABLE runtime_code_commits ADD COLUMN repo TEXT NOT NULL DEFAULT ''");
    // One full path list per published commit (about 0.5 MB each for 7,000 files), written on every sync and never read
    // past the current one: replaced by one row per path of the commit `runtime_snapshot_files_at` names.
    storage.sql.exec('DROP TABLE IF EXISTS runtime_snapshot_paths');
    keyByRepository(storage, 'runtime_snapshot_files', "CREATE TABLE IF NOT EXISTS runtime_snapshot_files(repo TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, PRIMARY KEY(repo,path)) WITHOUT ROWID");
    keyByRepository(storage, 'runtime_snapshot_files_at', "CREATE TABLE IF NOT EXISTS runtime_snapshot_files_at(repo TEXT NOT NULL DEFAULT '' PRIMARY KEY, singleton INTEGER UNIQUE CHECK(singleton=1), commit_id TEXT NOT NULL, tree TEXT NOT NULL)");
    this.largeFiles = new LargeFilesHeld(storage.sql);
  }
  snapshot(): Promise<Checkpoint | null> { return readCurrentCheckpoint(this.storage); }
  /** The workspace's state row (`readWorkspaceState`), after the legacy checkpoint import `snapshot` does. */
  async state(): Promise<WorkspaceState> {
    await this.snapshot();
    return readWorkspaceState(this.storage, this.firstRepository()).state;
  }
  /** Each repository with conflicts, in list order (a repository's `HEAD` is its mount's `HEAD`). */
  async conflicts(): Promise<RepositoryConflicts[]> {
    const { repositories } = await this.state(), list = this.repositories();
    return list.flatMap(repo => {
      const checkpoint = repositories[repo.repoId]?.checkpoint;
      return checkpoint?.conflicts?.length ? [{
        repo, repository: artifactsRepositoryOf(list, this.workspaceId, repo.repoId), worktreeCommit: checkpoint.worktreeCommit, worktreeTree: checkpoint.worktreeTree,
        repoPaths: checkpoint.conflicts, paths: checkpoint.conflicts.map(path => listedPathOf(repo, path)),
      }] : [];
    });
  }
  /** Each repository with a cloud checkout, in list order: the Artifacts repository holding its commits and its
   * checkpoint. */
  async checkouts(): Promise<(CloudCheckout & { repo: WorkspaceRepository })[]> {
    const { repositories } = await this.state();
    const list = this.repositories();
    return list.flatMap(repo => repositories[repo.repoId] ? [{ repo, ...cloudCheckoutOf(list, this.workspaceId)(repo, repositories) }] : []);
  }
  /** The files of the cloud working copy as saved last: every path of every repository, and a file's bytes as Git keeps
   * them (an LFS file's pointer), null when it has none there. For reading what an approved script runs. */
  async savedFiles(): Promise<{ paths: ReadonlySet<string>; read(path: string): Promise<Uint8Array<ArrayBuffer> | null> }> {
    if (!await this.initializeSnapshot()) return { paths: new Set(), read: async () => null };
    const list = this.repositories();
    const { repositories } = readWorkspaceState(this.storage, this.firstRepository()).state;
    const paths = new Set<string>();
    for (const checkout of await this.checkouts()) {
      for (const path of await this.paths(repositoryKey(list, checkout.repo), checkout)) paths.add(listedPathOf(checkout.repo, path));
    }
    return { paths, read: async (path) => {
      const at = this.located(repositories, path);
      const blob = await this.code.readFile(at.repository, at.checkpoint.worktreeCommit, at.repoPath);
      return blob === null ? null : new Uint8Array(await blob.arrayBuffer());
    } };
  }
  /** The cloud checkout holding a workspace path and its repository's key (`repositoryKey`), initializing the first
   * snapshot when there is none. */
  async checkoutAt(path: string): Promise<Located & { key: string }> {
    if (!await this.initializeSnapshot()) throw new Error('Cloud working copy is unavailable');
    const at = this.located(readWorkspaceState(this.storage, this.firstRepository()).state.repositories, path);
    return { ...at, key: repositoryKey(this.repositories(), at.repo) };
  }
  private firstRepository(): WorkspaceRepository {
    const [first] = this.repositories();
    if (!first) throw new Error('The workspace has no repositories');
    return first;
  }
  /** The repository `repoId` names, the first when it names none; an id outside the workspace's list is refused. */
  private repositoryOf(repoId: string | undefined): WorkspaceRepository {
    if (repoId === undefined) return this.firstRepository();
    const repo = this.repositories().find(entry => entry.repoId === repoId);
    if (!repo) throw new Error(`Repository ${repoId} is not in the workspace`);
    return repo;
  }
  /** The stored checkpoint of `repo`: the first repository's `runtime_code_snapshot` row, another's state entry. */
  private checkpointOf(repo: WorkspaceRepository): Checkpoint | null {
    const first = this.firstRepository();
    if (repo.repoId !== first.repoId) return readWorkspaceState(this.storage, first).state.repositories[repo.repoId]?.checkpoint ?? null;
    const row = this.storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
    return row ? RuntimeGitCheckpointSchema.parse(JSON.parse(row.checkpoint)) : null;
  }
  /** Called inside the transaction that stores `checkpoint` as `repo`'s (the first repository's caller also writes
   * `runtime_code_snapshot`): advances the state row by one version when the checkpoint's identity changes, or when the
   * row is stale; a write that changes nothing leaves it. */
  private store(repo: WorkspaceRepository, checkpoint: Checkpoint): void {
    const { state, stored } = readWorkspaceState(this.storage, this.firstRepository());
    const entry = state.repositories[repo.repoId];
    if (state.version === stored && entry && checkpointIdentity(entry.checkpoint) === checkpointIdentity(checkpoint)) return;
    advanceWorkspaceState(this.storage, stored, { ...state.repositories, [repo.repoId]: workspaceRepositoryState(repo, checkpoint) });
  }
  /** Snapshots published from `ancestor` to `descendant` along recorded predecessors; null past `limit` or across an
   * unrecorded history. */
  snapshotDistance(ancestor: string, descendant: string, limit: number): number | null {
    let commit: string | null = descendant;
    for (let steps = 0; commit !== null && steps <= limit; steps++) {
      if (commit === ancestor) return steps;
      commit = this.storage.sql.exec<{ predecessor: string | null }>('SELECT predecessor FROM runtime_code_commits WHERE commit_id=?', commit).toArray()[0]?.predecessor ?? null;
    }
    return null;
  }
  /** A base-branch change runs in the same queue as cloud edits and cache publications. It is recorded before the ref
   * moves: the ref then holds a commit of the branch, which nothing else says is this workspace's
   * (`reconcileAdvancedRef`). */
  changeBranch<T>(input: {
    checkpoint: Checkpoint;
    validate(current: Checkpoint): Promise<void>;
    prepare(current: Checkpoint): Promise<void>;
    publish(current: Checkpoint): Promise<void>;
    commit(): Promise<T>;
  }): Promise<T> {
    return this.serialize(async () => {
      const current = await this.initializeSnapshot();
      if (!current) throw new Error('Base workspace has no committed checkout');
      await input.validate(current);
      await input.prepare(current);
      const earlier = BaseUpdatesSchema.parse(await this.storage.get(BASE_UPDATES) ?? []).filter(update => update.from === current.worktreeCommit && update.checkpoint.worktreeCommit !== input.checkpoint.worktreeCommit);
      await this.storage.put(BASE_UPDATES, [...earlier, { from: current.worktreeCommit, checkpoint: input.checkpoint }]);
      await input.publish(current);
      if (checkpointIdentity(current) !== checkpointIdentity(input.checkpoint)) this.adoptBase(input.checkpoint, current);
      await this.storage.delete(BASE_UPDATES);
      await this.flushRetention();
      const result = await input.commit();
      this.publish();
      return result;
    });
  }
  private adoptBase(checkpoint: Checkpoint, current: Checkpoint): void {
    this.storage.transactionSync(() => {
      this.recordCommit(checkpoint, current.worktreeCommit, '');
      this.enqueueRetention(checkpoint, current, '');
      this.store(this.firstRepository(), checkpoint);
      this.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(checkpoint));
    });
  }
  /** Explicit source initialization for file execution and attachment admission; snapshot stays read-only. The first
   * repository's checkpoint is initialized, then each other repository's without a state entry (`initialCheckpoint` of
   * that repository), each advancing the state version once, so cloud tools work before any machine attaches. Returns
   * the first repository's checkpoint. */
  async initializeSnapshot(): Promise<Checkpoint | null> {
    const current = await this.snapshot();
    if (current) {
      if (!this.storage.sql.exec("SELECT commit_id FROM runtime_code_commits WHERE commit_id=? AND repo=''", current.worktreeCommit).toArray().length) this.recordCommit(current, null, '');
      if (await this.initializeOtherRepositories()) this.publish();
      await this.flushRetention(); return current;
    }
    if (!this.initialCheckpoint) return null;
    const first = this.firstRepository();
    const source = await this.initialCheckpoint(first);
    if (!source) return null;
    const checkpoint = RuntimeGitCheckpointSchema.parse(source);
    const accepted = this.storage.transactionSync(() => {
      const row = this.storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
      if (row) return { checkpoint: RuntimeGitCheckpointSchema.parse(JSON.parse(row.checkpoint)), created: false };
      this.recordCommit(checkpoint, null, '');
      this.enqueueRetention(checkpoint, null, '');
      this.store(first, checkpoint);
      this.storage.sql.exec('INSERT INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
      return { checkpoint, created: true };
    });
    const others = await this.initializeOtherRepositories();
    // The first snapshot is published like every later one: its projection, its indexing and its machines follow it.
    if (accepted.created || others) this.publish();
    await this.flushRetention();
    return accepted.checkpoint;
  }
  /** Stores the initial checkpoint of each repository after the first that has no state entry and has a source
   * (`initialCheckpoint`); whether any was stored. */
  private async initializeOtherRepositories(): Promise<boolean> {
    if (!this.initialCheckpoint) return false;
    const list = this.repositories();
    let stored = false;
    for (const repo of list.slice(1)) {
      if (readWorkspaceState(this.storage, this.firstRepository()).state.repositories[repo.repoId]) continue;
      const source = await this.initialCheckpoint(repo);
      if (!source) continue;
      const checkpoint = RuntimeGitCheckpointSchema.parse(source);
      const key = repositoryKey(list, repo);
      stored = this.storage.transactionSync(() => {
        if (readWorkspaceState(this.storage, this.firstRepository()).state.repositories[repo.repoId]) return false;
        this.recordCommit(checkpoint, null, key);
        this.enqueueRetention(checkpoint, null, key);
        this.store(repo, checkpoint);
        return true;
      }) || stored;
    }
    return stored;
  }
  /** Authorization precedes durable intent; accepted publication recovery is noncancellable. `repoId` names the
   * repository the checkpoint is of (the first when absent); one outside the workspace's list is refused. Returns the
   * repository's accepted checkpoint. `says`: `RuntimeSnapshotCommitInputSchema`. */
  async commitMachine(checkpoint: Checkpoint, previous: string | null, machineId: string, authorize?: () => void, repoId?: string, save?: SaveSteps, says: MachineSays = {}): Promise<Checkpoint> {
    const key = repositoryKey(this.repositories(), this.repositoryOf(repoId));
    // The first repository's publications keep the id and identity they had before repositories were named.
    const id = `${machineId}:${key ? `${key}:` : ''}${checkpoint.checkpointRef}:${checkpoint.worktreeCommit}`;
    const identity = canonicalJson({ checkpoint, previous, machineId, ...(key ? { repoId: key } : {}) });
    const active = this.machineRunning.get(id);
    if (active) return active.then(accepted => {
      const saved = this.storage.sql.exec<{ input: string }>('SELECT input FROM runtime_machine_publications WHERE id=?', id).toArray()[0];
      if (saved?.input !== identity) throw new Error('Machine snapshot publication identity changed');
      // The machine asked again for a save still running: this call only waited for that one.
      save?.mark('waited for the same save');
      return accepted;
    });
    const publication = this.serialize(() => this.publishMachine(id, identity, checkpoint, previous, machineId, key, authorize, true, save, says)).finally(() => this.machineRunning.delete(id));
    this.machineRunning.set(id, publication);
    return publication;
  }
  /** Parses `Snapshot conflict: checkpoint ref has advanced (<ref> is at <old>; this write starts from <prev> and publishes <commit>)`. */
  private parseAdvancedCheckpointConflict(message: string): { ref: string; old: string; previous: string; commit: string } | null {
    const match = /Snapshot conflict: checkpoint ref has advanced \(([^;]+) is at ([0-9a-f]{40}); this write starts from ([0-9a-f]{40}) and publishes ([0-9a-f]{40})\)/u.exec(message);
    return match ? { ref: match[1]!, old: match[2]!, previous: match[3]!, commit: match[4]! } : null;
  }
  /** Keeps on a pending publication's row what it is about to move the ref to. The storage is written before the push
   * leaves the object, so a row never lacks the commit its ref holds. */
  private notePlanned(table: 'runtime_cloud_files' | 'runtime_machine_publications', id: string, checkpoint: Checkpoint): void {
    const row = this.storage.sql.exec<{ pending: string | null }>(`SELECT pending FROM ${table} WHERE id=?`, id).toArray()[0];
    if (!row?.pending) return;
    const pending = z.looseObject({ planned: z.array(RuntimeGitCheckpointSchema).optional() }).parse(JSON.parse(row.pending));
    if (pending.planned?.some(known => known.worktreeCommit === checkpoint.worktreeCommit)) return;
    this.storage.sql.exec(`UPDATE ${table} SET pending=? WHERE id=?`, JSON.stringify({ ...pending, planned: [...pending.planned ?? [], checkpoint] }), id);
  }
  /** `outcome`, unless it was refused because the ref already holds what an earlier attempt of the same publication
   * planned: that attempt published it. */
  private published(outcome: Result<Checkpoint, ArtifactsSnapshotError>, planned: readonly Checkpoint[] | undefined): Result<Checkpoint, ArtifactsSnapshotError> {
    if (outcome.isOk()) return outcome;
    const holds = this.parseAdvancedCheckpointConflict(outcome.error.message)?.old;
    const landed = planned?.find(checkpoint => checkpoint.worktreeCommit === holds);
    return landed ? Result.ok(landed) : outcome;
  }
  /** Heals a two-store split-brain where something this workspace did advanced `checkpointRef` in Artifacts to
   * `advancedOid` and stopped before committing `runtime_code_snapshot` in DO SQLite (specs/checkpoint-publication.qnt).
   * Rule 0: a base-branch update recorded the checkpoint it was moving to; that one is adopted.
   * Rule 1: drain any other pending cloud/machine publication for this repository (its replay hits `old === commit`, or
   * finds the commit among those it planned).
   * Rule 2: if neither says what `advancedOid` is, verify via `readCommit` that it is a GitSpace-authored checkpoint
   * commit (`checkpoint@gitspace.invalid`) whose first-parent chain reaches `expectedPrevious.worktreeCommit`, then
   * adopt it into DO SQLite, with the branch, HEAD and conflicts recorded here; refuse foreign/disjoint refs so
   * unrelated history is never clobbered. */
  private async reconcileAdvancedRef(repo: WorkspaceRepository, key: string, expectedPrevious: Checkpoint, advancedOid: string, skip?: { kind: 'cloud' | 'machine'; id: string }): Promise<Checkpoint | null> {
    const update = key ? undefined : BaseUpdatesSchema.parse(await this.storage.get(BASE_UPDATES) ?? []).find(({ from, checkpoint }) => from === expectedPrevious.worktreeCommit && checkpoint.worktreeCommit === advancedOid);
    const latest = this.checkpointOf(repo);
    if (update && latest?.worktreeCommit === expectedPrevious.worktreeCommit) {
      this.adoptBase(update.checkpoint, latest);
      await this.storage.delete(BASE_UPDATES);
      console.log(JSON.stringify({ event: 'base_update_finished', workspaceId: this.workspaceId, from: expectedPrevious.worktreeCommit, to: advancedOid }));
      this.publish();
      return update.checkpoint;
    }
    // Rule 1a: drain pending cloud writes for this repository.
    for (const row of this.storage.sql.exec<{ id: string; pending: string }>('SELECT id,pending FROM runtime_cloud_files WHERE pending IS NOT NULL').toArray()) {
      if (skip?.kind === 'cloud' && skip.id === row.id) continue;
      const pending = PendingSchema.parse(JSON.parse(row.pending));
      if ((pending.repoId ?? '') !== key) continue;
      try { await this.finish(pending, { mark: () => undefined, waiting: call => call() }, false); } catch { /* leave for its own retry if uncertain */ }
      const now = this.checkpointOf(repo);
      if (now && now.worktreeCommit === advancedOid) return now;
    }
    // Rule 1b: drain pending machine publications for this repository.
    for (const row of this.storage.sql.exec<{ id: string; pending: string }>('SELECT id,pending FROM runtime_machine_publications WHERE pending IS NOT NULL').toArray()) {
      if (skip?.kind === 'machine' && skip.id === row.id) continue;
      const pending = MachinePendingSchema.parse(JSON.parse(row.pending));
      if ((pending.repoId ?? '') !== key) continue;
      const cur = this.checkpointOf(repo);
      const stale = (pending.current ? checkpointIdentity(pending.current) : null) !== (cur ? checkpointIdentity(cur) : null);
      if (stale) {
        this.storage.sql.exec('DELETE FROM runtime_machine_publications WHERE id=? AND pending IS NOT NULL', row.id);
        await this.storage.sync();
        continue;
      }
      try {
        await this.finishMachine(row.id, pending);
      } catch (error) {
        if (error instanceof MachinePublicationRejected) {
          this.storage.sql.exec('DELETE FROM runtime_machine_publications WHERE id=? AND pending IS NOT NULL', row.id);
          await this.storage.sync();
        }
      }
      const now = this.checkpointOf(repo);
      if (now && now.worktreeCommit === advancedOid) return now;
    }
    // Rule 2: orphan-ref adoption when no pending row settled `advancedOid`.
    if (!this.code.readCommit) return null;
    const repository = artifactsRepositoryOf(this.repositories(), this.workspaceId, repo.repoId);
    const chain: Array<NonNullable<Awaited<ReturnType<ArtifactsCodeStore['readCommit']>>>> = [];
    let cursor: string | undefined = advancedOid;
    let reachesPrevious = false;
    for (let depth = 0; depth < 8 && cursor; depth++) {
      const meta = await this.code.readCommit(repository, cursor);
      if (!meta || meta.committer.email !== 'checkpoint@gitspace.invalid') return null;
      chain.push(meta);
      const firstParent = meta.parents[0];
      if (firstParent === expectedPrevious.worktreeCommit) { reachesPrevious = true; break; }
      cursor = firstParent;
    }
    if (!reachesPrevious || !chain.length) return null;
    const tip = chain[0]!;
    const trackedWorktreeCommit = tip.parents[1] ?? expectedPrevious.trackedWorktreeCommit;
    let indexCommit = expectedPrevious.indexCommit;
    let indexTree = expectedPrevious.indexTree;
    if (tip.parents[2]) {
      const indexMeta = await this.code.readCommit(repository, tip.parents[2]);
      if (indexMeta) { indexCommit = indexMeta.hash; indexTree = indexMeta.treeHash; }
    }
    const adopted = RuntimeGitCheckpointSchema.parse({
      ...expectedPrevious,
      worktreeCommit: tip.hash,
      worktreeTree: tip.treeHash,
      trackedWorktreeCommit,
      indexCommit,
      indexTree,
    });
    const stored = this.storage.transactionSync(() => {
      const latest = this.checkpointOf(repo);
      if (!latest || latest.worktreeCommit !== expectedPrevious.worktreeCommit) return latest;
      this.recordCommit(adopted, expectedPrevious.worktreeCommit, key);
      this.store(repo, adopted);
      if (!key) this.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(adopted));
      return adopted;
    });
    await this.storage.sync();
    if (stored?.worktreeCommit === advancedOid) {
      console.log(JSON.stringify({ event: 'checkpoint_split_brain_adopted', workspaceId: this.workspaceId, repo: key || repo.repoId, from: expectedPrevious.worktreeCommit, adopted: advancedOid, hops: chain.length }));
      this.publish();
      return stored;
    }
    return null;
  }
  private async publishMachine(id: string, identity: string, checkpoint: Checkpoint, previous: string | null, machineId: string, key: string, authorize?: () => void, allowReconcile = true, save?: SaveSteps, says: MachineSays = {}): Promise<Checkpoint> {
    save?.mark('queue');
    const saved = this.storage.sql.exec<{ input: string; pending: string | null; checkpoint: string | null }>('SELECT input,pending,checkpoint FROM runtime_machine_publications WHERE id=?', id).toArray()[0];
    if (saved && saved.input !== identity) throw new Error('Machine snapshot publication identity changed');
    if (saved?.checkpoint) { await this.flushRetention(); return RuntimeGitCheckpointSchema.parse(JSON.parse(saved.checkpoint)); }
    const stored = saved?.pending ? MachinePendingSchema.parse(JSON.parse(saved.pending)) : null;
    const repo = this.repositoryOf(key || undefined);
    await this.snapshot();
    const current = this.checkpointOf(repo);
    // A cloud version accepted after a stored plan was made proves the plan never landed: every write moves the
    // checkpoint ref from the recorded version, so the cloud's write would have been refused had this one moved it.
    // Resuming it would fail on the moved ref forever; it is planned again against the current version.
    const stale = stored !== null && (stored.current ? checkpointIdentity(stored.current) : null) !== (current ? checkpointIdentity(current) : null);
    let pending: z.infer<typeof MachinePendingSchema>;
    if (stored && !stale) pending = stored;
    else {
      // The predecessor must be one of this repository's recorded snapshots.
      const row = previous ? this.storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_commits WHERE commit_id=? AND repo=?', previous, key).toArray()[0] : undefined;
      const base = previous === current?.worktreeCommit ? current : row ? RuntimeGitCheckpointSchema.parse(JSON.parse(row.checkpoint)) : null;
      if (current && (!previous || !base)) throw new Error('Snapshot publication has an unknown predecessor');
      if (!current && previous !== null) throw new Error('Initial snapshot publication requires a null predecessor');
      pending = { checkpoint, previous, current, base, machineId, ...(key ? { repoId: key } : {}), ...says };
      this.storage.transactionSync(() => {
        authorize?.();
        const latest = this.checkpointOf(repo);
        if ((latest ? checkpointIdentity(latest) : null) !== (current ? checkpointIdentity(current) : null)) throw new Error('Canonical snapshot changed before machine publication');
        this.storage.sql.exec('INSERT OR REPLACE INTO runtime_machine_publications(id,input,pending,recorded_at) VALUES(?,?,?,?)', id, identity, JSON.stringify(pending), Date.now());
      });
    }
    try {
      await this.storage.sync();
      save?.mark('pendingSync');
      return await this.finishMachine(id, pending, save);
    } catch (error) {
      if (allowReconcile && current && error instanceof MachinePublicationRejected) {
        const conflict = this.parseAdvancedCheckpointConflict(error.message);
        if (conflict && conflict.previous === current.worktreeCommit && conflict.old !== current.worktreeCommit) {
          const reconciled = await this.reconcileAdvancedRef(repo, key, current, conflict.old, { kind: 'machine', id });
          if (reconciled && reconciled.worktreeCommit !== current.worktreeCommit) {
            // Re-plan once against the reconciled checkpoint (preserving original `base` for 3-way merge).
            return await this.publishMachine(id, identity, checkpoint, previous, machineId, key, undefined, false, save, says);
          }
        }
      }
      if (error instanceof MachinePublicationRejected && error.unarrived) {
        // Nothing was sent of a publication that never planned a version: it is forgotten, and the machine told so. One
        // that did may have landed before its commits went missing, so its row stays and says what it planned.
        this.storage.sql.exec("DELETE FROM runtime_machine_publications WHERE id=? AND pending IS NOT NULL AND json_extract(pending,'$.planned') IS NULL", id);
        const forgotten = this.storage.sql.exec<{ rows: number }>('SELECT changes() AS rows').one().rows > 0;
        await this.storage.sync();
        if (forgotten) throw error;
      }
      throw error instanceof CloudPublicationUncertain ? error : new CloudPublicationUncertain({ attemptId: `machine:${id}`, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Before a machine's attachment is released, settle every publication it admitted: one in flight finishes, one left
   * durably pending resumes, and one the provider proved unpublished is forgotten and reported.
   * Returns why a publication did not settle, for the released attachment's record. */
  async settleMachine(machineId: string): Promise<string | null> {
    // A publication id is the machine id, the repository key for a repository other than the first, then the ref.
    const prefixes = [`${machineId}:refs/`, ...this.repositories().slice(1).map(repo => `${machineId}:${repo.repoId}:refs/`)];
    await Promise.allSettled([...this.machineRunning].filter(([id]) => prefixes.some(prefix => id.startsWith(prefix))).map(([, publication]) => publication));
    let failure: string | null = null;
    for (const row of this.storage.sql.exec<{ id: string; pending: string }>('SELECT id,pending FROM runtime_machine_publications WHERE pending IS NOT NULL').toArray()) {
      const pending = MachinePendingSchema.parse(JSON.parse(row.pending));
      if (pending.machineId !== machineId) continue;
      try { await this.resumeMachine(row.id, pending); }
      catch (error) {
        if (!(error instanceof MachinePublicationRejected)) {
          failure = `Snapshot publication ${row.id} remains pending recovery: ${error instanceof Error ? error.message : String(error)}`;
          continue;
        }
        failure = `Snapshot publication ${row.id} was not published: ${error.message}`;
        this.storage.sql.exec('DELETE FROM runtime_machine_publications WHERE id=? AND pending IS NOT NULL', row.id);
        await this.storage.sync();
      }
    }
    return failure;
  }
  private resumeMachine(id: string, pending: z.infer<typeof MachinePendingSchema>): Promise<Checkpoint> {
    const active = this.machineRunning.get(id);
    if (active) return active;
    const resumed = this.finishMachine(id, pending).finally(() => this.machineRunning.delete(id));
    this.machineRunning.set(id, resumed);
    return resumed;
  }
  private async finishMachine(id: string, pending: z.infer<typeof MachinePendingSchema>, save?: SaveSteps): Promise<Checkpoint> {
    const { checkpoint, previous, current, base, machineId } = pending;
    const key = pending.repoId ?? '';
    const repo = this.repositoryOf(key || undefined);
    // A machine that installs each large file but its own deletes one only when somebody did.
    const kept: { path: string; oid: string }[] = [];
    const leftOut = pending.takesLargeFiles ? undefined : this.largeFiles.leftOut(key, machineId, id, (path, oid) => { kept.push({ path, oid }); });
    const merged = this.published(await this.code.mergeSnapshot({ repository: artifactsRepositoryOf(this.repositories(), this.workspaceId, repo.repoId), workspaceId: this.workspaceId, previous: current ?? checkpoint, base: base ?? checkpoint, machine: checkpoint, forcePublication: current === null, planned: next => this.notePlanned('runtime_machine_publications', id, next), ...(leftOut ? { leftOut } : {}), uncommittedStays: !pending.namesUncommitted, ...save }), pending.planned);
    if (kept.length) console.log(JSON.stringify({ event: 'left_out_large_files_kept', workspaceId: this.workspaceId, machineId, files: kept.map(file => file.path) }));
    // The step is named in the message: the provider's own errors ("An internal error occurred.") do not say which call failed.
    if (merged.isErr()) {
      const attemptId = `machine:${id}`;
      if (merged.error.unarrived) throw new MachinePublicationRejected({ attemptId, message: merged.error.message, unarrived: true });
      const message = `${merged.error.operation}: ${merged.error.message}`;
      throw merged.error.certainty === 'not-published' ? new MachinePublicationRejected({ attemptId, message }) : new CloudPublicationUncertain({ attemptId, message });
    }
    const accepted = merged.value;
    this.storage.transactionSync(() => {
      if (current && !this.storage.sql.exec('SELECT commit_id FROM runtime_code_commits WHERE commit_id=? AND repo=?', current.worktreeCommit, key).toArray().length) this.recordCommit(current, null, key);
      if (accepted.worktreeCommit !== current?.worktreeCommit) this.recordCommit(accepted, current?.worktreeCommit ?? previous, key);
      if (accepted.worktreeCommit !== checkpoint.worktreeCommit && checkpoint.worktreeCommit !== current?.worktreeCommit) this.recordCommit(checkpoint, previous, key);
      this.enqueueRetention(accepted, current, key);
      this.enqueueRetention(checkpoint, current, key, `${machineId}:${checkpoint.checkpointRef}`);
      this.largeFiles.note(key, current, accepted);
      this.largeFiles.give(key, machineId, accepted, kept);
      this.store(repo, accepted);
      if (!key) this.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(accepted));
      // The path list is not moved here: the next reader catches it up from its own commit by a tree diff.
      this.storage.sql.exec('UPDATE runtime_machine_publications SET pending=NULL,checkpoint=?,recorded_at=? WHERE id=?', JSON.stringify(accepted), Date.now(), id);
    });
    // The publishing machine installs the accepted snapshot from this answer.
    await this.storage.sync(); save?.mark('commitSync');
    await this.retainBeforeAnswer(); save?.mark('retention');
    this.publish(machineId); this.pruneHistory(); return accepted;
  }
  execute(raw: Invocation, signal?: AbortSignal): Promise<RuntimeToolResult> {
    const input = InvocationSchema.parse(raw);
    const active = this.running.get(input.attemptId);
    if (active) return active.then(result => { this.assertIdentity(input); return result; });
    // Diagnostic for file tool latency (2026-11-12). Each phase's milliseconds since the previous mark. A Worker's clock
    // advances only across I/O, so these are waits on storage, Artifacts and other objects; CPU work reads as near zero.
    const started = performance.now();
    let last = started;
    const phases: Record<string, number> = {};
    const clock = input.tool === 'read' || input.tool === 'find' ? undefined : this.saves?.begin('agent');
    const save: SaveSteps = {
      mark: phase => { const now = performance.now(); phases[phase] = (phases[phase] ?? 0) + Math.round(now - last); last = now; clock?.mark(phase); },
      waiting: call => clock ? clock.waiting(call) : call(),
    };
    const operation = () => { save.mark('queue'); return this.run(input, save, signal); };
    // Reads wait for every mutation admitted before them, so an agent reads its own writes; they never hold the queue.
    const promise = (input.tool === 'read' || input.tool === 'find' ? this.admission.then(operation) : this.serialize(operation)).catch(error => {
      const saved = this.assertIdentity(input);
      if (saved?.pending && !(error instanceof CloudPublicationUncertain)) throw new CloudPublicationUncertain({ attemptId: input.attemptId, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }).then(result => {
      // A call that published nothing (a refused edit, an answer kept from before) is no save.
      if ('write.receivePack' in phases) clock?.end(result.status === 'completed'); else clock?.discard();
      console.log(JSON.stringify({ event: 'cloud_file_timing', workspaceId: this.workspaceId, tool: input.tool, status: result.status, totalMs: Math.round(performance.now() - started), phases }));
      return result;
    }, error => { clock?.end(false); throw error; }).finally(() => this.running.delete(input.attemptId));
    this.running.set(input.attemptId, promise);
    return promise;
  }
  private assertIdentity(input: Invocation) {
    const row = this.storage.sql.exec<{ input: string; pending: string | null; result: string | null }>('SELECT input,pending,result FROM runtime_cloud_files WHERE id=?', input.attemptId).toArray()[0];
    if (row && row.input !== canonicalJson(input)) throw new Error('Cloud attempt identity was reused');
    return row;
  }
  private async run(input: Invocation, save: SaveSteps, signal?: AbortSignal, allowReconcile = true): Promise<RuntimeToolResult> {
    const saved = this.assertIdentity(input);
    if (saved?.result) { await this.flushRetention(); return RuntimeToolResultSchema.parse(JSON.parse(saved.result)); }
    if (saved?.pending) return this.finish(PendingSchema.parse(JSON.parse(saved.pending)), save, allowReconcile, signal);
    const result = (status: 'completed' | 'failed', text: string): RuntimeToolResult => {
      const content: RuntimeToolResult['content'] = [{ type: 'text', text }];
      return status === 'failed'
        ? { requestId: input.requestId, attemptId: input.attemptId, status, content, error: { code: 'HOST_OPERATION_FAILED', message: text } }
        : { requestId: input.requestId, attemptId: input.attemptId, status, content };
    };
    let pending: z.infer<typeof PendingSchema> | undefined;
    try {
      signal?.throwIfAborted();
      const readOnly = input.tool === 'read' || input.tool === 'find';
      const previous = readOnly ? await this.snapshot() ?? await this.initializeSnapshot() : await this.initializeSnapshot();
      save.mark('init');
      if (!previous) throw new Error('Workspace has no committed source snapshot');
      const list = this.repositories();
      // Every repository's checkpoint; the first's is `previous`.
      const repositories = readWorkspaceState(this.storage, this.firstRepository()).state.repositories;
      const path = input.tool === 'find' || input.tool === 'apply_patch' || input.tool === 'resolve_head' ? '' : PathSchema.parse(input.args).path.replace(/^\.\//u, '');
      if (path) validateSnapshotPath(path);
      this.storage.sql.exec('INSERT OR IGNORE INTO runtime_cloud_files(id,input) VALUES(?,?)', input.attemptId, canonicalJson(input));
      if (input.tool === 'find') {
        const args = RuntimeFindArgumentsSchema.parse(input.args);
        const root = args.path.replace(/^\.\//u, '').replace(/\/$/u, '');
        if (root && root !== '.') validateSnapshotPath(root);
        // Every repository with a cloud checkout whose files can lie under `root`, its paths as workspace paths.
        const repos = list.filter(repo => repositories[repo.repoId] && (!root || root === '.' || repo.path === '.' || locate([repo], root) !== null || repo.path.startsWith(`${root}/`)));
        let paths: string[] = [];
        for (const repo of repos) {
          const repoPaths = await this.paths(repositoryKey(list, repo), cloudCheckoutOf(list, this.workspaceId)(repo, repositories));
          paths = repo.path === '.' ? repoPaths : [...paths, ...repoPaths.map(repoPath => listedPathOf(repo, repoPath))];
        }
        if (repos.length > 1) paths.sort();
        const matches = paths.filter(candidate => (!root || root === '.' || candidate === root || candidate.startsWith(`${root}/`)) && attributeMatches(args.pattern, candidate));
        const completed = result('completed', matches.join('\n'));
        this.complete(input, completed); return completed;
      }
      if (input.tool === 'resolve_head') {
        const repo = this.repositoryOf(ResolveHeadArgumentsSchema.parse(input.args).repoId);
        const checkpoint = repositories[repo.repoId]?.checkpoint;
        if (!checkpoint) throw new Error(`Repository ${repo.repoId} at ${repo.path} has no cloud checkout`);
        if (!checkpoint.conflicts?.includes('HEAD')) throw new Error(`HEAD is not in conflict. Current conflicts: ${checkpoint.conflicts?.join(', ') || 'none'}`);
        const key = repositoryKey(list, repo);
        pending = { input, previous: checkpoint, mutations: [], conflicts: checkpoint.conflicts.filter(conflict => conflict !== 'HEAD'), ...(key ? { repoId: key } : {}) };
        this.storage.sql.exec('UPDATE runtime_cloud_files SET pending=? WHERE id=?', JSON.stringify(pending), input.attemptId);
        await this.storage.sync();
        return this.finish(pending, save, allowReconcile, signal);
      }
      if (input.tool === 'apply_patch') {
        const args = ApplyPatchArgumentsSchema.parse(input.args);
        const changes = await prepareV4APatch(args.patch, {
          exists: async candidate => { validateSnapshotPath(candidate); const at = this.located(repositories, candidate); return (await this.code.readFile(at.repository, at.checkpoint.worktreeCommit, at.repoPath)) !== null; },
          read: async candidate => {
            validateSnapshotPath(candidate);
            const at = this.located(repositories, candidate);
            const blob = await this.code.readFile(at.repository, at.checkpoint.worktreeCommit, at.repoPath);
            if (!blob) throw new Error(`File not found: ${candidate}`);
            assertCloudReadSize(blob.size, candidate);
            return new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
          },
        });
        const mutations: z.infer<typeof PendingSchema>['mutations'] = [];
        // A patch is one commit, so its paths lie in one repository.
        let target: Located | undefined;
        const writable = (candidate: string): Located => {
          const at = this.located(repositories, candidate);
          if (target && target.repo.repoId !== at.repo.repoId) throw new Error(`A patch changes one repository: ${candidate} is in ${at.repo.path}, not ${target.repo.path}`);
          target = at;
          return at;
        };
        for (const change of changes) {
          for (const candidate of [change.path, ...(change.destination ? [change.destination] : [])]) {
            validateSnapshotPath(candidate);
            const at = writable(candidate);
            if (await this.isLfsPath(at) || await this.hasLfsPointer(at) || at.checkpoint.lfs?.heldBack.some(entry => entry.path === at.repoPath)) throw new Error(`LFS file ${candidate} cannot be patched in the cloud; use a machine.`);
          }
          if (change.destination) mutations.push({ path: writable(change.path).repoPath, content: null });
          mutations.push({ path: writable(change.destination ?? change.path).repoPath, content: change.after });
        }
        assertValidMutations(mutations);
        const key = target ? repositoryKey(list, target.repo) : '';
        pending = { input, previous: target?.checkpoint ?? previous, mutations, ...(key ? { repoId: key } : {}) };
        this.storage.sql.exec('UPDATE runtime_cloud_files SET pending=? WHERE id=?', JSON.stringify(pending), input.attemptId);
        await this.storage.sync();
        return this.finish(pending, save);
      }
      const at = this.located(repositories, path);
      // The path's attributes and the file itself are read at once: neither depends on the other.
      const [trackedLfs, blob] = await Promise.all([this.isLfsPath(at), this.code.readFile(at.repository, at.checkpoint.worktreeCommit, at.repoPath)]);
      save.mark('lookup');
      const read = async () => {
        if (!blob) throw new Error(`File not found: ${path}`);
        assertCloudReadSize(blob.size, path);
        return new Uint8Array(await blob.arrayBuffer());
      };
      if (input.tool === 'read') {
        const parsed = RuntimeReadArgumentsSchema.parse(input.args);
        let bytes: Uint8Array<ArrayBuffer> = await read();
        const pointer = bytes.byteLength <= LFS_POINTER_LIMIT ? parseGitLfsPointer(bytes) : null;
        if (pointer) {
          assertCloudReadSize(pointer.size, path);
          const payload = await this.lfs.get(pointer);
          if (!payload) throw new Error(`LFS file ${path} (${pointer.size} bytes) needs a machine to download its content from origin.`);
          const hash = sha256.create();
          const expected = pointer;
          async function* verified(source: AsyncIterable<Uint8Array>) {
            let size = 0;
            for await (const chunk of source) {
              signal?.throwIfAborted();
              size += chunk.byteLength;
              if (size > expected.size) throw new Error(`LFS content verification failed for ${path}`);
              hash.update(chunk);
              yield chunk;
            }
            signal?.throwIfAborted();
            if (size !== expected.size || bytesToHex(hash.digest()) !== expected.oid) throw new Error(`LFS content verification failed for ${path}`);
          }
          bytes = await collectBytes(verified(payload), expected.size);
        } else if (trackedLfs) throw new Error(`LFS file ${path} needs a machine to restore committed content.`);
        const prefix = new TextDecoder().decode(bytes.subarray(0, 12));
        const mimeType = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 ? 'image/png' : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : prefix.startsWith('GIF8') ? 'image/gif' : prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
        let completed: RuntimeToolResult;
        const document = mimeType ? null : await this.documentMarkdown?.(path.split('/').at(-1) ?? path, bytes);
        if (mimeType) {
          let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
          completed = { ...result('completed', ''), content: [{ type: 'image', mimeType, data: btoa(binary) }] };
        } else {
          completed = result('completed', textPage(document ?? new TextDecoder('utf-8', { fatal: true }).decode(bytes), parsed.offset, parsed.limit));
        }
        this.complete(input, completed); return completed;
      }
      const pointer = blob !== null && blob.size <= LFS_POINTER_LIMIT && parseGitLfsPointer(new Uint8Array(await blob.arrayBuffer())) !== null;
      if (trackedLfs || pointer || at.checkpoint.lfs?.heldBack.some(entry => entry.path === at.repoPath)) throw new Error(`LFS file ${path} cannot be ${input.tool === 'write' ? 'written' : 'edited'} in the cloud; use a machine and commit the LFS change.`);
      let content: string;
      if (input.tool === 'write') content = RuntimeWriteArgumentsSchema.parse(input.args).content;
      else {
        const { edits } = RuntimeEditArgumentsSchema.parse(input.args);
        content = applyTextEdits(new TextDecoder('utf-8', { fatal: true }).decode(await read()), edits);
      }
      const mutations = [{ path: at.repoPath, content }];
      assertValidMutations(mutations);
      const key = repositoryKey(list, at.repo);
      pending = { input, previous: at.checkpoint, mutations, ...(key ? { repoId: key } : {}) };
      this.storage.sql.exec('UPDATE runtime_cloud_files SET pending=? WHERE id=?', JSON.stringify(pending), input.attemptId);
      await this.storage.sync();
      save.mark('pendingSync');
    } catch (error) {
      const failed = result('failed', error instanceof Error ? error.message : String(error));
      this.storage.transactionSync(() => {
        const row = this.assertIdentity(input);
        if (row?.pending) throw new CloudPublicationUncertain({ attemptId: input.attemptId, message: 'Cloud publication is durably pending after a storage failure' });
        this.storage.sql.exec('INSERT OR IGNORE INTO runtime_cloud_files(id,input,result) VALUES(?,?,?)', input.attemptId, canonicalJson(input), JSON.stringify(failed));
        this.storage.sql.exec('UPDATE runtime_cloud_files SET result=? WHERE id=? AND pending IS NULL', JSON.stringify(failed), input.attemptId);
      });
      return failed;
    }
    return this.finish(pending, save, allowReconcile, signal);
  }
  /** Publishes a planned write into the repository `pending.repoId` names. */
  private async finish(pending: z.infer<typeof PendingSchema>, save: SaveSteps, allowReconcile = true, signal?: AbortSignal): Promise<RuntimeToolResult> {
    const { input, previous } = pending;
    const key = pending.repoId ?? '';
    const repo = this.repositoryOf(key || undefined);
    // Derived only from the durable pending record, so a recovered publication reproduces the same commit.
    const supplied = input.tool === 'write' ? RuntimeWriteArgumentsSchema.parse(input.args).message : input.tool === 'edit' ? RuntimeEditArgumentsSchema.parse(input.args).message : input.tool === 'apply_patch' ? ApplyPatchArgumentsSchema.parse(input.args).message : input.tool === 'resolve_head' ? 'Resolve the HEAD conflict: keep the cloud\'s branch head' : undefined;
    const changed = [...new Set(pending.mutations.map(mutation => mutation.path))];
    const subject = supplied ?? `${input.tool} ${changed.length <= 3 ? changed.join(', ') : `${changed.slice(0, 3).join(', ')} and ${changed.length - 3} more`}`;
    const written = this.published(await this.code.writeSnapshot({ repository: artifactsRepositoryOf(this.repositories(), this.workspaceId, repo.repoId), workspaceId: this.workspaceId, previous, message: `${subject}\n\nGitSpace-Tool: ${input.tool}\n`, mutations: pending.mutations.map(mutation => ({ path: mutation.path, content: mutation.content === null ? null : new TextEncoder().encode(mutation.content) })), ...(pending.conflicts ? { conflicts: pending.conflicts } : {}), mark: step => save.mark(`write.${step}`), waiting: save.waiting, planned: next => this.notePlanned('runtime_cloud_files', input.attemptId, next) }), pending.planned);
    if (written.isErr()) {
      if (written.error.certainty === 'unknown') throw new CloudPublicationUncertain({ attemptId: input.attemptId, message: written.error.message });
      if (allowReconcile) {
        const conflict = this.parseAdvancedCheckpointConflict(written.error.message);
        if (conflict && conflict.previous === previous.worktreeCommit && conflict.old !== previous.worktreeCommit) {
          const reconciled = await this.reconcileAdvancedRef(repo, key, previous, conflict.old, { kind: 'cloud', id: input.attemptId });
          if (reconciled && reconciled.worktreeCommit !== previous.worktreeCommit) {
            // Re-plan this cloud edit once against the reconciled checkpoint so adopted edits are preserved.
            this.storage.sql.exec('UPDATE runtime_cloud_files SET pending=NULL WHERE id=?', input.attemptId);
            await this.storage.sync();
            return this.run(input, save, signal, false);
          }
        }
      }
      const failed: RuntimeToolResult = { requestId: input.requestId, attemptId: input.attemptId, status: 'failed', content: [{ type: 'text', text: written.error.message }], error: { code: 'HOST_OPERATION_FAILED', message: written.error.message } };
      this.complete(input, failed);
      await this.storage.sync();
      return failed;
    }
    const completed: RuntimeToolResult = { requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: input.tool === 'resolve_head' ? `Kept the cloud's branch head ${previous.headCommit ?? '(none)'}; HEAD is no longer in conflict` : `${input.tool === 'write' ? 'Wrote' : input.tool === 'apply_patch' ? 'Patched' : 'Edited'} ${pending.mutations.map(mutation => listedPathOf(repo, mutation.path)).join(', ')}` }] };
    this.storage.transactionSync(() => {
      const current = this.checkpointOf(repo);
      if (!current || checkpointIdentity(current) !== checkpointIdentity(previous)) throw new Error('Cloud snapshot predecessor changed');
      const origin = new Map(current.lfs?.objects.filter(object => object.source === 'origin').map(object => [object.oid, object]));
      const accepted = { ...written.value, ...(written.value.lfs ? { lfs: { ...written.value.lfs, objects: written.value.lfs.objects.map(object => { const confirmed = origin.get(object.oid); return confirmed?.size === object.size ? confirmed : object; }) } } : {}) };
      if (checkpointIdentity(accepted) !== checkpointIdentity(previous)) this.recordCommit(accepted, previous.worktreeCommit, key);
      this.enqueueRetention(accepted, current, key);
      this.complete(input, completed);
      this.store(repo, accepted);
      if (!key) this.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(accepted));
      // A write from the commit the repository's path list names moves the list with its own mutations.
      if (this.storage.sql.exec<{ commit_id: string }>('SELECT commit_id FROM runtime_snapshot_files_at WHERE repo=?', key).toArray()[0]?.commit_id === previous.worktreeCommit) {
        for (const mutation of pending.mutations) this.storage.sql.exec(mutation.content === null ? 'DELETE FROM runtime_snapshot_files WHERE repo=? AND path=?' : 'INSERT OR IGNORE INTO runtime_snapshot_files(repo,path) VALUES(?,?)', key, mutation.path);
        this.storage.sql.exec('UPDATE runtime_snapshot_files_at SET commit_id=?,tree=? WHERE repo=?', accepted.worktreeCommit, accepted.worktreeTree, key);
      }
    });
    await this.storage.sync(); save.mark('commitSync');
    await this.retainBeforeAnswer(); save.mark('retention');
    this.publish(); this.pruneHistory(); return completed;
  }
  /** The checkout holding a workspace path, from the state's `repositories`, and the path in it; a path in no
   * repository, or in one without a cloud checkout, is refused. */
  private located(repositories: StateRepositories, path: string): Located {
    const list = this.repositories();
    const found = locate(list, path);
    if (!found) throw new Error(`${path} is in no repository of the workspace`);
    return { ...found, ...cloudCheckoutOf(list, this.workspaceId)(found.repo, repositories) };
  }
  /** The file paths of a repository's checkout, `key` (`repositoryKey`) naming the repository. Each repository has a
   * stored list naming its commit; one of another commit is moved by a tree diff, and the whole tree is walked only when
   * there is no list. */
  private async paths(key: string, { repository, checkpoint }: CloudCheckout): Promise<string[]> {
    // A write or another reader can move the list while a diff is read; each pass starts from the list as it then is.
    for (let pass = 0; pass < 3; pass++) {
      const at = this.storage.sql.exec<{ commit_id: string; tree: string }>('SELECT commit_id,tree FROM runtime_snapshot_files_at WHERE repo=?', key).toArray()[0];
      if (at?.commit_id === checkpoint.worktreeCommit) return this.storage.sql.exec<{ path: string }>('SELECT path FROM runtime_snapshot_files WHERE repo=? ORDER BY path', key).toArray().map(row => row.path);
      const changes = at ? await this.code.changedSnapshotPaths(repository, at.tree, checkpoint.worktreeTree) : null;
      const full = changes ? null : await this.code.listSnapshotPaths(repository, checkpoint.worktreeTree);
      this.storage.transactionSync(() => {
        const now = this.storage.sql.exec<{ commit_id: string }>('SELECT commit_id FROM runtime_snapshot_files_at WHERE repo=?', key).toArray()[0];
        if (now?.commit_id !== at?.commit_id) return;
        if (full) {
          this.storage.sql.exec('DELETE FROM runtime_snapshot_files WHERE repo=?', key);
          for (const path of full) this.storage.sql.exec('INSERT INTO runtime_snapshot_files(repo,path) VALUES(?,?)', key, path);
        } else for (const change of changes ?? []) this.storage.sql.exec(change.present ? 'INSERT OR IGNORE INTO runtime_snapshot_files(repo,path) VALUES(?,?)' : 'DELETE FROM runtime_snapshot_files WHERE repo=? AND path=?', key, change.path);
        this.storage.sql.exec('INSERT OR REPLACE INTO runtime_snapshot_files_at(repo,singleton,commit_id,tree) VALUES(?,?,?,?)', key, singletonOf(key), checkpoint.worktreeCommit, checkpoint.worktreeTree);
      });
    }
    throw new Error('The workspace path list kept moving while it was read');
  }
  private async hasLfsPointer({ repository, checkpoint, repoPath }: Located): Promise<boolean> {
    const blob = await this.code.readFile(repository, checkpoint.worktreeCommit, repoPath);
    return blob !== null && blob.size <= LFS_POINTER_LIMIT && parseGitLfsPointer(new Uint8Array(await blob.arrayBuffer())) !== null;
  }
  /** `.gitattributes` texts of one head commit by directory, null where there is none: a commit's files never change,
   * and the head moves only when its branch does. They are stored too, so a woken object reads none again; a text past
   * `ATTRIBUTE_TEXT_STORE_LIMIT` is kept in memory only. A commit of another repository replaces them. */
  private attributeTexts: { commit: string; texts: Map<string, Promise<string | null>> } | undefined;
  private attributesText(repository: string, commit: string, directory: string): Promise<string | null> {
    if (this.attributeTexts?.commit !== commit) {
      this.attributeTexts = { commit, texts: new Map() };
      this.storage.sql.exec('DELETE FROM runtime_attribute_texts WHERE commit_id<>?', commit);
    }
    const texts = this.attributeTexts.texts;
    let text = texts.get(directory);
    if (!text) {
      const stored = this.storage.sql.exec<{ text: string | null }>('SELECT text FROM runtime_attribute_texts WHERE commit_id=? AND directory=?', commit, directory).toArray()[0];
      const path = `${directory ? `${directory}/` : ''}.gitattributes`;
      text = stored ? Promise.resolve(stored.text) : this.code.readFile(repository, commit, path).then(blob => {
        if (!blob) return null;
        assertCloudReadSize(blob.size, path);
        return blob.text();
      }).then(found => {
        if (found === null || found.length <= ATTRIBUTE_TEXT_STORE_LIMIT) this.storage.sql.exec('INSERT OR REPLACE INTO runtime_attribute_texts(commit_id,directory,text) VALUES(?,?,?)', commit, directory, found);
        return found;
      });
      texts.set(directory, text);
      void text.catch(() => texts.delete(directory));
    }
    return text;
  }
  private async isLfsPath({ repository, checkpoint, repoPath }: Located): Promise<boolean> {
    const head = checkpoint.headCommit;
    if (!head) return false;
    const parts = repoPath.split('/');
    const texts = await Promise.all(parts.map((_part, depth) => this.attributesText(repository, head, parts.slice(0, depth).join('/'))));
    let filter: string | null = null;
    const macros = new Map<string, string[]>();
    for (let depth = 0; depth < parts.length; depth++) {
      const text = texts[depth];
      if (text === null || text === undefined) continue;
      for (const line of text.split(/\r?\n/u)) {
        const tokens = attributeTokens(line);
        const pattern = tokens.shift();
        if (!pattern || pattern.startsWith('#') || pattern.startsWith('!')) continue;
        if (pattern.startsWith('[attr]')) { if (depth === 0) macros.set(pattern.slice(6), tokens); continue; }
        if (!attributeMatches(pattern, parts.slice(depth).join('/'))) continue;
        const apply = (attributes: string[], expanded = new Set<string>()) => {
          for (const attribute of attributes) {
            if (attribute.startsWith('filter=')) filter = attribute.slice(7);
            else if (attribute === '-filter' || attribute === '!filter' || attribute === 'filter') filter = null;
            else if (macros.has(attribute)) {
              if (expanded.has(attribute)) throw new Error('Recursive HEAD attributes require a machine before cloud editing');
              expanded.add(attribute); apply(macros.get(attribute)!, expanded); expanded.delete(attribute);
            }
          }
        };
        apply(tokens);
      }
    }
    return filter === 'lfs';
  }
  /** Records `checkpoint` as a snapshot of the repository `key` (`repositoryKey`) names. A snapshot recorded before is
   * the same one only with the same repository and checkpoint; reached again from another `predecessor` (a base checkout
   * moved back to a head it held, as restoring a reset base branch does), it keeps the predecessor it was first recorded
   * with: that is the history it holds, and taking the new one would loop the walks along predecessors. */
  private recordCommit(checkpoint: Checkpoint, predecessor: string | null, key: string): void {
    const encoded = canonicalJson(checkpoint);
    const prior = this.storage.sql.exec<{ predecessor: string | null; checkpoint: string; repo: string }>('SELECT predecessor,checkpoint,repo FROM runtime_code_commits WHERE commit_id=?', checkpoint.worktreeCommit).toArray()[0];
    if (prior) {
      if (prior.repo !== key || checkpointIdentity(RuntimeGitCheckpointSchema.parse(JSON.parse(prior.checkpoint))) !== checkpointIdentity(checkpoint)) throw new Error('Immutable checkpoint publication changed');
      return;
    }
    this.storage.sql.exec('INSERT INTO runtime_code_commits(commit_id,predecessor,checkpoint,recorded_at,repo) VALUES(?,?,?,?,?)', checkpoint.worktreeCommit, predecessor, encoded, Date.now(), key);
  }
  /** Deletes recorded snapshots and settled machine publications nothing can read any more. A snapshot row is read as a
   * machine's merge base (the machine names its base, which it reports as `materializedCommit`), and along the current
   * snapshot's predecessors; a settled publication is read when its machine retries it, and a machine retries only its
   * newest. Rows of the last day are kept as well, for a base a machine has not reported yet. A failure is logged: the
   * publication that triggered the pass has already landed. */
  private pruneHistory(): void {
    const now = Date.now();
    if (now - this.prunedAt < HISTORY_PRUNE_INTERVAL_MS) return;
    try {
      const keep = new Set<string>();
      // Every repository's current snapshot and its predecessors.
      for (const entry of Object.values(readWorkspaceState(this.storage, this.firstRepository()).state.repositories)) {
        let commit: string | null = entry.checkpoint.worktreeCommit;
        for (let steps = 0; commit !== null && steps <= KEPT_PREDECESSORS; steps++) {
          keep.add(commit);
          commit = this.storage.sql.exec<{ predecessor: string | null }>('SELECT predecessor FROM runtime_code_commits WHERE commit_id=?', commit).toArray()[0]?.predecessor ?? null;
        }
      }
      // Each machine's base of every repository.
      for (const attachment of this.attachments.list()) {
        if (attachment.state === 'detached') continue;
        const observation = attachment.executionObservation;
        for (const base of [observation?.materializedCommit, ...Object.values(observation?.materializedCommits ?? {})]) if (base) keep.add(base);
      }
      const cutoff = now - HISTORY_KEPT_MS;
      this.storage.sql.exec(`DELETE FROM runtime_code_commits WHERE commit_id IN (SELECT commit_id FROM runtime_code_commits WHERE (recorded_at IS NULL OR recorded_at < ?) AND commit_id NOT IN (SELECT value FROM json_each(?)) LIMIT ${HISTORY_PRUNE_BATCH})`, cutoff, JSON.stringify([...keep]));
      const commits = this.storage.sql.exec<{ removed: number }>('SELECT changes() AS removed').one().removed;
      // A publication id is `machineId:checkpointRef:commit`, with the repository key after the machine id for a repository
      // other than the first, and every checkpoint ref starts with `refs/`: each machine's newest of each repository is kept.
      this.storage.sql.exec(`DELETE FROM runtime_machine_publications WHERE rowid IN (SELECT rowid FROM runtime_machine_publications WHERE pending IS NULL AND (recorded_at IS NULL OR recorded_at < ?) AND rowid NOT IN (SELECT max(rowid) FROM runtime_machine_publications GROUP BY substr(id, 1, instr(id, ':refs/') - 1)) LIMIT ${HISTORY_PRUNE_BATCH})`, cutoff);
      const publications = this.storage.sql.exec<{ removed: number }>('SELECT changes() AS removed').one().removed;
      if (commits < HISTORY_PRUNE_BATCH && publications < HISTORY_PRUNE_BATCH) this.prunedAt = now;
    } catch (error) {
      this.prunedAt = now;
      console.error(JSON.stringify({ event: 'snapshot_history_prune_failed', workspaceId: this.workspaceId, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  /** `key` (`repositoryKey`) names the checkpoint's repository. */
  private enqueueRetention(checkpoint: Checkpoint, previous: Checkpoint | null, key: string, publicationId?: string): void {
    // A snapshot with no LFS objects retains none, and only a machine's publication holds pins of its own to release.
    if (!publicationId && !checkpoint.lfs?.objects.length) return;
    // Snapshot retention is never released, so the set last queued for the repository (retained, or retained once the
    // outbox drains) already covers a write that keeps it; recording it again under the new commit took a project round trip.
    const last = this.storage.sql.exec<{ lfs: string }>('SELECT lfs FROM runtime_lfs_retention_last WHERE repo=?', key).toArray()[0];
    if (!publicationId && last && sameGitLfsSnapshot(GitLfsSnapshotSchema.parse(JSON.parse(last.lfs)), checkpoint.lfs)) return;
    this.storage.sql.exec('INSERT OR IGNORE INTO runtime_lfs_retention_outbox(commit_id,checkpoint,previous) VALUES(?,?,?)', publicationId ? `${checkpoint.worktreeCommit}:${publicationId}` : checkpoint.worktreeCommit, JSON.stringify({ ...checkpoint, ...(publicationId ? { publicationId } : {}) }), previous ? JSON.stringify(previous) : null);
    if (checkpoint.lfs?.objects.length) this.storage.sql.exec('INSERT INTO runtime_lfs_retention_last(repo,singleton,lfs) VALUES(?,?,?) ON CONFLICT(repo) DO UPDATE SET lfs=excluded.lfs', key, singletonOf(key), JSON.stringify(checkpoint.lfs));
  }
  /** Whether a write's publication outcome is unknown (an uncertain push): its plan is kept to finish it. */
  hasPendingWrites(): boolean {
    return this.storage.sql.exec('SELECT id FROM runtime_cloud_files WHERE pending IS NOT NULL LIMIT 1').toArray().length > 0;
  }
  /** Finishes every write whose publication outcome is unknown with the commit it planned, as its attempt running again
   * would; a publication still uncertain throws `CloudPublicationUncertain`. */
  async finishPendingWrites(): Promise<RuntimeToolResult[]> {
    const results: RuntimeToolResult[] = [];
    for (const row of this.storage.sql.exec<{ input: string }>('SELECT input FROM runtime_cloud_files WHERE pending IS NOT NULL').toArray()) results.push(await this.execute(InvocationSchema.parse(JSON.parse(row.input))));
    return results;
  }
  /** Before a save is answered, the LFS objects its snapshot names are retained. A row without any only releases a
   * machine's pins, which last until the outbox drains, as `publish` has it do: nobody waits for that. */
  private async retainBeforeAnswer(): Promise<void> {
    if (this.storage.sql.exec("SELECT commit_id FROM runtime_lfs_retention_outbox WHERE json_array_length(checkpoint,'$.lfs.objects')>0 LIMIT 1").toArray().length > 0) await this.flushRetention();
  }
  async flushRetention(): Promise<void> {
    do {
      this.retaining ??= this.drainRetention().finally(() => { this.retaining = undefined; });
      await this.retaining;
    } while (this.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox LIMIT 1').toArray().length > 0);
  }
  private async drainRetention(): Promise<void> {
    if (this.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox LIMIT 1').toArray().length === 0) return;
    await this.storage.sync();
    for (;;) {
      const row = this.storage.sql.exec<{ commit_id: string; checkpoint: string }>('SELECT commit_id,checkpoint FROM runtime_lfs_retention_outbox ORDER BY rowid LIMIT 1').toArray()[0];
      if (!row) return;
      const { publicationId, acceptedPublicationIds: _acceptedPublicationIds, ...checkpoint } = RetentionCheckpointSchema.parse(JSON.parse(row.checkpoint));
      // What the versions of now name, of every repository: the cloud lets go of what only an earlier one did.
      const uncommitted = this.repositories().flatMap(repo => this.checkpointOf(repo)?.lfs?.objects ?? []).filter(object => object.source === 'r2' && object.uncommitted);
      await this.retainLfs(checkpoint, publicationId, uncommitted);
      this.storage.sql.exec('DELETE FROM runtime_lfs_retention_outbox WHERE commit_id=? AND checkpoint=?', row.commit_id, row.checkpoint);
      await this.storage.sync();
    }
  }
  lfsRoots(): Checkpoint[] { return readRuntimeLfsRoots(this.storage); }
  reconcileLfsSources(objects: readonly GitLfsConfirmedObject[]): Promise<void> { return reconcileRuntimeLfsSources(this.storage, objects); }
  private complete(input: Invocation, result: RuntimeToolResult): void {
    this.storage.sql.exec('UPDATE runtime_cloud_files SET pending=NULL,result=? WHERE id=?', JSON.stringify(result), input.attemptId);
  }
}

/** Inspect durable roots without constructing a runtime or executing retention callbacks. */
export function readRuntimeLfsRoots(storage: DurableObjectStorage): Checkpoint[] {
  const tables = new Set(storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").toArray().map(row => row.name));
  const roots: Checkpoint[] = [];
  const add = (encoded: string | null) => { if (encoded) roots.push(RuntimeGitCheckpointSchema.parse(JSON.parse(encoded))); };
  if (tables.has('runtime_code_snapshot')) for (const row of storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot')) add(row.checkpoint);
  // Every repository's checkpoint; the first's is the `runtime_code_snapshot` row as well.
  if (tables.has('runtime_workspace_state')) for (const row of storage.sql.exec<{ repositories_json: string }>('SELECT repositories_json FROM runtime_workspace_state')) {
    for (const entry of Object.values(WorkspaceStateSchema.shape.repositories.parse(JSON.parse(row.repositories_json)))) roots.push(entry.checkpoint);
  }
  if (tables.has('runtime_lfs_retention_outbox')) for (const row of storage.sql.exec<{ checkpoint: string; previous: string | null }>('SELECT checkpoint,previous FROM runtime_lfs_retention_outbox')) { add(row.checkpoint); add(row.previous); }
  if (tables.has('runtime_cloud_files')) for (const row of storage.sql.exec<{ pending: string }>('SELECT pending FROM runtime_cloud_files WHERE pending IS NOT NULL')) roots.push(PendingSchema.parse(JSON.parse(row.pending)).previous);
  if (tables.has('runtime_machine_publications')) for (const row of storage.sql.exec<{ pending: string }>('SELECT pending FROM runtime_machine_publications WHERE pending IS NOT NULL')) {
    const pending = MachinePendingSchema.parse(JSON.parse(row.pending));
    roots.push(pending.checkpoint);
    if (pending.current) roots.push(pending.current);
    if (pending.base) roots.push(pending.base);
  }
  return roots;
}

/** Persist source transitions without recovery, inference, or cross-authority callbacks. */
export async function reconcileRuntimeLfsSources(storage: DurableObjectStorage, objects: readonly GitLfsConfirmedObject[]): Promise<void> {
  const tables = new Set(storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").toArray().map(row => row.name));
  const confirmed = new Map(objects.map(object => [object.oid, object]));
  const transition = (checkpoint: Checkpoint): Checkpoint => ({ ...checkpoint, ...(checkpoint.lfs ? { lfs: { ...checkpoint.lfs, objects: checkpoint.lfs.objects.map(object => { const origin = confirmed.get(object.oid); return origin?.size === object.size ? { ...object, source: 'origin' as const, location: origin.location } : object; }) } } : {}) });
  const encoded = (value: string) => JSON.stringify(transition(RetentionCheckpointSchema.parse(JSON.parse(value))));
  // Only rows whose encoding changes are written; a row already transitioned reads the same.
  storage.transactionSync(() => {
    if (tables.has('runtime_code_snapshot')) for (const row of storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot').toArray()) {
      const checkpoint = encoded(row.checkpoint);
      if (checkpoint !== row.checkpoint) storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', checkpoint);
    }
    // A change of where an LFS object is stored is no change of the state's version (`checkpointIdentity`).
    if (tables.has('runtime_workspace_state')) for (const row of storage.sql.exec<{ repositories_json: string }>('SELECT repositories_json FROM runtime_workspace_state').toArray()) {
      const repositories = WorkspaceStateSchema.shape.repositories.parse(JSON.parse(row.repositories_json));
      const next = JSON.stringify(Object.fromEntries(Object.entries(repositories).map(([repoId, entry]) => [repoId, { ...entry, checkpoint: transition(entry.checkpoint) }])));
      if (next !== JSON.stringify(repositories)) storage.sql.exec('UPDATE runtime_workspace_state SET repositories_json=? WHERE singleton=1', next);
    }
    if (tables.has('runtime_code_commits')) for (const row of storage.sql.exec<{ commit_id: string; checkpoint: string }>('SELECT commit_id,checkpoint FROM runtime_code_commits').toArray()) {
      const checkpoint = encoded(row.checkpoint);
      if (checkpoint !== row.checkpoint) storage.sql.exec('UPDATE runtime_code_commits SET checkpoint=? WHERE commit_id=?', checkpoint, row.commit_id);
    }
    if (tables.has('runtime_lfs_retention_outbox')) for (const row of storage.sql.exec<{ commit_id: string; checkpoint: string; previous: string | null }>('SELECT commit_id,checkpoint,previous FROM runtime_lfs_retention_outbox').toArray()) {
      const checkpoint = encoded(row.checkpoint), previous = row.previous ? encoded(row.previous) : null;
      if (checkpoint !== row.checkpoint || previous !== row.previous) storage.sql.exec('UPDATE runtime_lfs_retention_outbox SET checkpoint=?,previous=? WHERE commit_id=?', checkpoint, previous, row.commit_id);
    }
    if (tables.has('runtime_cloud_files')) for (const row of storage.sql.exec<{ id: string; pending: string }>('SELECT id,pending FROM runtime_cloud_files WHERE pending IS NOT NULL').toArray()) {
      const pending = PendingSchema.parse(JSON.parse(row.pending));
      const next = JSON.stringify({ ...pending, previous: transition(pending.previous) });
      if (next !== row.pending) storage.sql.exec('UPDATE runtime_cloud_files SET pending=? WHERE id=?', next, row.id);
    }
    if (tables.has('runtime_machine_publications')) for (const row of storage.sql.exec<{ id: string; pending: string | null; checkpoint: string | null }>('SELECT id,pending,checkpoint FROM runtime_machine_publications').toArray()) {
      const checkpoint = row.checkpoint && encoded(row.checkpoint);
      if (checkpoint !== row.checkpoint) storage.sql.exec('UPDATE runtime_machine_publications SET checkpoint=? WHERE id=?', checkpoint, row.id);
      if (row.pending) {
        const pending = MachinePendingSchema.parse(JSON.parse(row.pending));
        const next = JSON.stringify({ ...pending, checkpoint: transition(pending.checkpoint), current: pending.current && transition(pending.current), base: pending.base && transition(pending.base) });
        if (next !== row.pending) storage.sql.exec('UPDATE runtime_machine_publications SET pending=? WHERE id=?', next, row.id);
      }
    }
  });
  await storage.sync();
}

/** Git attributes use C-quoted patterns and whitespace-delimited attributes. */
function attributeTokens(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return [];
  if (!trimmed.startsWith('"')) {
    const match = /^((?:\\.|[^\s])+)(?:\s+(.*))?$/u.exec(trimmed);
    if (!match) throw new Error('Unsupported HEAD attributes require a machine before cloud editing');
    return [match[1]!, ...(match[2]?.split(/\s+/u) ?? [])];
  }
  const quoted = /^("(?:\\.|[^"\\])*")\s*(.*)$/u.exec(trimmed);
  if (!quoted) throw new Error('Unsupported quoted HEAD attributes require a machine before cloud editing');
  try { return [z.string().parse(JSON.parse(quoted[1]!.replace(/\\([0-7]{1,3})/gu, (_match, octal: string) => `\\u${Number.parseInt(octal, 8).toString(16).padStart(4, '0')}`))), ...quoted[2]!.split(/\s+/u)]; }
  catch { throw new Error('Unsupported quoted HEAD attributes require a machine before cloud editing'); }
}
function attributeMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith('/')) return false;
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  const candidate = anchored ? path : path.slice(path.lastIndexOf('/') + 1);
  let expression = '^';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*' && (index === 0 || pattern[index - 1] === '/') && (index + 2 === pattern.length || pattern[index + 2] === '/')) {
        index++;
        if (pattern[index + 1] === '/') { expression += '(?:.*/)?'; index++; } else expression += '.*';
      } else expression += '[^/]*';
    } else if (char === '?') expression += '[^/]';
    else if (char === '[') {
      const end = pattern.indexOf(']', index + 1);
      if (end < 0) throw new Error('Unsupported HEAD attribute pattern requires a machine before cloud editing');
      const group = pattern.slice(index + 1, end);
      if (!group || group.includes('[') || group.includes('\\') || group.includes('/')) throw new Error('Unsupported HEAD attribute class requires a machine before cloud editing');
      expression += `[${group.startsWith('!') ? `^${group.slice(1)}` : group}]`; index = end;
    } else if (char === '\\' && index + 1 < pattern.length) { index++; expression += pattern[index]!.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'); }
    else expression += char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  }
  try { return new RegExp(`${expression}$`, 'u').test(candidate); }
  catch { throw new Error('Unsupported HEAD attribute pattern requires a machine before cloud editing'); }
}
