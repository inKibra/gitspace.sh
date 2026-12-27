import { artifactsPushRefusal, NO_COMMIT, readPushAdvertisement, sendGitPush, smallerArtifactsPush, type GitFetch, type GitHttpAuth } from '@gitspace/protocol-workspace';
import { artifactsRepositoryOf, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { LocalAttachment } from '@gitspace/runtime-machine';
import { checkoutGit, ContainedFiles, gitCommandName, GitScratch, ownGit, type GitOptions, type GitProcess } from '@gitspace/supervisor';
import { gitFolderFile, whenNoFile } from './checkout-files.js';

/** `workspaceId`: the workspace whose repository it is, sent for a name that does not say (an extra repository's
 * `repo-<digest>`); the account leases such a name only with its workspace. */
export type ArtifactsRepositoryBinding = { projectId: string; repository: string; workspaceId?: string };
/** The Artifacts repository one repository of the checkout publishes to and fetches from (`artifactsRepositoryOf`). */
export function repositoryBindingOf(local: LocalAttachment, repo: WorkspaceRepository): ArtifactsRepositoryBinding {
  const list = workspaceRepositories(local);
  const { projectId, workspaceId } = local.attachment;
  const repository = artifactsRepositoryOf(list, workspaceId, repo.repoId);
  return list[0]?.repoId === repo.repoId ? { projectId, repository } : { projectId, repository, workspaceId };
}
export type ArtifactsRepositoryCredentials = { remote: string; plaintext: string; expiresAt: string };
export type ArtifactsGitRemoteOptions = {
  /** Asks the account for a lease on the repository; stops when `signal` aborts. */
  credentials(binding: ArtifactsRepositoryBinding, scope: 'read' | 'write', signal: AbortSignal): Promise<ArtifactsRepositoryCredentials>;
  /** How long a lease request may take before it fails: `LEASE_REQUEST_MS` unless given. */
  leaseTimeoutMs?: number;
  /** What sends a push: this process's `fetch` unless given. */
  fetcher?: GitFetch;
};

/** Who follows a publication: `progress` hears each step it takes and git's own progress lines, and `signal` kills the
 * git it runs. */
export type ArtifactsWatch = { signal?: AbortSignal; progress?(step: string): void };

export class ArtifactsGitError extends Error {
  constructor(readonly operation: string, message: string) {
    super(`${operation}: ${message}`);
    this.name = 'ArtifactsGitError';
  }
}

export type ArtifactsRepositoryIssue = { oid: string; path: string; size: number; location: 'current' | 'history' };

/** Current snapshot layers exceed Artifacts' decimal 32 MB limit. Never automatically retried. */
export class ArtifactsRepositoryIncompatibleError extends ArtifactsGitError {
  readonly code = 'ARTIFACTS_REPOSITORY_INCOMPATIBLE';
  readonly retryable = false;

  constructor(readonly issues: ArtifactsRepositoryIssue[]) {
    const details = issues.slice(0, 10).map(issue => {
      const path = issue.path.length > 200 ? `${issue.path.slice(0, 200)}…` : issue.path;
      return `${JSON.stringify(path)} (${issue.size} bytes, ${issue.location}, ${issue.oid})`;
    }).join('; ');
    super('preflight', `Repository is incompatible with Artifacts: ${issues.length} oversized blob path(s), maximum ${MAX_BLOB_BYTES} bytes (32 MB). ${details}${issues.length > 10 ? '; further paths are available in structured issue details' : ''}. Current HEAD, index, tracked worktree and portable worktree must all fit. For new large files, explicitly configure Git LFS and stage LFS pointers before checkpointing. Deleting a worktree file does not remove it from HEAD or the index. Older history is never uploaded. No automatic LFS conversion or history rewrite was performed.`);
    this.name = 'ArtifactsRepositoryIncompatibleError';
  }
}

/** Only this rejection proves publication stopped before credentials or remote writes. */
export function artifactsPublicationRejection(error: unknown): ArtifactsRepositoryIncompatibleError | null {
  const visited = new Set<Error>();
  while (error instanceof Error && !visited.has(error)) {
    if (error instanceof ArtifactsRepositoryIncompatibleError) return error;
    visited.add(error);
    error = error.cause;
  }
  return null;
}

/** The remote ref already names other history; publication never moves it. */
export class ArtifactsRefDivergedError extends ArtifactsGitError {
  constructor(readonly ref: string, readonly remoteCommit: string, readonly commit: string) {
    super('ref', `Remote ref ${ref} is at ${remoteCommit}, not ${commit}; refusing to overwrite it`);
    this.name = 'ArtifactsRefDivergedError';
  }
}

/** Where git works: a workspace's checkout, whose git runs inside its boundary, or, `own`, a repository GitSpace alone
 * writes (an origin cache). */
export type GitRepository = { repositoryPath: string; own?: boolean };

/** What one git is told besides its arguments. */
type GitSettings = Pick<GitOptions, 'env' | 'scratch'>;
function start({ repositoryPath, own }: GitRepository, args: string[], { env, scratch }: GitSettings = {}, input?: string): Promise<GitProcess> {
  return (own ? ownGit : checkoutGit)(repositoryPath, args, { env: { ...env, GIT_NO_REPLACE_OBJECTS: '1' }, input, scratch });
}
function git(repository: GitRepository, args: string[], settings: GitSettings = {}, watch: ArtifactsWatch & { input?: string } = {}): Promise<string> {
  watch.signal?.throwIfAborted();
  return finish(start(repository, args, settings, watch.input), args, watch);
}

function checkCheckpointRef(ref: string): void {
  if (!ref.startsWith('refs/gitspace/') || ref.includes('..') || !/^[A-Za-z0-9._/-]+$/u.test(ref)) throw new ArtifactsGitError('checkpoint', 'Invalid private checkpoint ref');
}

/** Has `checkpointRef`, this checkout's anchor for a cloud ref, reach `commit`, which the checkout holds. Every cache of
 * the workspace advances that ref, so a cache can be handed a tip older than one it already holds (a long-poll or
 * dispatch snapshot its own publication overtook). The anchor moves only to a commit it does not already reach: it never
 * rewinds, so the newest checkpoint this checkout received stays reachable, and a replaced canonical history is followed
 * rather than refused. */
export async function anchorCheckpoint(repository: GitRepository, checkpointRef: string, commit: string): Promise<void> {
  checkCheckpointRef(checkpointRef);
  // Exact match: for-each-ref patterns also match refs below `checkpointRef/`.
  const anchor = async () => (await git(repository, ['for-each-ref', '--format=%(objectname) %(refname)', checkpointRef])).split('\n').map(line => line.split(' ')).find(([, name]) => name === checkpointRef)?.[0] ?? null;
  for (;;) {
    const current = await anchor();
    // Nothing reachable from `commit` is missing from the anchor: equal, or an older tip.
    if (current !== null && await git(repository, ['rev-list', '-n', '1', commit, '--not', current]) === '') return;
    try {
      await git(repository, ['update-ref', checkpointRef, commit, current ?? NO_COMMIT]);
      return;
    } catch (error) {
      // Only a concurrent sync in this checkout moving the anchor is decided again.
      if (await anchor() === current) throw error;
    }
  }
}
/** Git that reads a remote, in no repository. */
function remoteGit(args: string[], environment: Record<string, string>, watch: ArtifactsWatch): Promise<string> {
  watch.signal?.throwIfAborted();
  return finish(ownGit(null, args, { env: environment }), args, watch);
}

/** What a git prints on stderr, whole; `watch` hears each line, its progress meter's rewrites included. */
async function readProgress(stderr: ReadableStream<Uint8Array>, watch: ArtifactsWatch): Promise<string> {
  if (!watch.progress) return new Response(stderr).text();
  const decoder = new TextDecoder();
  let text = '';
  let partial = '';
  for await (const chunk of stderr) {
    const piece = decoder.decode(chunk, { stream: true });
    text += piece;
    // git's progress meter rewrites its line with `\r`; each rewrite is a step here.
    const lines = (partial + piece).split(/[\r\n]/u);
    partial = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) watch.progress(line.trim());
  }
  return text;
}

