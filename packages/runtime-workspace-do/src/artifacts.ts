import { z } from 'zod';
import { Result, TaggedError } from 'better-result';
import { artifactsPushRefusal, artifactsPushSize } from '@gitspace/protocol-workspace';
import { ARTIFACTS_COPY_DEPTH, ArtifactsSnapshotError, copyNegotiation, deleteRefsExcept, initializeArtifactsRepository, NEGOTIATION_WINDOW, publishRef, readAdvertisedRefs, SnapshotObjects, transferCommit, validateSnapshotPath, writeArtifactsSnapshot, type GitHttpAuth, type WriteLease, type WriteSnapshotInput } from './artifacts-snapshot.js';
import { changedSnapshotEntries, planSnapshotMerge, snapshotEntries, type LeftOutLargeFiles } from './artifacts-merge.js';
import type { RuntimeGitCheckpoint } from './artifacts-snapshot.js';
import { artifactsRepositoryOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { SaveSteps } from './save-times.js';
export { ArtifactsSnapshotError, type RuntimeGitCheckpoint, type SnapshotMutation, type WriteSnapshotInput } from './artifacts-snapshot.js';

/** How an origin is read: null for a public origin read without credentials, or the credentials of a covered one,
 * requested only once the origin is actually contacted (issuing them costs a request of their own). */
export type OriginCredentials = (() => Promise<GitHttpAuth>) | null;
/** Artifacts write leases outlive a streamed transfer's request. */
const TRANSFER_LEASE_SECONDS = 900;
/** A workspace's saves share a write token this long, and take the next one while it still has the spare time left. */
const WRITE_LEASE_SECONDS = 900;
const WRITE_LEASE_SPARE_SECONDS = 120;

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/u);
const repositorySchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);

/** Workerd handles own a disposable RPC stub; getPlatformProxy handles may not. */
export async function disposeArtifactsRepository(repo: ArtifactsRepo): Promise<void> {
  await repo[Symbol.dispose]?.();
}

/** Reads of one repository: at most this many in flight across every walk of a merge, listing or paced reader. */
export const REPOSITORY_READS = 16;
/** A merge of a large repository makes thousands of reads; under that load Artifacts fails some with "An internal
 * error occurred.", and one such failure otherwise failed the whole publication on every retry. Each read is tried
 * this many times, waiting 250 ms, 0.5 s, 1 s and 2 s between tries, before its error stands. */
const READ_ATTEMPTS = 5;
/** Creates of a machine seed target tried while a refused import still holds its name, waiting 0.5 s, 1 s, 2 s and 4 s
 * between tries. */
const SEED_CREATE_ATTEMPTS = 5;
/** Forks of a new workspace's repository tried while an interrupted fork still holds its name, deleting it before each
 * retry and waiting 0.5 s, 1 s, 2 s and 4 s: Artifacts refuses a name for about 2 s after deleting it. */
const WORKSPACE_FORK_ATTEMPTS = 5;
type RepositoryReads = Omit<Pick<ArtifactsRepo, 'readTree' | 'readBlob' | 'readCommit' | 'readFile' | 'info' | 'createToken' | 'revokeToken'>, 'readBlob'> & { readBlob(oid: string, maxBytes?: number): Promise<Blob | null> };
/** One Artifacts read, tried up to READ_ATTEMPTS times; the error that stands names the call and the object, since the
 * provider's own message names neither. */