async function finish(started: Promise<GitProcess>, args: string[], watch: ArtifactsWatch): Promise<string> {
  const child = await started;
  const kill = () => child.kill();
  if (watch.signal?.aborted) kill();
  watch.signal?.addEventListener('abort', kill, { once: true });
  const output = Promise.all([new Response(child.stdout).text(), readProgress(child.stderr, watch)]);
  let exitCode: number;
  try { exitCode = await child.exited; }
  finally { watch.signal?.removeEventListener('abort', kill); }
  if (watch.signal?.aborted) {
    // A transport git started can hold its pipes open after it was killed.
    void output.catch(() => undefined);
    throw watch.signal.reason;
  }
  const [stdout, stderr] = await output;
  if (exitCode !== 0) throw new ArtifactsGitError(gitCommandName(args), stderr.trim() || `exited with ${exitCode}`);
  return stdout.trim();
}

/** Whether `commit` descends from `ancestor` in `repository`, or is it. */
async function descends(repository: GitRepository, ancestor: string, commit: string, shallow: ShallowBoundaries | null, watch: ArtifactsWatch): Promise<boolean> {
  const args = ['merge-base', '--is-ancestor', ancestor, commit];
  return git(repository, args, shallow?.told, { signal: watch.signal }).then(() => true, (error: unknown) => { if (error instanceof ArtifactsGitError) return false; throw error; });
}

const COMMIT = /^[0-9a-f]{40}$/u;
const MAX_BLOB_BYTES = 32_000_000;
/** Commits sent at most to link a branch again whose history the remote lost: with a save, and by themselves. */
const RELINKED_COMMITS_MAX = 1_000, HISTORY_COMMITS_MAX = 20_000;

/** Whether the commits of `range` (as `rev-list` takes them) are at most `most` (null: however many) and carry no file
 * Artifacts cannot store: only their own objects are listed, and git's size filter reports oversized files with a `~`
 * prefix. */
async function sendable(repository: GitRepository, range: readonly string[], most: number | null, shallow: ShallowBoundaries | null, watch: ArtifactsWatch): Promise<boolean> {
  const read = { signal: watch.signal, input: range.map(line => `${line}\n`).join('') };
  if (most !== null && Number(await git(repository, ['rev-list', '--count', `--max-count=${most + 1}`, '--ignore-missing', '--stdin'], shallow?.told, read)) > most) return false;
  return !(await git(repository, ['rev-list', '--objects', '--no-object-names', `--filter=blob:limit=${MAX_BLOB_BYTES + 1}`, '--filter-print-omitted', '--ignore-missing', '--stdin'], shallow?.told, read)).split('\n').some(line => line.startsWith('~'));
}

/** A repository's own shallow boundaries, each once: commits whose parents it does not hold. A workspace can write the
 * file that names them, so a line that is no commit, which git would repeat in its answer, is left out. */
export async function repositoryBoundaries({ repositoryPath, own }: GitRepository): Promise<string[]> {
  const { files, path } = own ? { files: new ContainedFiles(repositoryPath), path: 'shallow' } : await gitFolderFile(repositoryPath, 'shallow');
  return [...new Set((await files.readText(path).catch(whenNoFile) ?? '').split('\n').filter(line => COMMIT.test(line)))];
}

/** The only shallow commits git sees, and how it is told. */
type ShallowBoundaries = { readonly commits: readonly string[]; readonly told: GitSettings };

async function withShallowCommits<T>(commits: readonly string[], run: (shallow: ShallowBoundaries) => Promise<T>): Promise<T> {
  const scratch = await GitScratch.make('push'), unique = [...new Set(commits)];
  try {
    await scratch.files.write('shallow', unique.map(commit => `${commit}\n`).join(''));
    return await run({ commits: unique, told: { env: { GIT_SHALLOW_FILE: scratch.path('shallow') }, scratch } });
  } finally { await scratch.remove(); }
}

/** Runs `run` with `boundary` and `held` as the only shallow commits, so nothing older than them is ever read or
 * pushed. The push sends none of `held`: the remote holds them, or they lie below `boundary`. */
async function withShallowBoundary<T>(boundary: string | null, held: string[], run: (shallow: ShallowBoundaries | null) => Promise<T>): Promise<T> {
  return boundary === null ? run(null) : withShallowCommits([boundary, ...held], run);
}

/** Every current layer of `commit` (the commits down to and including `head`) must fit Artifacts' 32 MB file
 * limit. One git pass reads the size of every object in those commits' trees (each commit's tree whole, never file
 * contents) and reports none over it; only then are the trees listed one by one to name every path such a file has. */
async function checkCurrentLayers(repository: GitRepository, commit: string, head: string | null, shallow: ShallowBoundaries | null = null, watch: ArtifactsWatch = {}): Promise<void> {
  const told = shallow?.told;
  const range = head === null ? [commit] : [commit, '--not', `${head}^@`];
  watch.progress?.('Listing the commits whose file sizes to check');
  const commits = await git(repository, ['rev-list', ...range], told, { signal: watch.signal });
  watch.progress?.(`Checking file sizes in ${commits.split('\n').filter(Boolean).length} commits`);
  // `--no-walk`: each listed commit's tree, whole, and nothing of its parents'. The size filter names each file over the
  // limit with a `~` prefix.
  const sizes = await git(repository, ['rev-list', '--objects', '--no-object-names', '--no-walk', '--stdin', `--filter=blob:limit=${MAX_BLOB_BYTES + 1}`, '--filter-print-omitted'], told, { signal: watch.signal, input: commits });
  if (!sizes.split('\n').some(line => line.startsWith('~'))) return;
  const issues = new Map<string, ArtifactsRepositoryIssue>();
  const trees = new Set((await git(repository, ['log', '--format=%T', ...range], told, { signal: watch.signal })).split('\n').filter(Boolean));
  let checked = 0;
  for (const tree of trees) {
    watch.progress?.(`Naming files over the size limit: tree ${++checked} of ${trees.size}`);
    for (const entry of (await git(repository, ['ls-tree', '-r', '-l', '-z', '--full-tree', tree], told, { signal: watch.signal })).split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [, kind, oid, rawSize] = entry.slice(0, tab).split(/ +/u);
      const size = Number(rawSize);
      if (kind !== 'blob' || !oid || !(size > MAX_BLOB_BYTES)) continue;
      const path = entry.slice(tab + 1);
      issues.set(`${oid}\0${path}`, { oid, path, size, location: 'current' });
    }
  }
  if (issues.size) throw new ArtifactsRepositoryIncompatibleError([...issues.values()]);
}

/** Git's settings for a pack of whole objects: no deltas computed or reused, none against objects the remote holds. */
const WHOLE_OBJECTS = ['-c', 'pack.window=0', '-c', 'pack.depth=0', '-c', 'pack.allowPackReuse=false'];

/** The commits `remote` holds without their parents. Artifacts advertises none, but a fetch reports those of the
 * history it sends; it refuses a commits-only (filtered) fetch with HTTP 400, so this downloads the tips' trees. */
async function remoteShallowBoundaries(input: ArtifactsPush): Promise<string[]> {
  const folder = await GitScratch.make('boundaries'), scratch = { repositoryPath: folder.folder, own: true };
  try {
    await git(scratch, ['init', '--quiet', '--bare']);
    input.watch.progress?.('Reading the shallow boundaries of the GitSpace repository');
    await input.lease(lease => git(scratch, ['fetch', '--quiet', '--update-shallow', '--no-tags', lease.remote, '+refs/*:refs/remote/*'], { env: lease.environment }, { signal: input.watch.signal }));
    return await repositoryBoundaries(scratch);
  } finally { await folder.remove(); }
}

/** One push to Artifacts: `commit` to `ref`, from `repository`, with the publication's shallow boundaries (`shallow`;
 * null: the repository's own). `update` says which commit the ref may move from: none, it is made (`create`), any
 * (`force`), or only `from`. `rewritten`: the commit doesn't descend from what the remote accepted last. `also` are refs
 * made in the same push, at commits the remote holds. `lease` runs one step
 * against the remote with a write lease current for it, renewing a lease the remote refuses and running it once more;
 * `watch` (its own when given to `lease`) follows it. */
type ArtifactsPush = {
  repository: GitRepository; commit: string; ref: string; also?: ReadonlyArray<{ commit: string; ref: string }>; update: 'create' | 'force' | { from: string }; rewritten?: boolean; shallow: ShallowBoundaries | null; watch: ArtifactsWatch;
  lease<T>(run: (lease: RepositoryLease) => Promise<T>, watch?: ArtifactsWatch): Promise<T>;
};

/**
 * Artifacts' receive-pack refuses some pushes that a differently built one passes (`artifactsPushRefusal`):
 * - packs of deltas, which it accepts sent whole: with HTTP 500 (djmc, 2026-10-19: 164 objects, 146 deltas, refused
 *   every time), saying a delta's base is missing though it advertised that base (inkibra-cell-executor-sandbox-spike,
 *   2026-10-28), or saying an offset delta's base, always in the same pack, is not found (three acme-core workspaces
 *   since 2026-10-23);
 * - packs leaving out commits it lacks. It advertises no shallow boundaries, so git counts the history below them,
 *   which this checkout may hold, as the remote's and omits it: the executor-sandbox push, sent whole, was refused with
 *   `reachable object is missing` for a merged parent that the remote held only as the parent of a boundary;
 * - pushes over its 64 MiB limit (a 96.1 MiB base-branch import, 2026-10-31).
 * A refused pack is sent once more without deltas, with the remote's boundaries added to the push's own (`pushPack`);
 * a push too large is sent as several smaller ones (`pushInSteps`).
 */
async function pushToArtifacts(input: ArtifactsPush): Promise<void> {
  try { await pushPack(input); }
  catch (error) {
    if (!(error instanceof ArtifactsGitError) || artifactsPushRefusal(error.message) !== 'too-large') throw error;
    input.watch.progress?.(`GitSpace refused ${input.commit}:${input.ref} in one push as too large (${lastLine(error)}); pushing it in steps`);
    await pushInSteps(input);
  }
}

async function pushPack(input: ArtifactsPush): Promise<void> {
  const { watch } = input, named = `${input.commit}:${input.ref}`;
  watch.progress?.(`Pushing ${named} to GitSpace in one push`);
  try { await input.lease(lease => sendPack(input, lease, input.shallow, false)); }
  catch (error) {
    if (!(error instanceof ArtifactsGitError) || artifactsPushRefusal(error.message) !== 'pack') throw error;
    // The push's own boundaries: the ones publication set, or the repository's.
    const own = input.shallow?.commits ?? await repositoryBoundaries(input.repository);
    // Named to git, the remote's boundaries have it send all history below them. A rewritten HEAD is sent alone instead
    // of that. A remote whose tips cannot be fetched (it answers HTTP 500 for a missing object) gets the whole-object
    // push alone.
    const remote = input.rewritten ? [] : await remoteShallowBoundaries(input).catch(() => []);
    watch.progress?.(`GitSpace refused the pack for ${named} (${lastLine(error)}); pushing it again as whole objects`);
    await withShallowCommits([...own, ...remote], shallow => input.lease(lease => sendPack(input, lease, shallow, true)));
  }
}

/** The last line a failure's message says, as a step names it. */
function lastLine(error: Error): string { return error.message.split('\n').map(line => line.trim()).filter(Boolean).at(-1)?.slice(0, 200) ?? ''; }

/** One push: the objects the remote lacks, packed by a git where the repository's own runs (a workspace's, inside its
 * boundary, without the lease), and sent from here as the bytes they are. `whole`: no deltas. */