async function attemptRead<T>(operation: string, oid: string, call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await call(); }
    catch (error) {
      if (attempt >= READ_ATTEMPTS) throw new Error(`${operation} ${oid}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    }
  }
}
/** Blobs up to this size are loaded inside the retried read: the largest limit a reader checks (the 8 MiB cloud read
 * and merge text limits). */
const LOADED_BLOB_BYTES = 8 * 1024 * 1024;
/** A blob's bytes arrive when it is read, not when the call returns; reading them inside the attempt retries and names
 * a failure to fetch them. A larger blob comes back unread: readers refuse it by its size, so its bytes are never
 * fetched (one that reads it anyway reads it outside the retry). */
const loadedBlob = async (blob: Blob | null, maxBytes = LOADED_BLOB_BYTES) => blob && blob.size <= maxBytes ? new Blob([await blob.arrayBuffer()]) : blob;
/** The repository handle as merges and listings use it: reads paced and retried, each tree and commit read once (the
 * versions a merge compares share most of their directories), writes passed through. */
function pacedRepository(repo: ArtifactsRepo): RepositoryReads {
  const trees = new Map<string, Promise<ArtifactsTreeEntry[] | null>>(), commits = new Map<string, Promise<ArtifactsCommitMetadata | null>>();
  let active = 0;
  const waiting: Array<() => void> = [];
  const read = async <T>(operation: string, oid: string, call: () => Promise<T>): Promise<T> => {
    if (active >= REPOSITORY_READS) await new Promise<void>(resolve => waiting.push(resolve));
    active++;
    try { return await attemptRead(operation, oid, call); }
    finally {
      active--;
      waiting.shift()?.();
    }
  };
  return {
    readTree: oid => {
      let entries = trees.get(oid);
      if (!entries) {
        entries = read('readTree', oid, () => repo.readTree(oid));
        trees.set(oid, entries);
        void entries.catch(() => trees.delete(oid));
      }
      return entries;
    },
    readBlob: (oid, maxBytes) => read('readBlob', oid, async () => loadedBlob(await repo.readBlob(oid), maxBytes)),
    readCommit: oid => {
      let commit = commits.get(oid);
      if (!commit) {
        commit = read('readCommit', oid, () => repo.readCommit(oid));
        commits.set(oid, commit);
        void commit.catch(() => commits.delete(oid));
      }
      return commit;
    },
    readFile: query => read('readFile', `${query.ref}:${query.path}`, async () => loadedBlob(await repo.readFile(query))),
    info: () => repo.info(),
    createToken: (scope, ttl) => repo.createToken(scope, ttl),
    revokeToken: id => repo.revokeToken(id),
  };
}
/** `repo` with every call made through `waiting`, which times how long its caller waits for Artifacts. */
function timedRepository(repo: RepositoryReads, waiting: SaveSteps['waiting']): RepositoryReads {
  return {
    readTree: oid => waiting(() => repo.readTree(oid)),
    readBlob: (oid, maxBytes) => waiting(() => repo.readBlob(oid, maxBytes)),
    readCommit: oid => waiting(() => repo.readCommit(oid)),
    readFile: query => waiting(() => repo.readFile(query)),
    info: () => waiting(() => repo.info()),
    createToken: (scope, ttl) => waiting(() => repo.createToken(scope, ttl)),
    revokeToken: id => waiting(() => repo.revokeToken(id)),
  };
}

/** Deterministic identities make interrupted create/import/fork operations recoverable. */
export function artifactsProjectRepository(projectId: string): string {
  return repositorySchema.parse(`project-${projectId}`);
}
export function artifactsWorkspaceRepository(workspaceId: string): string {
  return repositorySchema.parse(`workspace-${workspaceId}`);
}
/** A project-level repository: `repository` holds one of project `projectId`'s repositories as imported from its
 * origin, and every workspace's copy of that repository is forked from it or from the base workspace's. */
export interface ProjectCode { projectId: string; repository: string }
/** The project-level repository of the project's repository `repoId` in `list`, the project's repositories in the base
 * workspace's layout: `project-<projectId>` for the first (and without `repository`), else the base workspace's copy of
 * that repository (`artifactsRepositoryOf`; the base workspace's id is the project's). */
export function projectCode(projectId: string, repository?: { list: readonly WorkspaceRepository[]; repoId: string }): ProjectCode {
  if (!repository || repository.list[0]?.repoId === repository.repoId) return { projectId, repository: artifactsProjectRepository(projectId) };
  return { projectId, repository: artifactsRepositoryOf(repository.list, projectId, repository.repoId) };
}

/** An SSH address of a repository, `ssh://…` or scp-style (`git@host:path`), which is no URL. */
const SSH_ADDRESS = /^(?:ssh:\/\/|(?:[^/:@\s]+@)?[^/:@\s]+:(?![/:]))/iu;
export type ProjectImportRequiresMachineReason = 'private' | 'too-large' | 'pending' | 'ssh';
const PROJECT_IMPORT_REQUIRES_MACHINE_MESSAGES: Record<ProjectImportRequiresMachineReason, string> = {
  private: "This repository is private and your GitHub App doesn't cover it. On this project's page, install the GitSpace App on the repository's owner, or copy it in through one of your machines that can read it.",
  'too-large': "This repository is larger than Cloudflare Artifacts' 40 MB import limit. On this project's page, copy it in through one of your machines that can read it.",
  pending: "This repository hasn't been copied into GitSpace yet. On this project's page, copy it in through one of your machines that can read it, or install the GitSpace App on the repository's owner.",
  ssh: "GitSpace doesn't read an SSH address off GitHub itself. On this project's page, copy this repository in through one of your machines that can read it: a team machine uses the team's SSH key, your own computer uses yours.",
};
/** Artifacts cannot import this origin itself: one of the account's machines copies the base branch into the project
 * repository. A refused import leaves that repository empty as the machine's target (`ensureMachineSeedTarget`). */
export class ProjectImportRequiresMachineError extends TaggedError('ProjectImportRequiresMachineError')<{ reason: ProjectImportRequiresMachineReason; message: string }> {
  constructor(reason: ProjectImportRequiresMachineReason, message = PROJECT_IMPORT_REQUIRES_MACHINE_MESSAGES[reason]) {
    super({ reason, message });
  }
}
/** An origin does not advertise the source ref an import asked for. */
export class SourceRefMissingError extends TaggedError('SourceRefMissingError')<{ ref: string; message: string }> {}
/** What a machine seed target's description says after a covered import Artifacts refused as too large however little
 * history it carried, followed by the sizes the refusal reported. */
const TOO_LARGE_TO_COPY = 'too large to copy in the cloud';
/** The `too-large` message of a covered import's refusal, naming the refused push's size and the limit when reported. */
function tooLargeToCopyMessage(push: { size: string; limit: string } | null): string {
  const sizes = push ? `the smallest copy GitSpace can send is ${push.size}, and Cloudflare Artifacts takes at most ${push.limit} in one push` : 'Cloudflare Artifacts refused even the smallest copy GitSpace can send';
  return `This repository is too large for GitSpace to copy in the cloud: ${sizes}. On this project's page, copy it in through one of your machines that can read it.`;
}
const ArtifactsImportRefusalSchema = z.object({ name: z.literal('ArtifactsError'), code: z.enum(['REMOTE_AUTH_REQUIRED', 'MEMORY_LIMIT']) });
const IMPORT_REFUSAL_REASONS: Record<z.infer<typeof ArtifactsImportRefusalSchema>['code'], ProjectImportRequiresMachineReason> = { REMOTE_AUTH_REQUIRED: 'private', MEMORY_LIMIT: 'too-large' };
const ArtifactsAlreadyExistsSchema = z.object({ name: z.literal('ArtifactsError'), code: z.literal('ALREADY_EXISTS') });
const ArtifactsForkInProgressSchema = z.object({ name: z.literal('ArtifactsError'), code: z.literal('FORK_IN_PROGRESS') });
const FORK_CONCURRENCY_ATTEMPTS = 6;
/** Retries `FORK_IN_PROGRESS` briefly when an older Artifacts cell rejects concurrent forks of the same parent. */
async function forkWithRetry(
  source: ArtifactsRepo,
  name: string,
  options: Parameters<ArtifactsRepo['fork']>[1],
): Promise<ArtifactsCreateRepoResult> {
  for (let attempt = 1; ; attempt++) {
    try { return await source.fork(name, options); }
    catch (error) {
      if (!ArtifactsForkInProgressSchema.safeParse(error).success || attempt >= FORK_CONCURRENCY_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, 150 * 2 ** (attempt - 1)));
    }
  }
}
export const ArtifactsNotFoundSchema = z.object({ name: z.literal('ArtifactsError'), code: z.literal('NOT_FOUND') });

/** The branch names Artifacts resolves: Git's ref rules over letters, digits, `.`, `_`, `-` and `/`. */
export function isSupportedBranchName(branch: string): boolean {
  return branch !== 'HEAD' && !branch.startsWith('refs/') && /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u.test(branch) && !branch.includes('..') && !branch.includes('//')
    && !branch.endsWith('/') && !branch.split('/').some(part => part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'));
}

/** Object reads through one repository handle, opened by the first read; `close` releases it. */
export interface ArtifactsRepositoryReader {
  readTree(oid: string): Promise<ArtifactsTreeEntry[] | null>;
  readBlob(oid: string, maxBytes?: number): Promise<Blob | null>;
  readCommit(oid: string): Promise<ArtifactsCommitMetadata | null>;
  log(commit: string, limit: number): Promise<ArtifactsCommitMetadata[]>;
  close(): Promise<void>;
}

/** Object reads through one repository handle, opened by the first read, paced at `REPOSITORY_READS` and retried as a
 * merge's are; each tree is read once. `close` releases the handle. */
export interface ArtifactsPacedReader {
  readTree(oid: string): Promise<ArtifactsTreeEntry[] | null>;
  readBlob(oid: string): Promise<Blob | null>;
  readCommit(oid: string): Promise<ArtifactsCommitMetadata | null>;
  readFile(commit: string, path: string): Promise<Blob | null>;
  close(): Promise<void>;
}

/** The binding is supplied by the tenant Worker, never an account control-plane token. */
export class ArtifactsCodeStore {
  /** The objects snapshot writes of one repository share; a workspace runtime's store writes one repository. */
  private written: { repository: string; objects: SnapshotObjects } | undefined;
  /** The token of the repository written last: in memory only, never stored, and ended by its own expiry. */
  private lease: (WriteLease & { repository: string; until: number }) | undefined;
  /** With `storage`, a workspace object's, those objects outlive its sleep. */
  constructor(private readonly binding: Artifacts, private readonly storage?: Pick<DurableObjectStorage, 'sql'>) {}

  private objectsOf(repository: string): SnapshotObjects {
    if (this.written?.repository !== repository) this.written = { repository, objects: new SnapshotObjects(this.storage ? { storage: this.storage, repository } : undefined) };
    return this.written.objects;
  }

  /** The token to write `repository`, asked for now unless the one held still lasts, so it is there when the write needs it. */
  private leaseOf(repository: string, repo: Pick<ArtifactsRepo, 'info' | 'createToken'>): (renew?: 'renew') => Promise<WriteLease> {
    const ask = async (): Promise<WriteLease> => {
      const until = Date.now() + WRITE_LEASE_SECONDS * 1000;
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', WRITE_LEASE_SECONDS)]);
      this.lease = { repository, remote: info.remote, token: token.plaintext, until };
      return this.lease;
    };
    const held = this.lease;
    const first = held?.repository === repository && held.until - Date.now() > WRITE_LEASE_SPARE_SECONDS * 1000 ? Promise.resolve(held) : ask();
    // The write that awaits it fails with it; a write that ends before then has no use for it.
    first.catch(() => undefined);
    return renew => renew ? ask() : first;
  }

  async writeSnapshot(input: WriteSnapshotInput & Partial<SaveSteps>) {
    const waiting: SaveSteps['waiting'] = input.waiting ?? (call => call());
    const opened = await Result.tryPromise({
      try: () => waiting(() => this.binding.get(repositorySchema.parse(input.repository))),
      catch: error => new ArtifactsSnapshotError({ operation: 'openRepository', certainty: 'not-published', message: error instanceof Error ? error.message : String(error) }),
    });
    if (opened.isErr()) return opened;
    input.mark?.('open');
    const repo = opened.value;
    try {
      const timed = timedRepository(repo, waiting);
      return await writeArtifactsSnapshot(timed, { ...input, objects: this.objectsOf(input.repository), lease: this.leaseOf(input.repository, timed) }, (url, init) => waiting(() => fetch(url, init)));
    }
    finally { await waiting(() => disposeArtifactsRepository(repo)); input.mark?.('dispose'); }
  }

  async mergeSnapshot(input: { repository: string; workspaceId: string; previous: RuntimeGitCheckpoint; base: RuntimeGitCheckpoint; machine: RuntimeGitCheckpoint; forcePublication?: boolean; leftOut?: LeftOutLargeFiles; uncommittedStays?: boolean } & Pick<WriteSnapshotInput, 'planned'> & Partial<SaveSteps>) {
    const waiting: SaveSteps['waiting'] = input.waiting ?? (call => call());
    const opened = await Result.tryPromise({ try: () => waiting(() => this.binding.get(repositorySchema.parse(input.repository))), catch: error => new ArtifactsSnapshotError({ operation: 'openRepository', certainty: 'not-published', message: String(error) }) });
    if (opened.isErr()) return opened;
    input.mark?.('open');
    const repo = opened.value, objects = this.objectsOf(input.repository);
    try {
      const paced = timedRepository(pacedRepository(repo), waiting), lease = this.leaseOf(input.repository, paced);
      const plan = await Result.tryPromise({
        try: async () => {
          // Asked together with what the merge reads first, and answered before anything is written: a version is never
          // made of a snapshot whose commits did not arrive.
          const { indexCommit, trackedWorktreeCommit, worktreeCommit, headCommit } = input.machine;
          const arrived = Promise.all([...new Set([indexCommit, trackedWorktreeCommit, worktreeCommit, ...(headCommit === null ? [] : [headCommit])])].map(async commit => {
            if (!await paced.readCommit(commit)) throw new ArtifactsSnapshotError({ operation: 'findSnapshot', certainty: 'not-published', unarrived: true, message: 'The files did not reach the cloud: Artifacts does not hold the commits of this snapshot' });
          }));
          // What the version is written after. Kept from when it was written or read, unless this workspace never did.
          const before = Promise.all([input.previous.worktreeCommit, input.previous.trackedWorktreeCommit].map(async commit => {
            const found = objects.commit(commit) ? null : await paced.readCommit(commit);
            if (found) objects.keepCommit(commit, found);
          }));
          const [planned] = await Promise.all([
            planSnapshotMerge(paced, input.base, input.previous, input.machine, input).catch(async (error: unknown) => { await arrived; throw error; }),
            arrived, before,
          ]);
          return planned;
        },
        catch: error => error instanceof ArtifactsSnapshotError ? error : new ArtifactsSnapshotError({ operation: 'planSnapshotMerge', certainty: 'not-published', message: String(error) }),
      });
      if (plan.isErr()) return plan;
      input.mark?.('plan');
      return await writeArtifactsSnapshot(paced, { ...input, ...plan.value, objects, lease }, (url, init) => waiting(() => fetch(url, init)));
    } finally { await waiting(() => disposeArtifactsRepository(repo)); input.mark?.('dispose'); }
  }

  async listSnapshotPaths(repository: string, tree: string): Promise<string[]> {
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try { return [...(await snapshotEntries(pacedRepository(repo), tree)).keys()].sort(); }
    finally { await disposeArtifactsRepository(repo); }
  }

  /** The file paths that differ between two trees, `present` when the second holds them; reads only the directories
   * whose hashes differ. */
  async changedSnapshotPaths(repository: string, before: string, after: string): Promise<Array<{ path: string; present: boolean }>> {
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try { return (await changedSnapshotEntries(pacedRepository(repo), before, after)).map(change => ({ path: change.path, present: change.after !== undefined })); }
    finally { await disposeArtifactsRepository(repo); }
  }

  /** Inventories of several trees through one repository handle; subtrees they share are read once. */
  async listSnapshotInventories(repository: string, trees: readonly string[]) {
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try {
      const read = new Map<string, Promise<ArtifactsTreeEntry[] | null>>();
      const reader = {
        readTree(oid: string) {
          let entries = read.get(oid);
          if (!entries) { entries = repo.readTree(commitSchema.parse(oid)); read.set(oid, entries); }
          return entries;
        },
      };
      return await Promise.all(trees.map(tree => snapshotEntries(reader, tree)));
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** A request's many object reads share one handle instead of opening one per object. */
  reader(repository: string): ArtifactsRepositoryReader {
    const name = repositorySchema.parse(repository);
    let opened: Promise<{ handle: ArtifactsRepo; paced: RepositoryReads }> | null = null;
    const open = () => {
      if (!opened) {
        opened = this.open(name).then(handle => ({ handle, paced: pacedRepository(handle) }));
        void opened.catch(() => { opened = null; });
      }
      return opened;
    };
    return {
      readTree: async oid => { const ref = commitSchema.parse(oid); return (await open()).paced.readTree(ref); },
      readBlob: async (oid, maxBytes) => { const ref = commitSchema.parse(oid); return (await open()).paced.readBlob(ref, maxBytes); },
      readCommit: async oid => { const ref = commitSchema.parse(oid); return (await open()).paced.readCommit(ref); },
      log: async (commit, limit) => {
        const ref = commitSchema.parse(commit);
        const { handle } = await open();
        return attemptRead('log', ref, () => handle.log({ ref, limit }));
      },
      close: async () => {
        const entry = await opened?.catch(() => null);
        if (entry) await disposeArtifactsRepository(entry.handle);
      },
    };
  }

  /** A walk's many object reads through one handle (`ArtifactsPacedReader`). */
  pacedReader(repository: string): ArtifactsPacedReader {
    let opened: Promise<{ repo: ArtifactsRepo; reads: RepositoryReads }> | null = null;
    const reads = async () => (await (opened ??= this.open(repository).then(repo => ({ repo, reads: pacedRepository(repo) })))).reads;
    return {
      readTree: async oid => (await reads()).readTree(commitSchema.parse(oid)),
      readBlob: async oid => (await reads()).readBlob(commitSchema.parse(oid)),
      readCommit: async oid => (await reads()).readCommit(commitSchema.parse(oid)),
      readFile: async (commit, path) => {
        commitSchema.parse(commit);
        validateSnapshotPath(path);
        return (await reads()).readFile({ ref: commit, path });
      },
      close: async () => {
        const handle = await opened?.catch(() => null);
        if (handle) await disposeArtifactsRepository(handle.repo);
      },
    };
  }

  async info(repository: string) {
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try { return await repo.info(); }
    finally { await disposeArtifactsRepository(repo); }
  }

  /** The first checkpoint of a workspace: its branch tip, or `source`, another workspace's checkpoint (uncommitted
   * edits included) whose objects its fork holds. */
  async initialCheckpoint(
    repository: string,
    workspaceId: string,
    branch: string,
    source: RuntimeGitCheckpoint | null = null,
    recovery: { fallbackCommit?: string | null; recoverFromCheckpointRef?: boolean } | null = null,
  ) {
    let commit = await this.resolveRef(repository, `refs/heads/${branch}`);
    const repo = await this.binding.get(repositorySchema.parse(repository));
    const checkpointRef = `refs/gitspace/spaces/${workspaceId}/checkpoints`;
    // Creation is replayable at the same tip (a concurrent first read creates it too), but never rewinds an advanced ref.
    const createRef = async (ref: string, target: string) => {
      const info = await repo.info();
      const token = await repo.createToken('write', 60);
      try { await publishRef({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, ref, previous: null, commit: target }); }
      catch (error) {
        const current = ref.startsWith('refs/heads/') ? await this.resolveRef(repository, ref) : await this.resolveAdvertisedRef(repository, ref);
        if (current !== target) throw error;
      }
      finally { await repo.revokeToken(token.id); }
    };
    try {
      if (source) {
        if (!await repo.readCommit(source.worktreeCommit)) throw new Error(`The source workspace's working copy ${source.worktreeCommit} is not in ${repository}`);
        await createRef(checkpointRef, source.worktreeCommit);
        return { ...source, checkpointRef, branch };
      }
      if (commit === null) {
        // A missing destination branch in a populated fork is not an empty import.
        // HEAD is represented by omitting ref, not by the literal string "HEAD".
        if ((await repo.log({ limit: 1 })).length > 0) {
          if (!recovery) return null;
          // Self-heal a populated workspace fork whose branch ref was not published (or lost)
          // if the workspace's own checkpoint ref or recorded source commit is already present.
          const checkpointTip = recovery.recoverFromCheckpointRef ? await this.resolveAdvertisedRef(repository, checkpointRef) : null;
          const fallback = recovery.fallbackCommit ?? null;
          const recovered = checkpointTip && await repo.readCommit(checkpointTip)
            ? checkpointTip
            : (fallback && await repo.readCommit(fallback) ? fallback : null);
          if (!recovered) return null;
          await createRef(`refs/heads/${branch}`, recovered);
          commit = recovered;
        } else {
          const initial = await initializeArtifactsRepository(repo, { workspaceId, branch });
          return { checkpointRef, headCommit: null, branch, indexCommit: initial.indexCommit, trackedWorktreeCommit: initial.trackedWorktreeCommit, worktreeCommit: initial.worktreeCommit, indexTree: initial.tree, worktreeTree: initial.tree };
        }
      }
      const metadata = await repo.readCommit(commit);
      if (!metadata) throw new Error('Initial workspace commit is unavailable');
      // A fork holds the source's default branch, and this workspace's checkpoint ref only where creation copied the
      // commit it starts from there. Publish that ref before the runtime can persist or hand out its checkpoint.
      await createRef(checkpointRef, commit);
      return { checkpointRef, headCommit: commit, branch, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: metadata.treeHash, worktreeTree: metadata.treeHash };
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** Creates the repository `name` empty unless it exists; one a concurrent lease created first counts. Its first
   * publication fills it. */
  async ensureEmptyRepository(name: string, description: string): Promise<void> {
    const created = await this.binding.create(name, { readOnly: false, description }).catch((error: unknown) => {
      if (ArtifactsAlreadyExistsSchema.safeParse(error).success) return null;
      throw error;
    });
    if (!created) return;
    const repo = await this.binding.get(name);
    try { await repo.revokeToken(created.token); }
    finally { await disposeArtifactsRepository(repo); }
  }

  async ensureEmptyProject(project: ProjectCode, branch: string) {
    const name = project.repository;
    // Written atomically with repository creation: only our scratch repositories
    // may resume a failed initial push. Never seed a pre-existing imported repo.
    const description = `GitSpace scratch project ${project.projectId} (${branch})`;
    const existing = await this.find(name);
    if (existing) {
      if (existing.description === description && await this.resolveRef(name, `refs/heads/${branch}`) === null) {
        const repo = await this.binding.get(name);
        try {
          if ((await repo.log({ limit: 1 })).length === 0) await initializeArtifactsRepository(repo, { branch });
        }
        finally { await disposeArtifactsRepository(repo); }
      }
      return this.info(name);
    }
    const created = await this.binding.create(name, { setDefaultBranch: branch, readOnly: false, description });
    const repo = await this.binding.get(name);
    try {
      await repo.revokeToken(created.token);
      await initializeArtifactsRepository(repo, { branch });
      return await repo.info();
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** Whether the project-level repository is `absent`, `pending` (created, its base branch never landed: an interrupted
   * import or a machine seed still pushing) or `complete`. A resolvable default branch keeps a completed import usable
   * after the project's base branch changes. */
  private async importState(project: ProjectCode, branch: string | undefined): Promise<'absent' | 'pending' | 'complete'> {
    const name = project.repository;
    const existing = await this.find(name);
    if (!existing) return 'absent';
    const base = branch === undefined || branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}`;
    // An explicitly migrated unborn base is complete without a branch, not a pending machine seed.
    const migratedUnborn = branch !== undefined && existing.description?.startsWith(`GitSpace legacy-migrated unborn project ${project.projectId} (${branch}) from sha256:`);
    return !migratedUnborn && await this.resolveRef(name, base) === null && (base === 'HEAD' || await this.resolveRef(name, 'HEAD') === null) ? 'pending' : 'complete';
  }

  /** Whether the project-level repository holds its origin's history, so a workspace can fork it without importing. */
  async projectImported(project: ProjectCode, branch: string): Promise<boolean> {
    return await this.importState(project, branch) === 'complete';
  }

  /** Whether the project-level repository is a machine's copy target its base branch has not reached yet: the cloud's
   * import was refused, and one of the account's machines copies the base branch in. */
  async awaitsMachineSeed(project: ProjectCode, branch: string): Promise<boolean> {
    const existing = await this.find(project.repository);
    return existing?.description?.startsWith(`GitSpace machine-seeded project ${project.projectId} `) === true && await this.importState(project, branch) === 'pending';
  }

  /** The project-level repository with its origin's history. Artifacts' native import reads a public origin and cannot
   * send credentials, so a covered origin's repository is created empty and its base branch streamed in over
   * authenticated smart HTTP; an empty repository whose branch never landed (an interrupted import) is filled the same
   * way, unless a covered import was refused as too large, which only a machine's copy fills. An SSH origin is never
   * read here: its repository is created empty, for a machine's copy. */
  async importProject(project: ProjectCode, source: { url: string; branch?: string }, credentials: OriginCredentials) {
    const name = project.repository;
    const ssh = SSH_ADDRESS.test(source.url) && !URL.parse(source.url)?.password;
    const state = await this.importState(project, source.branch);
    if (state !== 'absent') {
      if (state === 'pending') {
        const description = (await this.find(name))?.description ?? '';
        if (description.includes(TOO_LARGE_TO_COPY)) throw new ProjectImportRequiresMachineError('too-large', tooLargeToCopyMessage(artifactsPushSize(description)));
        if (credentials === null) throw new ProjectImportRequiresMachineError(ssh ? 'ssh' : 'pending');
        await this.importCoveredProject(project, source, credentials, true);
      }
      return this.info(name);
    }
    if (ssh) {
      await this.ensureMachineSeedTarget(project, source.branch ?? 'HEAD');
      throw new ProjectImportRequiresMachineError('ssh');
    }
    const url = URL.parse(source.url);
    if (url?.protocol !== 'https:' || url.username || url.password) throw new Error("GitSpace can't copy a repository in from this address. On this project's page, change Repository to its https:// address or its SSH address (git@host:owner/repository.git), with no password in it.");
    if (credentials !== null) {
      await this.importCoveredProject(project, source, credentials, false);
      return this.info(name);
    }
    const created = await this.binding.import({ source: { ...source, depth: ARTIFACTS_COPY_DEPTH }, target: { name } }).catch(async (error: unknown) => {
      const refusal = ArtifactsImportRefusalSchema.safeParse(error);
      if (!refusal.success) throw error;
      await this.ensureMachineSeedTarget(project, source.branch ?? 'HEAD');
      throw new ProjectImportRequiresMachineError(IMPORT_REFUSAL_REASONS[refusal.data.code]);
    });
    // Initial tokens are not persisted or exposed: callers mint explicitly scoped leases.
    const repo = await this.binding.get(name);
    try {
      await repo.revokeToken(created.token);
      return await repo.info();
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** A covered origin's base branch streamed into the project-level repository, created first unless it `exists`. The
   * branch is created only from absent, so an interrupted import resumes and a concurrent one cannot overwrite it. A
   * copy Artifacts refuses as too large however little history it carries leaves the repository, still empty, as a
   * machine's copy target recording the refusal. */
  private async importCoveredProject(project: ProjectCode, source: { url: string; branch?: string }, credentials: () => Promise<GitHttpAuth>, exists: boolean) {
    if (source.branch === undefined || !isSupportedBranchName(source.branch)) throw new Error('A covered origin is imported by its base branch name');
    const name = project.repository;
    const ref = `refs/heads/${source.branch}`;
    const auth = await credentials();
    const commit = (await readAdvertisedRefs({ remote: source.url, auth, refPrefix: ref })).get(ref);
    if (!commit) throw new Error(`The origin has no branch ${source.branch}`);
    if (!exists) {
      const created = await this.binding.create(name, { setDefaultBranch: source.branch, readOnly: false, description: `GitSpace authenticated import of project ${project.projectId} (${source.branch})` })
        .catch((error: unknown) => {
          // A concurrent first open created it; the branch transfer below is replayable.
          if (ArtifactsAlreadyExistsSchema.safeParse(error).success) return null;
          throw error;
        });
      if (created) {
        const repo = await this.binding.get(name);
        try { await repo.revokeToken(created.token); }
        finally { await disposeArtifactsRepository(repo); }
      }
    }
    try { await this.fetchIntoRepository(name, { remote: source.url, auth }, ref, commit, null); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (artifactsPushRefusal(message) !== 'too-large') throw error;
      const push = artifactsPushSize(message);
      // A repository's description is set only at creation: the empty one is created again as the machine's target.
      if (await this.discardEmptyProject(project)) {
        await this.ensureMachineSeedTarget(project, source.branch, `${TOO_LARGE_TO_COPY}${push ? `, push is ${push.size}, limit is ${push.limit}` : ''}`);
      }
      throw new ProjectImportRequiresMachineError('too-large', tooLargeToCopyMessage(push));
    }
  }

  /** Streams `commit` from an origin into a repository ref, negotiating with the repository's recent history (each have
   * declared shallow, since a machine seed may deliberately omit old history while retaining the original base commit
   * ID). The ref moves only from `previous` (null: absent), or from whatever it holds for `replace`. */
  private async fetchIntoRepository(repository: string, origin: { remote: string; auth: GitHttpAuth | null }, ref: string, commit: string, previous: string | null | 'replace'): Promise<void> {
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try {
      // An origin's history is not read here: every boundary is declared, as if it holds every parent.
      const negotiation = await copyNegotiation(await repo.log({ limit: NEGOTIATION_WINDOW }), async () => true);
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', TRANSFER_LEASE_SECONDS)]);
      const auth: GitHttpAuth = { kind: 'bearer', token: token.plaintext };
      try {
        await transferCommit({ source: origin, destination: { remote: info.remote, auth }, ref, previous, commit, negotiation, held: async held => await repo.readCommit(held) !== null });
      } finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** The empty repository one of the account's machines copies the base branch into, left by a refused import, its
   * description naming a `refusal` the cloud does not retry. Never imports or commits: importProject reports 'pending'
   * until the branch exists. */
  async ensureMachineSeedTarget(project: ProjectCode, branch: string, refusal: string | null = null) {
    const name = project.repository;
    if (await this.find(name)) return this.info(name);
    // An unresolved gitspace-source branch is recorded as 'HEAD', never a branch name.
    const description = `GitSpace machine-seeded project ${project.projectId} (${branch})${refusal === null ? '' : `: ${refusal}`}`;
    for (let attempt = 1; ; attempt++) {
      const created = await this.binding.create(name, { ...(branch === 'HEAD' ? {} : { setDefaultBranch: branch }), readOnly: false, description })
        .catch((error: unknown) => {
          if (ArtifactsAlreadyExistsSchema.safeParse(error).success) return null;
          throw error;
        });
      if (created !== null) {
        const repo = await this.binding.get(name);
        try {
          await repo.revokeToken(created.token);
          return await repo.info();
        } finally { await disposeArtifactsRepository(repo); }
      }
      // A concurrent seed or cloud import created it first; it is not ours to initialize.
      if (await this.find(name)) return this.info(name);
      // An import Artifacts just refused still holds the name: create answers ALREADY_EXISTS while the repository is
      // neither listed nor readable, for under 2 s (measured 2026-11-26). Every refused import is followed by this call.
      if (attempt >= SEED_CREATE_ATTEMPTS) throw new Error(`Artifacts still holds ${name} after a refused import; try again shortly`);
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 500 * 2 ** (attempt - 1));
      await promise;
    }
  }

  /** Seed a migrated base's canonical source from its committed HEAD, never its index/worktree.
   * Fork inside Artifacts: a valid graph can exceed the Worker's bounded pack buffer.
   * A creation marker makes interrupted seeds resumable without taking over unrelated repositories. */
  async seedLegacyProjectSource(input: { projectId: string; sourceRepository: string; branch: string; headCommit: string | null; sourceDigest: string }): Promise<void> {
    if (!isSupportedBranchName(input.branch)) throw new Error('Unsupported migrated project branch');
    const name = artifactsProjectRepository(input.projectId);
    const description = `GitSpace legacy-migrated ${input.headCommit === null ? 'unborn ' : ''}project ${input.projectId} (${input.branch}) from ${input.sourceDigest}`;
    let existing = await this.find(name);
    if (!existing) {
      let created: ArtifactsCreateRepoResult | null = null;
      try {
        if (input.headCommit === null) {
          created = await this.binding.create(name, { setDefaultBranch: input.branch, readOnly: false, description });
        } else {
          const source = await this.binding.get(repositorySchema.parse(input.sourceRepository));
          try {
            if ((await source.info()).defaultBranch !== input.branch) throw new Error('Migrated base repository has a different default branch');
            created = await forkWithRetry(source, name, { defaultBranchOnly: false, readOnly: false, description });
          } finally { await disposeArtifactsRepository(source); }
        }
      } catch (error) {
        if (!ArtifactsAlreadyExistsSchema.safeParse(error).success) throw error;
      }
      const repo = await this.binding.get(name);
      try {
        if (created) await repo.revokeToken(created.token);
        existing = await repo.info();
      } finally { await disposeArtifactsRepository(repo); }
    }
    const ref = `refs/heads/${input.branch}`;
    const current = await this.resolveRef(name, ref);
    if (input.headCommit !== null && current === input.headCommit) return;
    if (current !== null || existing.description !== description || await this.resolveRef(name, 'HEAD') !== null) throw new Error('Destination project repository differs from the closed legacy base; refusing to replace its source');
    if (input.headCommit !== null) await this.copyCommit(input.sourceRepository, name, ref, input.headCommit, null);
  }

  /** One of a new workspace's repositories, `name` (`artifactsRepositoryOf`), made by its creation. The default branch of
   * a donor is forked: `donor`, the base workspace's copy of the same repository (`workspace-<projectId>` for the
   * first), when it exists, else `source`. Then `start`, the commit the repository's first checkpoint is (null: unborn),
   * is copied from `source` to the workspace's checkpoint ref when the fork lacks it, negotiated against the forked
   * branch's history. A workspace forked from another workspace starts from that workspace's repository, which holds
   * commits the project never received.
   * The base workspace repository is the donor because a fork copies every object its donor stores, whichever branches
   * it keeps (a default-branch fork holds a pull request head's objects too). A project repository holds everything
   * copied or imported into it; the base workspace's holds the base branch and its recent history. Measured 2026-11-28
   * on an 870 MB monorepo's project, whose every-ref forks failed with "An internal error
   * occurred." after 5.5 minutes: a no-depth fetch of the project repository's base branch failed with HTTP 500 after
   * 41 s, one of the base workspace repository's took 29 s (178 MiB, 64 commits), and a pull request head the project
   * holds as a shallow root came as 5.6 MiB with the base branch's commits as haves (146 MiB without).
   * Only the default branch is forked. On single-branch scratch repositories of 300,000 objects a fork of every ref took
   * 368 s or had not finished when its caller gave up (211 s, 367 s); a default-branch fork took 22–91 s. Forks of a
   * repository holding 560 MB or more fail with "An internal error occurred." in about 30 s either way (420 MB: 52 s).
   * Resumable: a listed repository is a finished fork, and the checkpoint ref is moved to `start` (copied when the fork
   * lacks it) and stray refs deleted on every attempt. A fork runs only while
   * the request that started it lasts; an interrupted one leaves its name unlisted, unreadable and refusing a fork
   * (ALREADY_EXISTS) for good (still so 25 minutes later), so that name is deleted and forked again. Nothing else forks
   * a workspace's repository before its creation activates the workspace. A failure names the part that failed.
   * A default-branch fork carries the donor's `refs/gitspace` refs too (2026-11-30: a base workspace's checkpoint ref
   * and a machine cache's snapshot ref). Every ref but branches (the default one, and the workspace branch a retried
   * creation already set) and the workspace's own `refs/gitspace/spaces/<workspaceId>/` refs is deleted, after the
   * checkpoint ref holds `start`, so no commit the workspace starts from is left unreferenced. */
  async createWorkspaceRepository(input: { workspaceId: string; name: string; donor: string; source: string; start: string | null }): Promise<ArtifactsRepoInfo> {
    const { workspaceId, name, source, start } = input;
    const existed = await this.find(name);
    const forkFromDonor = async () => {
      const donor = await this.find(input.donor) ? input.donor : source;
      try { await this.forkDefaultBranch(donor, name); }
      catch (error) { throw new Error(`Forking the default branch of ${donor} into ${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
    };
    if (!existed) await forkFromDonor();
    const checkpointRef = `refs/gitspace/spaces/${workspaceId}/checkpoints`;
    if (start !== null) {
      try { await this.copyCommit(source, name, checkpointRef, start, 'replace'); }
      catch (error) {
        // A retried creation may hold a stale fork from before the donor base updated: re-fork from the current donor once.
        if (!existed) throw new Error(`Copying ${start} from ${source} into ${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        await this.deleteRepository(name);
        await forkFromDonor();
        try { await this.copyCommit(source, name, checkpointRef, start, 'replace'); }
        catch (retryError) { throw new Error(`Copying ${start} from ${source} into ${name} failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`, { cause: retryError }); }
      }
    }
    const repo = await this.binding.get(repositorySchema.parse(name));
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', 60)]);
      try { await deleteRefsExcept({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, keep: ref => ref.startsWith('refs/heads/') || ref.startsWith(`refs/gitspace/spaces/${workspaceId}/`) }); }
      catch (error) { throw new Error(`Deleting the refs ${name} carried over from its fork failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
    return this.info(name);
  }

  private async forkDefaultBranch(source: string, name: string): Promise<void> {
    const origin = await this.binding.get(repositorySchema.parse(source));
    try {
      for (let attempt = 1; ; attempt++) {
        let created: ArtifactsCreateRepoResult | null = null;
        try { created = await forkWithRetry(origin, name, { defaultBranchOnly: true, readOnly: false }); }
        catch (error) { if (!ArtifactsAlreadyExistsSchema.safeParse(error).success) throw error; }
        if (created !== null) {
          const repo = await this.binding.get(name);
          try { await repo.revokeToken(created.token); return; }
          finally { await disposeArtifactsRepository(repo); }
        }
        // A fork an earlier attempt started finished after this one looked.
        if (await this.find(name)) return;
        if (attempt >= WORKSPACE_FORK_ATTEMPTS) throw new Error(`Artifacts still holds ${name} after an interrupted fork was deleted; try again shortly`);
        await this.deleteRepository(name);
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 500 * 2 ** (attempt - 1));
        await promise;
      }
    } finally { await disposeArtifactsRepository(origin); }
  }

  /** The repository of a workspace that has none yet, forked from the project repository with every ref; creation makes
   * a new workspace's (`createWorkspaceRepository`). */
  async forkWorkspace(projectId: string, workspaceId: string) {
    const name = artifactsWorkspaceRepository(workspaceId);
    const existing = await this.find(name);
    if (existing) return this.info(name);
    const sourceRepository = await this.binding.get(artifactsProjectRepository(projectId));
    try {
      const created = await forkWithRetry(sourceRepository, name, { defaultBranchOnly: false, readOnly: false });
      const repo = await this.binding.get(name);
      try {
        await repo.revokeToken(created.token);
        return await repo.info();
      } finally { await disposeArtifactsRepository(repo); }
    } finally { await disposeArtifactsRepository(sourceRepository); }
  }

  /** Points a branch at a commit the repository already holds; a no-op once it does. An existing branch moves only from the tip read here. */
  async setBranch(repository: string, branch: string, commit: string): Promise<void> {
    const current = await this.resolveRef(repository, `refs/heads/${branch}`);
    if (current === commitSchema.parse(commit)) return;
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try {
      if (!await repo.readCommit(commit)) throw new Error(`Commit ${commit} is not in repository ${repository}`);
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', 60)]);
      try { await publishRef({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, ref: `refs/heads/${branch}`, previous: current, commit }); }
      finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** Copy a commit absent from a fork, then CAS its destination ref from `previous` (null: absent), or from whatever it
   * holds for `replace`. Existing objects need no download. */
  async copyCommit(source: string, destination: string, ref: string, commit: string, previous: string | null | 'replace'): Promise<void> {
    commitSchema.parse(commit);
    if (!/^refs\/(?:heads\/|gitspace\/)/u.test(ref)) throw new Error('Unsupported destination ref');
    const target = await this.binding.get(repositorySchema.parse(destination));
    try {
      const info = await target.info();
      const token = await target.createToken('write', TRANSFER_LEASE_SECONDS);
      const auth: GitHttpAuth = { kind: 'bearer', token: token.plaintext };
      try {
        const from = previous === 'replace' ? (await readAdvertisedRefs({ remote: info.remote, auth, refPrefix: ref })).get(ref) ?? null : previous;
        if (await target.readCommit(commit)) {
          await publishRef({ remote: info.remote, auth, ref, previous: from, commit });
        } else {
          const origin = await this.binding.get(repositorySchema.parse(source));
          try {
            if (!await origin.readCommit(commit)) throw new Error(`Commit ${commit} is not in repository ${source}`);
            const sourceInfo = await origin.info();
            const readToken = await origin.createToken('read', TRANSFER_LEASE_SECONDS);
            try {
              const negotiation = await copyNegotiation(await target.log({ ...(from === null ? {} : { ref: from }), limit: NEGOTIATION_WINDOW }), async parent => await origin.readCommit(parent) !== null);
              await transferCommit({ source: { remote: sourceInfo.remote, auth: { kind: 'bearer', token: readToken.plaintext } }, destination: { remote: info.remote, auth }, ref, previous: from, commit, negotiation, held: async held => await target.readCommit(held) !== null });
            } finally { await origin.revokeToken(readToken.id); }
          } finally { await disposeArtifactsRepository(origin); }
        }
      } finally { await target.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(target); }
  }

  /** Whether `destination`'s recent history at `from` shares no commit with `source` (including shallow roots whose
   * commits are absent from `source`, or deeper windows with `negotiation.disjoint`). */
  async isDisjoint(source: string, destination: string, from: string | null): Promise<boolean> {
    const [origin, target] = await Promise.all([
      this.binding.get(repositorySchema.parse(source)),
      this.binding.get(repositorySchema.parse(destination)),
    ]);
    try {
      const window = await target.log({ ...(from === null ? {} : { ref: from }), limit: NEGOTIATION_WINDOW });
      if (window.length === 0) return true;
      for (const entry of window) {
        if (await origin.readCommit(entry.hash) !== null) return false;
      }
      return true;
    } finally {
      await Promise.all([disposeArtifactsRepository(origin), disposeArtifactsRepository(target)]);
    }
  }

  /** Replaces a clean base workspace's repository by re-forking `source`'s default branch and pointing `refs/heads/<branch>`
   * and `checkpointRef` at `commit`. Avoids a full-tree HTTP git-receive-pack transfer when the base checkout is disjoint
   * from `source` (for example after a rewritten/force-pushed base branch). */
  async reforkBaseRepository(input: { workspaceId: string; source: string; destination: string; branch: string; checkpointRef: string; commit: string }): Promise<void> {
    const { workspaceId, source, destination, branch, checkpointRef, commit } = input;
    commitSchema.parse(commit);
    await this.deleteRepository(destination);
    await this.forkDefaultBranch(source, destination);
    await this.copyCommit(source, destination, `refs/heads/${branch}`, commit, 'replace');
    await this.copyCommit(source, destination, checkpointRef, commit, 'replace');
    const repo = await this.binding.get(repositorySchema.parse(destination));
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', 60)]);
      try { await deleteRefsExcept({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, keep: ref => ref.startsWith('refs/heads/') || ref.startsWith(`refs/gitspace/spaces/${workspaceId}/`) }); }
      finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** Fetch an origin ref omitted by the initial import. Keep its objects and exact ref in Artifacts so creation retries
   * no longer depend on the origin. Origin redirects are refused. */
  async importSourceRef(project: ProjectCode, url: string, ref: string, credentials: OriginCredentials): Promise<string> {
    const origin = new URL(url);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) throw new Error('Source import requires a credential-free HTTPS repository root without redirects');
    const branch = ref.startsWith('refs/heads/') && isSupportedBranchName(ref.slice('refs/heads/'.length));
    const pull = /^refs\/pull\/[1-9][0-9]*\/head$/u.test(ref);
    if (!branch && !pull && !/^refs\/tags\/.+$/u.test(ref)) throw new Error('Unsupported source ref');
    const { repository } = project;
    const existing = branch ? await this.resolveRef(repository, ref) : await this.resolveAdvertisedRef(repository, ref);
    if (existing !== null) return existing;
    const auth = credentials === null ? null : await credentials();
    const advertised = await readAdvertisedRefs({ remote: origin.href, auth, refPrefix: ref });
    const object = advertised.get(ref);
    if (!object) throw new SourceRefMissingError({ ref, message: `Source ref ${ref} is not advertised by the ${auth === null ? 'public ' : ''}origin` });
    await this.fetchIntoRepository(repository, { remote: origin.href, auth }, ref, object, pull ? 'replace' : null);
    const commit = branch ? await this.resolveRef(repository, ref) : await this.resolveAdvertisedRef(repository, ref);
    if (!commit) throw new Error(`Imported source ref ${ref} does not resolve to a commit`);
    return commit;
  }

  /** The origin's current head of `branch`, with its objects in the project-level repository. Fetched objects are held
   * by `refs/gitspace/origin/heads/<branch>`, so the project's own branch never moves here: the caller decides whether
   * the new head fast-forwards it. */
  async fetchOriginBranch(project: ProjectCode, url: string, branch: string, credentials: OriginCredentials): Promise<string> {
    const origin = new URL(url);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) throw new Error('Origin reads require a credential-free HTTPS repository root without redirects');
    if (!isSupportedBranchName(branch)) throw new Error('Unsupported origin branch');
    const { repository } = project;
    const ref = `refs/heads/${branch}`;
    const auth = credentials === null ? null : await credentials();
    const head = (await readAdvertisedRefs({ remote: origin.href, auth, refPrefix: ref })).get(ref);
    if (!head) throw new Error(`The origin has no branch ${branch}`);
    if (await this.readCommit(repository, head) === null) await this.fetchIntoRepository(repository, { remote: origin.href, auth }, `refs/gitspace/origin/heads/${branch}`, head, 'replace');
    return head;
  }

  /** Resolve imported tags, PR heads, and workspace checkpoint refs from advertised refs, peeling annotated tags through the binding. */
  async resolveAdvertisedRef(repository: string, ref: string): Promise<string | null> {
    if (!/^refs\/(?:tags\/.+|pull\/[1-9][0-9]*\/head|gitspace\/.+)$/u.test(ref)) throw new Error('Unsupported advertised ref');
    const repo = await this.binding.get(repositorySchema.parse(repository));
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken('read', 60)]);
      try {
        const refs = await readAdvertisedRefs({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, refPrefix: ref });
        const peeled = refs.get(`${ref}^{}`);
        if (peeled) return peeled;
        const value = refs.get(ref);
        if (!value) return null;
        if (ref.startsWith('refs/tags/')) {
          const resolved = (await repo.log({ ref, limit: 1 }))[0];
          if (resolved) return resolved.hash;
        }
        return (await repo.readCommit(value))?.hash ?? null;
      } finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** Deletes the project-level repository while it holds no ref at all (an import or machine copy that never landed:
   * nothing to lose), so the next import creates it afresh, from another origin too. A repository holding any ref is
   * kept. Whether it was deleted. */
  async discardEmptyProject(project: ProjectCode): Promise<boolean> {
    const name = project.repository;
    if (!await this.find(name)) return false;
    const repo = await this.binding.get(name);
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken('read', 60)]);
      try {
        // An empty repository advertises only its capabilities, under the zero ID.
        const refs = await readAdvertisedRefs({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext } });
        if ([...refs.values()].some(oid => !/^0{40}$/u.test(oid))) return false;
      } finally { await repo.revokeToken(token.id); }
    } finally { await disposeArtifactsRepository(repo); }
    return this.deleteRepository(name);
  }

  /** Permanent deletion; an absent repository is already deleted. */
  async deleteRepository(repository: string): Promise<boolean> {
    return this.binding.delete(repositorySchema.parse(repository)).catch((error: unknown) => {
      if (ArtifactsNotFoundSchema.safeParse(error).success) return false;
      throw error;
    });
  }

  async credentials(repository: string, scope: 'read' | 'write', ttlSeconds = 900) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 3600) throw new Error('Invalid repository token lifetime');
    const repo = await this.open(repository);
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken(scope, ttlSeconds)]);
      return { remote: info.remote, plaintext: token.plaintext, expiresAt: token.expiresAt };
    } finally { await disposeArtifactsRepository(repo); }
  }

  /** A read's repository handle. Artifacts fails some lookups under load as it fails reads ("An internal error
   * occurred."), so the lookup is retried like a read and a failure that stands names it. */
  private open(repository: string): Promise<ArtifactsRepo> {
    const name = repositorySchema.parse(repository);
    return attemptRead('open', name, () => this.binding.get(name));
  }

  async readFile(repository: string, commit: string, path: string): Promise<Blob | null> {
    commitSchema.parse(commit);
    validateSnapshotPath(path);
    const repo = await this.open(repository);
    try { return await attemptRead('readFile', `${commit}:${path}`, async () => loadedBlob(await repo.readFile({ ref: commit, path }))); }
    finally { await disposeArtifactsRepository(repo); }
  }

  /** Raw Git blob bytes, including LFS pointers; never implies LFS payload hydration. */
  async readBlob(repository: string, oid: string): Promise<Blob | null> {
    const repo = await this.open(repository);
    try { return await attemptRead('readBlob', oid, async () => loadedBlob(await repo.readBlob(commitSchema.parse(oid)))); }
    finally { await disposeArtifactsRepository(repo); }
  }

  async readCommit(repository: string, commit: string) {
    const repo = await this.open(repository);
    try { return await attemptRead('readCommit', commit, () => repo.readCommit(commitSchema.parse(commit))); }
    finally { await disposeArtifactsRepository(repo); }
  }

  /** Only branch names, refs/heads/<branch>, HEAD and full commit IDs are supported.
   * Checkpoint refs are Git transport addresses; resolve their stored DO commit instead. */
  async resolveRef(repository: string, ref: string): Promise<string | null> {
    if (/^[0-9a-f]{40}$/u.test(ref)) return (await this.readCommit(repository, ref))?.hash ?? null;
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    if (ref !== 'HEAD' && !isSupportedBranchName(branch)) throw new Error('Unsupported committed source ref');
    const repo = await this.open(repository);
    // Every repository credential request resolves the project's base branch: one Artifacts error must not fail a sync.
    try { return (await attemptRead('resolveRef', `${repository} ${ref}`, () => repo.log(ref === 'HEAD' ? { limit: 1 } : { ref: branch, limit: 1 })))[0]?.hash ?? null; }
    finally { await disposeArtifactsRepository(repo); }
  }

  async readTree(repository: string, tree: string) {
    const repo = await this.open(repository);
    try { return await attemptRead('readTree', tree, () => repo.readTree(commitSchema.parse(tree))); }
    finally { await disposeArtifactsRepository(repo); }
  }

  async log(repository: string, commit: string, limit = 50) {
    const repo = await this.open(repository);
    try { return await attemptRead('log', commit, () => repo.log({ ref: commitSchema.parse(commit), limit })); }
    finally { await disposeArtifactsRepository(repo); }
  }

  private async find(name: string) {
    let cursor: string | undefined;
    do {
      const page = await this.binding.list({ limit: 200, ...(cursor ? { cursor } : {}) });
      const existing = page.repos.find(repo => repo.name === name);
      if (existing) return existing;
      cursor = page.cursor ?? undefined;
    } while (cursor);
    return null;
  }
}