async function sendPack({ repository, commit, ref, also = [], update, watch }: ArtifactsPush, lease: RepositoryLease, shallow: ShallowBoundaries | null, whole: boolean): Promise<void> {
  const remote = { remote: lease.remote, auth: lease.auth, signal: watch.signal };
  let packing: GitProcess | undefined, failed: ArtifactsGitError | undefined;
  try {
    const { refs, capabilities } = await readPushAdvertisement(remote, lease.fetcher);
    const updates = [{ ref, to: commit }, ...also.map(({ ref, commit }) => ({ ref, to: commit }))].map(({ ref, to }) => ({ ref, from: refs.get(ref) ?? NO_COMMIT, to })).filter(({ from, to }) => from !== to);
    for (const moved of updates) {
      const expected = moved.ref !== ref || update === 'create' ? NO_COMMIT : update === 'force' ? moved.from : update.from;
      if (moved.from !== expected) throw new ArtifactsGitError('push', ` ! [rejected] ${moved.to} -> ${moved.ref} (${expected === NO_COMMIT ? 'already exists' : 'stale info'})`);
    }
    if (!updates.length) { watch.progress?.('Everything up-to-date'); return; }
    const boundaries = shallow?.commits ?? await repositoryBoundaries(repository);
    const advertised = [...new Set(refs.values())];
    // `<oid>`, or `<oid> missing`.
    const held = advertised.length ? (await git(repository, ['cat-file', '--batch-check=%(objectname)'], {}, { signal: watch.signal, input: advertised.map(oid => `${oid}\n`).join('') })).split('\n').filter(line => COMMIT.test(line)) : [];
    // `--shallow` has git leave out what any commit the remote holds has. Without it, it looks only at the commits the
    // new ones descend from, and each save sent every uncommitted file again: a save is no descendant of the one before.
    const child = packing = await start(repository, [
      ...whole ? WHOLE_OBJECTS : [], 'pack-objects', '--all-progress-implied', '--revs', '--stdout', '--shallow', ...whole || capabilities.includes('no-thin') ? [] : ['--thin'],
      ...capabilities.includes('ofs-delta') ? ['--delta-base-offset'] : [], watch.progress ? '--progress' : '-q',
    ], shallow?.told, [...held.map(oid => `^${oid}\n`), ...updates.map(({ to }) => `${to}\n`)].join(''));
    const said = readProgress(child.stderr, watch);
    const pack = child.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      // A pack cut short is never the end of one.
      async flush() {
        const code = await child.exited;
        if (code !== 0) throw failed = new ArtifactsGitError('pack-objects', (await said).trim() || `exited with ${code}`);
      },
    }));
    let sent = 0;
    await sendGitPush({ ...remote, updates, capabilities, shallow: boundaries, pack, sent: bytes => {
      if (Math.floor(bytes / PROGRESS_BYTES) > Math.floor(sent / PROGRESS_BYTES)) watch.progress?.(`Sent ${Math.floor(bytes / PROGRESS_BYTES)} MiB`);
      sent = bytes;
    } }, lease.fetcher);
  } catch (error) {
    watch.signal?.throwIfAborted();
    throw failed ?? (error instanceof ArtifactsGitError ? error : new ArtifactsGitError('push', error instanceof Error ? error.message : String(error)));
  } finally { packing?.kill(); }
}
const PROGRESS_BYTES = 1024 * 1024;

/** Deletes `refs` on the remote; one that isn't there is as asked. */
async function deleteRefs(lease: RepositoryLease, refs: readonly string[], watch: ArtifactsWatch): Promise<void> {
  const remote = { remote: lease.remote, auth: lease.auth, signal: watch.signal };
  try {
    const advertised = await readPushAdvertisement(remote, lease.fetcher);
    const updates = refs.flatMap(ref => { const from = advertised.refs.get(ref); return from === undefined ? [] : [{ ref, from, to: NO_COMMIT }]; });
    if (updates.length) await sendGitPush({ ...remote, updates, capabilities: advertised.capabilities, shallow: [], pack: null }, lease.fetcher);
  } catch (error) {
    watch.signal?.throwIfAborted();
    throw new ArtifactsGitError('push', error instanceof Error ? error.message : String(error));
  }
}

/**
 * A push Artifacts refused as too large, sent as several: the commits the remote lacks, parents before children and
 * every parent's history included (a merge brings the merged branch's), go in steps, each carrying fewer commits after a
 * further refusal (`smallerArtifactsPush`), and then the ref itself moves, sending little more. A step reaches the
 * remote through staging refs at its commits that no other commit of the step descends from; every staging ref stays
 * until the ref has moved, so each push sends only what earlier ones did not. The whole history stays linked. A step of
 * one commit still too large sends that commit's blobs ahead of it (`pushBlobsInParts`).
 */
async function pushInSteps(input: ArtifactsPush): Promise<void> {
  input.watch.progress?.('Reading what the GitSpace repository holds, to push in steps');
  const advertised = (await input.lease(lease => remoteGit(['ls-remote', lease.remote], lease.environment, { signal: input.watch.signal }))).split('\n')
    .map(line => line.split('\t'));
  const held = advertised.map(([oid]) => oid ?? '').filter(oid => COMMIT.test(oid));
  // Staging refs publications cut short left here are deleted with this one's, so a repository written in steps keeps none.
  const abandoned = advertised.map(([, ref]) => ref ?? '').filter(abandonedStaging(Date.now()));
  // Each line: a commit, then its parents.
  const commits = (await git(input.repository, ['rev-list', '--topo-order', '--reverse', '--parents', '--ignore-missing', input.commit, ...(held.length ? ['--not', ...held] : [])], input.shallow?.told, { signal: input.watch.signal }))
    .split('\n').filter(Boolean).map(line => line.split(' '));
  let size = smallerArtifactsPush(commits.length) ?? 1;
  input.watch.progress?.(`Pushing ${commits.length} commits in steps of at most ${size}`);
  // Named by when it began, so `clearStaging` tells a publication's in-flight refs from those one cut short left.
  const staging = `refs/gitspace/staging/${Date.now()}-${crypto.randomUUID()}`;
  const refs: string[] = [];
  // Commits whose blobs went ahead of them: a push of one refused again after that stands.
  const parted = new Set<string>();
  try {
    // A lone commit was just refused whole.
    const [lone] = commits;
    if (commits.length === 1 && lone) { await pushBlobsInParts(input, lone, staging, refs); parted.add(lone[0]!); }
    for (let sent = 0; sent < commits.length;) {
      const step = commits.slice(sent, sent + size);
      input.watch.progress?.(`Pushing step: commits ${sent + 1}–${sent + step.length} of ${commits.length}`);
      const parents = new Set(step.flatMap(([, ...of]) => of));
      try {
        for (const [tip] of step.filter(([oid]) => !parents.has(oid!))) {
          const ref = `${staging}/${refs.length}`;
          await pushPack({ ...input, commit: tip!, ref, also: [], update: 'force' });
          refs.push(ref);
        }
        sent += step.length;
      } catch (error) {
        if (!(error instanceof ArtifactsGitError) || artifactsPushRefusal(error.message) !== 'too-large') throw error;
        const smaller = smallerArtifactsPush(size);
        if (smaller !== null) { size = smaller; continue; }
        const [single] = step;
        if (!single || parted.has(single[0]!)) throw error;
        await pushBlobsInParts(input, single, staging, refs);
        parted.add(single[0]!);
      }
    }
    await pushPack(input);
  } finally {
    // Staging refs hold only objects the pushed ref holds too. They are deleted even after the publication was stopped,
    // under their own deadline; any a killed process leaves, the next push in steps or project copy deletes.
    const cleanup = { signal: AbortSignal.timeout(STAGING_CLEANUP_MS) };
    const deleted = [...abandoned, ...refs];
    if (deleted.length) await input.lease(lease => deleteRefs(lease, deleted, cleanup), cleanup).catch(() => undefined);
  }
}

/** Raw blob bytes one staging part of a commit carries at most, well under Artifacts' 64 MiB per push. */
const PART_BYTES = 32 * 1024 * 1024;

/**
 * The blobs `commit` adds over its `parents`, pushed ahead of it to staging refs in parts: each part a parentless
 * commit whose flat tree names its blobs by id, PART_BYTES of them at most and halved after a refusal. The commit's own
 * push then sends its trees and little more: a push with a shallow boundary (git's `pack-objects --shallow`) counts
 * every staged tree as held, which an ordinary push does not. A single blob Artifacts refuses stays refused. A 134.1
 * MiB base-branch tip of one commit (2026-11-26) could not be pushed otherwise.
 */
async function pushBlobsInParts(input: ArtifactsPush, [commit, ...parents]: string[], staging: string, refs: string[]): Promise<void> {
  const { repository, watch } = input, told = input.shallow?.told;
  const added = new Set((await git(repository, ['rev-list', '--objects', '--no-object-names', '--ignore-missing', commit!, ...(parents.length ? ['--not', ...parents] : [])], told, { signal: watch.signal })).split('\n'));
  const blobs = new Map<string, number>();
  // `<mode> <type> <oid> <size>\t<path>`
  for (const entry of (await git(repository, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit!], told)).split('\0')) {
    const [, type, oid, size] = entry.slice(0, entry.indexOf('\t')).split(/\s+/u);
    if (type === 'blob' && oid && added.has(oid)) blobs.set(oid, Number(size));
  }
  const parts: string[][] = [];
  let bytes = PART_BYTES;
  for (const [oid, size] of blobs) {
    if (bytes + size > PART_BYTES) { parts.push([]); bytes = 0; }
    parts.at(-1)!.push(oid);
    bytes += size;
  }
  const author = { GIT_AUTHOR_NAME: 'GitSpace', GIT_AUTHOR_EMAIL: 'staging@gitspace.invalid', GIT_COMMITTER_NAME: 'GitSpace', GIT_COMMITTER_EMAIL: 'staging@gitspace.invalid' };
  for (let part = parts.shift(); part; part = parts.shift()) {
    const tree = await git(repository, ['mktree', '-z'], told, { input: part.map(oid => `100644 blob ${oid}\t${oid}\0`).join('') });
    const staged = await git(repository, ['commit-tree', tree, '-m', 'GitSpace staging'], { ...told, env: { ...told?.env, ...author } });
    const ref = `${staging}/${refs.length}`;
    try {
      await pushPack({ ...input, commit: staged, ref, also: [], update: 'force' });
      refs.push(ref);
    } catch (error) {
      if (!(error instanceof ArtifactsGitError) || artifactsPushRefusal(error.message) !== 'too-large' || part.length === 1) throw error;
      parts.unshift(part.slice(0, part.length / 2), part.slice(part.length / 2));
    }
  }
}

/** Checks that the current layers of `commit` fit, as a publication would. */
export async function verifyArtifactsGitUpload(repositoryPath: string, commit: string, headCommit: string | null): Promise<void> {
  await checkCurrentLayers({ repositoryPath }, commit, headCommit);
}

/** A lease is renewed this long before it expires, so no git operation starts with a token about to lapse. */
const LEASE_RENEWAL_MS = 60_000;
/** A push starts only with a lease this long from expiring: pushes of a large publication run for minutes, and a token
 * that lapsed mid-push failed one (403 "Invalid or expired token", 2026-11-28). */
const PUSH_LEASE_MS = 10 * 60_000;
/** A lease request the account has not answered in this long fails: it reaches a workspace object that may be stuck. */
const LEASE_REQUEST_MS = 60_000;
/** How long deleting a publication's staging refs may take. */
const STAGING_CLEANUP_MS = 60_000;
/** A staging ref older than this belongs to a publication that ended without deleting it. */
const STAGING_STALE_MS = 60 * 60_000;
/** Whether a ref is a staging ref a publication cut short left: begun over `STAGING_STALE_MS` before `now`, or named
 * before staging refs carried their start (no time). */
function abandonedStaging(now: number): (ref: string) => boolean {
  return ref => {
    if (!ref.startsWith('refs/gitspace/staging/')) return false;
    const started = /^refs\/gitspace\/staging\/(\d+)-/u.exec(ref);
    return started === null || Number(started[1]) < now - STAGING_STALE_MS;
  };
}
/** How git reports a token the remote refused: 401 without a prompt to fall back on, or 403. */
const AUTHENTICATION_FAILURE = /could not read (?:Username|Password)|Authentication failed|returned error: 40[13]\b|\bHTTP 40[13]\b/u;
/** A token for one repository: `environment` for a git that reads the remote, `auth` for what this process sends. */
type RepositoryLease = { remote: string; expiresAt: number; environment: Record<string, string>; auth: GitHttpAuth; fetcher: GitFetch };
/** What a publication works on: the repository it reads from, and the one in the cloud. */
type Publication = GitRepository & { binding: ArtifactsRepositoryBinding; watch?: ArtifactsWatch };

/** No daemon, S3 authority, or persisted credential URL. Leases live in memory only. */
export class ArtifactsGitRemote {
  private readonly leases = new Map<string, Partial<Record<'read' | 'write', RepositoryLease>>>();
  /** Rewritten HEADs whose push failed in words that don't say why, until one goes through. */
  private readonly failedRewrites = new Set<string>();

  constructor(private readonly options: ArtifactsGitRemoteOptions) {}

  /** `remoteHead` is a HEAD the remote already holds (the last accepted one), or null when unknown. A HEAD that shares
   * history with it, a rebased or amended one included, is a plain push: git sends only what the remote lacks and
   * history stays linked, so the cloud finds where the branch left its base. A remote that holds `remoteHead` without
   * its history lacks what git counts as sent and refuses that: up to `RELINKED_COMMITS_MAX` commits are then sent with
   * `remoteHead` as the boundary, which links the branch again. Any other HEAD, or new commits carrying a file Artifacts
   * cannot store, is pushed from HEAD only (a shallow boundary). `watch` follows the publication. */
  async publishCheckpoint(input: Publication & { checkpointRef: string; headCommit: string | null; remoteHead: string | null }): Promise<void> {
    const { watch = {}, binding, checkpointRef, headCommit, remoteHead } = input;
    checkCheckpointRef(checkpointRef);
    // Resolve once: a concurrently advanced local ref must not change the object
    // graph after validation or make the final push publish unchecked bytes.
    const commit = await git(input, ['rev-parse', '--verify', `${checkpointRef}^{commit}`]);
    await checkCurrentLayers(input, commit, headCommit, null, watch);
    const push = async (boundary: string | null, rewritten = false): Promise<void> => {
      const held = boundary === null ? [] : await this.boundariesOutside(input, commit, boundary, watch);
      await withShallowBoundary(boundary, held, async shallow => {
        await this.transfer(binding, pushToArtifacts({ repository: input, commit, ref: checkpointRef, update: 'force', shallow, rewritten, watch, lease: this.pushLease(binding, watch) }));
      });
    };
    if (headCommit === null || remoteHead === null) return push(headCommit);
    // Fails where the two share no commit, and where `remoteHead` isn't here.
    const met = await git(input, ['merge-base', remoteHead, headCommit], {}, { signal: watch.signal }).catch((error: unknown) => { if (error instanceof ArtifactsGitError) return null; throw error; });
    if (met === null || !await sendable(input, [headCommit, `^${remoteHead}`], null, null, watch)) return push(headCommit);
    // A boundary at a commit the remote holds would make it record that commit as having no parents.
    if (met === remoteHead) return push(null);
    /** Goes on to the next try: at once where the remote says that it lacks history, else where this HEAD failed before. A
     * dropped connection or a lapsed lease is thrown the first time, and the next save sends the history whole; a refusal
     * in words unknown here must not stop every save. */
    const goOn = (error: unknown): void => {
      if (!(error instanceof ArtifactsGitError) || watch.signal?.aborted) throw error;
      if (this.failedRewrites.has(headCommit) || artifactsPushRefusal(error.message) === 'pack' || /Could not read [0-9a-f]{40}/u.test(error.message)) return;
      this.failedRewrites.add(headCommit);
      throw error;
    };
    const relink = async (): Promise<void> => {
      try { return await push(null, true); }
      catch (error) { goOn(error); }
      // The remote holds `remoteHead` alone. What no other ref of it brings either is sent once, unless that is a whole
      // history, or holds a file Artifacts cannot store.
      const range = [headCommit, ...new Set([remoteHead, ...(await this.remoteRefs(binding, undefined, watch)).values()].map(tip => `^${tip}`))];
      const small = await withShallowCommits([remoteHead, ...await repositoryBoundaries(input)], shallow => sendable(input, range, RELINKED_COMMITS_MAX, shallow, watch));
      try { if (small) return await push(remoteHead, true); }
      catch (error) { goOn(error); }
      await push(headCommit, true);
    };
    await relink();
    this.failedRewrites.delete(headCommit);
  }

  /** Sends commits of `head`'s history that the remote lacks (`missing`), from a branch an earlier release cut off. Git
   * takes the history below every ref of the remote as sent, and it is not: `head` and each private ref (checkpoints,
   * snapshots) are the push's boundaries, so only what the base branches hold is left out. The commits arrive under refs
   * of their own (`refs/gitspace/spaces/<workspace>/history/<commit>`), which nothing else reads or moves: a save running
   * at the same moment, and the workspace's version, are untouched, and a push cut short leaves no ref. The refs stay, so
   * that the storage keeps the commits whatever becomes of `head`. `absent`: this checkout lacks them too. `refused`:
   * more than `HISTORY_COMMITS_MAX` commits, or a file Artifacts cannot store. */
  async linkHistory(input: Publication & { workspaceId: string; head: string; missing: readonly string[] }): Promise<'sent' | 'absent' | 'refused'> {
    const { watch = {}, binding, workspaceId, head, missing } = input, refs = [...await this.remoteRefs(binding, undefined, watch)];
    const own = refs.flatMap(([ref, commit]) => ref.startsWith('refs/gitspace/') ? [commit] : []);
    const types = (await git(input, ['cat-file', '--batch-check=%(objecttype)'], {}, { signal: watch.signal, input: [...missing, ...own].map(oid => `${oid}\n`).join('') })).split('\n');
    if (types.slice(0, missing.length).some(type => type !== 'commit')) return 'absent';
    const held = own.filter((_commit, at) => types[missing.length + at] === 'commit');
    return withShallowCommits([head, ...held, ...await repositoryBoundaries(input)], async shallow => {
      if (!await sendable(input, [...missing, ...refs.map(([, commit]) => `^${commit}`)], HISTORY_COMMITS_MAX, shallow, watch)) return 'refused';
      for (const commit of missing) {
        await this.transfer(binding, pushToArtifacts({ repository: input, commit, ref: `refs/gitspace/spaces/${workspaceId}/history/${commit}`, update: 'force', rewritten: true, shallow, watch, lease: this.pushLease(binding, watch) }));
      }
      return 'sent';
    });
  }

  /** The checkout's own shallow boundaries that a push of `commit` from `boundary` keeps: the parents of those are not
   * here to read. A boundary among the commits being sent, those from `commit` down to `boundary`, is
   * dropped unless the remote advertises it: it would conceal a snapshot layer the remote lacks. Dropping one can uncover
   * another below it, so the commits being sent are listed again until none is dropped. */
  private async boundariesOutside(input: Publication, commit: string, boundary: string, watch: ArtifactsWatch): Promise<string[]> {
    let kept = (await repositoryBoundaries(input)).filter(own => own !== boundary);
    let advertised: Set<string> | null = null;
    for (;;) {
      const sent = new Set((await withShallowBoundary(boundary, kept, shallow => git(input, ['rev-list', commit], shallow?.told, { signal: watch.signal }))).split('\n'));
      if (!kept.some(own => sent.has(own))) return kept;
      advertised ??= new Set((await this.remoteRefs(input.binding, undefined, watch)).values());
      const known = advertised;
      const next = kept.filter(own => !sent.has(own) || known.has(own));
      if (next.length === kept.length) return kept;
      kept = next;
    }
  }

  /** Publishes a new branch, tag, pull request head or kept commit (`refs/heads/*`, `refs/tags/*`, `refs/pull/<n>/head`,
   * `refs/gitspace/commits/<commit>`) from its tip only (a shallow boundary at the tip): older history, and any oversized
   * file in it, stays on the origin. Never moves an existing remote ref: equal is a no-op, any other commit is refused.
   * `watch` hears each step. */
  async publishRef(input: Publication & { ref: string; commit: string }): Promise<void> {
    const { watch = {}, binding, ref, commit } = input;
    if (!COMMIT.test(commit)) throw new ArtifactsGitError('ref', 'Invalid ref commit');
    await this.checkPublishedRef(input, ref);
    await git(input, ['cat-file', '-e', `${commit}^{commit}`]);
    await withShallowBoundary(commit, [], shallow => checkCurrentLayers(input, commit, null, shallow, watch));
    const refs = await this.remoteRefs(binding, undefined, watch);
    const current = refs.get(ref) ?? null;
    if (current === commit) return;
    if (current !== null) throw new ArtifactsRefDivergedError(ref, current, commit);
    // The remote's tips this checkout holds stay boundaries too: the remote may hold one without its parents (a
    // workspace copied in from its tip), and git would count history below it, `commit` among it, as the remote's
    // and leave it out of the push.
    const tips = [...new Set(refs.values())];
    const held = tips.length ? (await git(input, ['rev-list', '--no-walk', '--ignore-missing', ...tips])).split('\n').filter(Boolean) : [];
    await withShallowBoundary(commit, held, async shallow => {
      await this.transfer(binding, pushToArtifacts({ repository: input, commit, ref, update: 'create', shallow, watch, lease: this.pushLease(binding, watch) }));
    });
  }

  /** The commit a ref of the kinds `publishRef` publishes names on the remote, or null while the remote lacks it. */
  async readRef(input: Publication & { ref: string }): Promise<string | null> {
    await this.checkPublishedRef(input, input.ref);
    return (await this.remoteRefs(input.binding, input.ref, input.watch ?? {})).get(input.ref) ?? null;
  }

  /** Moves a ref of the kinds `publishRef` publishes from `from`, the commit the remote holds it at, to `commit`, a
   * descendant of `from` in the repository. `from` is the push's shallow boundary, so the push sends
   * only commits after it and the moved ref's history stays linked to it. The push moves the ref only while it still
   * names `from`; a `commit` not descending from `from` is refused before any write. `watch` hears each step. */
  async advanceRef(input: Publication & { ref: string; from: string; commit: string }): Promise<void> {
    const { watch = {}, binding, ref, from, commit } = input;
    if (!COMMIT.test(commit) || !COMMIT.test(from)) throw new ArtifactsGitError('ref', 'Invalid ref commit');
    await this.checkPublishedRef(input, ref);
    await git(input, ['cat-file', '-e', `${commit}^{commit}`]);
    // The checkout's own boundaries stay boundaries: their parents are not here to read.
    const own = await repositoryBoundaries(input);
    await withShallowBoundary(from, own, async shallow => {
      watch.progress?.(`Checking that ${commit.slice(0, 7)} builds on ${from.slice(0, 7)}`);
      if (!await descends(input, from, commit, shallow, watch)) throw new ArtifactsRefDivergedError(ref, from, commit);
      await checkCurrentLayers(input, commit, from, shallow, watch);
      await this.transfer(binding, pushToArtifacts({ repository: input, commit, ref, update: { from }, shallow, watch, lease: this.pushLease(binding, watch) }));
    });
  }

  /** Resets a ref of the kinds `publishRef` publishes from `from`, the commit the remote holds it at, to `commit`, which
   * need not descend from it, and in the same push keeps `from` under `kept` (`refs/gitspace/replaced/<branch>/<ms>`).
   * The push sends `commit`'s commits the remote lacks down to their merge base with `from`, its shallow boundary, or
   * down to the checkout's own boundaries when the checkout holds no merge base. The ref moves only while it still names
   * `from`: a remote ref at any other commit is refused before any write. `from` missing from the checkout is fetched
   * from the remote first, so the push can name it. `watch` hears each step. */
  async resetRef(input: Publication & { ref: string; from: string; commit: string; kept: string }): Promise<void> {
    const { watch = {}, binding, ref, from, commit, kept } = input;
    if (!COMMIT.test(commit) || !COMMIT.test(from)) throw new ArtifactsGitError('ref', 'Invalid ref commit');
    await this.checkPublishedRef(input, ref);
    if (!/^refs\/gitspace\/replaced\/.+\/\d+$/u.test(kept)) throw new ArtifactsGitError('ref', `Unsupported ref ${kept}`);
    await git(input, ['check-ref-format', kept]);
    await git(input, ['cat-file', '-e', `${commit}^{commit}`]);
    const current = (await this.remoteRefs(binding, ref, watch)).get(ref) ?? null;
    if (current !== from) throw new ArtifactsRefDivergedError(ref, current ?? 'no commit', from);
    if (!await git(input, ['cat-file', '-e', `${from}^{commit}`]).then(() => true, () => false)) {
      watch.progress?.(`Reading ${from.slice(0, 7)} from ${binding.repository}, to keep it`);
      const read = await this.auth(binding, 'read', watch);
      await this.transfer(binding, git(input, ['fetch', '--depth', '1', '--no-tags', '--no-write-fetch-head', read.remote, `+${from}:refs/gitspace/replaced-from`], { env: read.environment }, { signal: watch.signal }));
    }
    // The checkout's own boundaries stay boundaries: their parents are not here to read.
    const own = await repositoryBoundaries(input);
    watch.progress?.(`Finding where ${commit.slice(0, 7)} and ${from.slice(0, 7)} meet`);
    const met = await git(input, ['merge-base', from, commit], {}, { signal: watch.signal }).catch(() => '');
    const base = COMMIT.test(met) ? met : null;
    await withShallowBoundary(base, own, async shallow => {
      await checkCurrentLayers(input, commit, base, shallow, watch);
      await this.transfer(binding, pushToArtifacts({ repository: input, commit, ref, also: [{ commit: from, ref: kept }], update: { from }, shallow, watch, lease: this.pushLease(binding, watch) }));
    });
  }

  /** Deletes the staging refs (`refs/gitspace/staging/<startedMs>-<uuid>/<n>`) publications cut short left in the
   * repository: begun over `STAGING_STALE_MS` ago, or named before staging refs carried their start (no time). A machine
   * killed mid-push leaves them, and they hold objects nothing else reaches; a publication still running keeps its own.
   * Returns how many it deleted. */
  async clearStaging({ binding, watch = {} }: { binding: ArtifactsRepositoryBinding; watch?: ArtifactsWatch }): Promise<number> {
    const auth = await this.auth(binding, 'write', watch);
    const staging = (await this.transfer(binding, remoteGit(['ls-remote', '--refs', auth.remote, 'refs/gitspace/staging/*'], auth.environment, { signal: watch.signal })))
      .split('\n').map(line => line.split('\t')[1] ?? '').filter(abandonedStaging(Date.now()));
    if (!staging.length) return 0;
    watch.progress?.(`Deleting ${staging.length} staging refs cut-short publications left in ${binding.repository}`);
    await this.transfer(binding, deleteRefs(auth, staging, watch));
    return staging.length;
  }

  private async checkPublishedRef(repository: GitRepository, ref: string): Promise<void> {
    if (!/^refs\/(?:heads|tags)\/./u.test(ref) && !/^refs\/pull\/[1-9][0-9]*\/head$/u.test(ref) && !/^refs\/gitspace\/commits\/[0-9a-f]{40}$/u.test(ref)) throw new ArtifactsGitError('ref', `Unsupported ref ${ref}`);
    await git(repository, ['check-ref-format', ref]);
  }

  /** The remote's refs (those matching `pattern` when given) and their commits. Asks with read credentials first: even
   * those may create the remote repository. ls-remote patterns match ref suffixes, so callers look up exact names. */
  private async remoteRefs(binding: ArtifactsRepositoryBinding, pattern: string | undefined, watch: ArtifactsWatch): Promise<Map<string, string>> {
    const probe = await this.auth(binding, 'any', watch);
    watch.progress?.(`Reading the refs of ${binding.repository}`);
    const advertised = await this.transfer(binding, remoteGit(['ls-remote', '--refs', probe.remote, ...pattern === undefined ? [] : [pattern]], probe.environment, { signal: watch.signal }));
    return new Map(advertised.split('\n').filter(Boolean).map(line => {
      const [commit = '', name = ''] = line.split('\t');
      return [name, commit];
    }));
  }

  /** Fetches the commit `ref` (a branch's full ref, or `HEAD`) names on the remote, without its history, into the
   * repository, and answers it. */
  async fetchTip(input: Publication & { ref: string }): Promise<string> {
    const { binding, ref, watch = {} } = input;
    if (ref !== 'HEAD') await this.checkPublishedRef(input, ref);
    const { remote, environment: env } = await this.auth(binding, 'read', watch);
    await this.transfer(binding, git(input, ['fetch', '--quiet', '--depth', '1', '--no-tags', '--no-write-fetch-head', remote, `+${ref}:refs/gitspace/tip`], { env }, watch));
    return git(input, ['rev-parse', '--verify', 'refs/gitspace/tip^{commit}']);
  }

  /** With `commit`, the transfer lands on a ref of its own, and `checkpointRef` then follows (`anchorCheckpoint`). `watch`
   * follows the transfer. */
  async fetchCheckpoint(input: Publication & { checkpointRef: string; commit?: string }): Promise<void> {
    const watch = input.watch ?? {};
    checkCheckpointRef(input.checkpointRef);
    const { commit, checkpointRef } = input;
    if (commit !== undefined && !COMMIT.test(commit)) throw new ArtifactsGitError('checkpoint', 'Invalid immutable checkpoint commit');
    const auth = await this.auth(input.binding, 'read', watch);
    const env = { ...auth.environment, GIT_LFS_SKIP_SMUDGE: '1' };
    if (commit === undefined) {
      await this.transfer(input.binding, git(input, ['fetch', '--update-shallow', '--no-write-fetch-head', auth.remote, `${checkpointRef}:${checkpointRef}`], { env }, watch));
      return;
    }
    const owned = `refs/gitspace/fetch/${crypto.randomUUID()}`;
    await this.transfer(input.binding, git(input, ['fetch', '--update-shallow', '--no-write-fetch-head', auth.remote, `${commit}:${owned}`], { env }, watch));
    try { await anchorCheckpoint(input, checkpointRef, commit); }
    finally { await git(input, ['update-ref', '-d', owned, commit]); }
  }

  /** A lease is reused until `headroomMs` (a minute unless given) before it expires: every lease costs the cloud a
   * workspace wake-up, and sync runs git several times a minute. `read` answers with a read lease and nothing more, for
   * git that follows a checkout's own configuration; `any` with the write lease when one is held. A request the account
   * does not answer within `leaseTimeoutMs` fails, and `watch` hears that one is being asked for. */
  private async auth(binding: ArtifactsRepositoryBinding, asked: 'read' | 'write' | 'any', watch: ArtifactsWatch = {}, headroomMs = LEASE_RENEWAL_MS): Promise<RepositoryLease> {
    const key = JSON.stringify([binding.projectId, binding.repository]);
    const held = this.leases.get(key);
    const now = Date.now();
    if (asked !== 'read' && held?.write && held.write.expiresAt - now > headroomMs) return held.write;
    if (asked !== 'write' && held?.read && held.read.expiresAt - now > headroomMs) return held.read;
    const scope = asked === 'write' ? 'write' : 'read';
    const timeoutMs = this.options.leaseTimeoutMs ?? LEASE_REQUEST_MS;
    watch.progress?.(`Requesting a ${scope} lease on ${binding.repository} from the account`);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = watch.signal ? AbortSignal.any([watch.signal, deadline]) : deadline;
    // The deadline holds even for a request that ignores its signal.
    const { promise: ended, reject } = Promise.withResolvers<never>();
    const end = () => reject(deadline.aborted ? new ArtifactsGitError('credentials', `The account did not answer a ${scope} lease request for ${binding.repository} within ${Math.round(timeoutMs / 1000)} s`) : signal.reason);
    signal.addEventListener('abort', end, { once: true });
    let credential: ArtifactsRepositoryCredentials;
    try { credential = await Promise.race([this.options.credentials(binding, scope, signal), ended]); }
    finally { signal.removeEventListener('abort', end); }
    const remote = new URL(credential.remote);
    if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new ArtifactsGitError('credentials', 'Invalid credential-free repository URL');
    if (Date.parse(credential.expiresAt) <= Date.now() + LEASE_RENEWAL_MS || !Number.isFinite(Date.parse(credential.expiresAt))) throw new ArtifactsGitError('credentials', 'Repository token expires too soon');
    if (!credential.plaintext || /[\r\n]/u.test(credential.plaintext)) throw new ArtifactsGitError('credentials', 'Invalid repository token');
    const lease: RepositoryLease = {
      remote: remote.href, expiresAt: Date.parse(credential.expiresAt), auth: { kind: 'bearer', token: credential.plaintext }, fetcher: this.options.fetcher ?? fetch,
      environment: {
        GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: `http.${remote.href}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Bearer ${credential.plaintext}`,
        GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false', GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: '', GIT_TERMINAL_PROMPT: '0',
      },
    };
    this.leases.set(key, { ...this.leases.get(key), [scope]: lease });
    return lease;
  }

  /** Runs each git invocation of a push with a write lease at least `PUSH_LEASE_MS` from expiring, asked for when the
   * held one is not; a lease the remote refuses (it expired, or was revoked) is replaced and the invocation run once
   * more. `watch` asks for leases unless the invocation brings its own. */
  private pushLease(binding: ArtifactsRepositoryBinding, watch: ArtifactsWatch): ArtifactsPush['lease'] {
    return async (run, own = watch) => {
      try { return await run(await this.auth(binding, 'write', own, PUSH_LEASE_MS)); }
      catch (error) {
        if (!(error instanceof ArtifactsGitError) || !AUTHENTICATION_FAILURE.test(error.message)) throw error;
        this.leases.delete(JSON.stringify([binding.projectId, binding.repository]));
        own.progress?.(`${binding.repository} refused the write lease (${lastLine(error)}); asking for a new one and running that step again`);
        return run(await this.auth(binding, 'write', own, PUSH_LEASE_MS));
      }
    };
  }

  /** A remote that refuses a lease (revoked, or rotated by the cloud) makes the binding mint a fresh one next time. */
  private async transfer<T>(binding: ArtifactsRepositoryBinding, operation: Promise<T>): Promise<T> {
    try { return await operation; }
    catch (error) {
      if (error instanceof ArtifactsGitError && AUTHENTICATION_FAILURE.test(error.message)) this.leases.delete(JSON.stringify([binding.projectId, binding.repository]));
      throw error;
    }
  }
}
