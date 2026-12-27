import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readlink, rename, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { sameGitLfsSnapshot, spaceGitCheckpointRef, spaceGitSnapshotRef, type GitLfsHeldBack, type SpaceCheckpointManifest } from '@gitspace/protocol-workspace';
import { z } from 'zod';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import { captureGitLfs, checkoutGitLfs, gitLfsHeldHere, gitLfsHeldOf, gitLfsRestoreReceipt, gitLfsWorktreeTree, hydrateGitLfs, joinedGitLfs, noteDivergedGitLfs, noteInstalledGitLfs, restoredGitLfsPaths, restoreLeftOutGitLfs, type MachineGitLfs, type MachineGitLfsPublication, type UncommittedLfsObject } from './git-lfs.js';
import { gitWorktreeClock, gitWorktreeDelay, type GitWorktreeClock } from './git-worktree-watch.js';
import { anchorCheckpoint, artifactsPublicationRejection } from './artifacts-git-remote.js';
import { checkIgnore, GitCheckpointError, runGit } from './git-command.js';
import { hiddenHere, holdExposedFiles, settleWaitingFiles, staysOnDisk, waitingFiles, waitingListing } from './git-waiting-files.js';

export type GitIntermediateCheckpoint = z.infer<typeof RuntimeGitCheckpointSchema>;

function portablePath(repositoryPath: string, path: string): string {
  const absoluteRepository = resolve(repositoryPath);
  const absolutePath = resolve(repositoryPath, path);
  const local = relative(absoluteRepository, absolutePath);
  if (isAbsolute(path) || local === '' || local === '..' || local.startsWith(`..${sep}`)) {
    throw new GitCheckpointError('portable path', `${path} is outside the repository`);
  }
  return local.split(sep).join('/');
}

function checkpointEnvironment(): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: 'GitSpace Checkpoint',
    GIT_AUTHOR_EMAIL: 'checkpoint@gitspace.invalid',
    GIT_COMMITTER_NAME: 'GitSpace Checkpoint',
    GIT_COMMITTER_EMAIL: 'checkpoint@gitspace.invalid',
  };
}

/** `seconds`: the commit's time, in UTC; now when absent. */
async function commitTree(repositoryPath: string, tree: string, parents: readonly string[], message: string, signal?: AbortSignal, seconds?: number): Promise<string> {
  const time: Record<string, string> = seconds === undefined ? {} : { GIT_AUTHOR_DATE: `@${seconds} +0000`, GIT_COMMITTER_DATE: `@${seconds} +0000` };
  const committed = await runGit(repositoryPath, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent])], {
    env: { ...checkpointEnvironment(), ...time },
    input: `${message}\n`,
    signal,
  });
  return committed.stdout;
}

export async function readGitCheckpointHead(repositoryPath: string, signal?: AbortSignal): Promise<Pick<GitIntermediateCheckpoint, 'branch' | 'headCommit'>> {
  const branchRef = (await runGit(repositoryPath, ['symbolic-ref', 'HEAD'], { signal })).stdout;
  if (!branchRef.startsWith('refs/heads/')) throw new GitCheckpointError('branch', 'HEAD must name a branch');
  const branch = branchRef.slice('refs/heads/'.length);
  const branchExists = await runGit(repositoryPath, ['show-ref', '--verify', '--quiet', branchRef], { allowMissingRef: true, signal });
  const headCommit = branchExists.exitCode === 1 ? null : (await runGit(repositoryPath, ['rev-parse', '--verify', 'HEAD^{commit}'], { signal })).stdout;
  return { branch, headCommit };
}


/** GitSpace's snapshots and deltas carry an LFS file's real bytes (`gitLfsWorktreeTree`), so the commands that read or
 * write them switch off the LFS filter Git LFS's own setup configures; with it, Git would compare and write pointers.
 * The input stamp reads with it off too: `ls-files --modified` re-hashes every entry whose index stat is stale and never
 * stores the result, so with the filter on each stamp started `git-lfs filter-process`, whose `.git/lfs/tmp` writes
 * started the next capture (seen on a MacBook, 2026-11-02). */
const rawFilters = ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=cat', '-c', 'filter.lfs.smudge=cat', '-c', 'filter.lfs.required=false'];

/** What GitSpace adds to the name of an ignored local file or folder it moved aside, before a number. */
const KEPT = '.gitspace-kept-';
/** Files kept aside were ignored, and may hold secrets, while their new names match none of the repository's ignore
 * rules. Every listing of untracked files a capture sends leaves them out; a pattern given on the command line wins over
 * any the repository has. */
const withoutKept = `--exclude=*${KEPT}*`;

/** `versionOnly`: paths the last version has and Git's index here lacks. One that a person's own Git settings hide is
 * listed by neither command, and is still part of what a capture sends. */
export async function readGitCheckpointInputStamp(repositoryPath: string, versionOnly: readonly string[] = []): Promise<string> {
  const waiting = await waitingListing(repositoryPath);
  const [tracked, untracked] = await Promise.all([
    runGit(repositoryPath, [...rawFilters, 'ls-files', '--modified', '--deleted', '-z'], { raw: true }),
    runGit(repositoryPath, [...rawFilters, 'ls-files', '--others', '--exclude-standard', withoutKept, ...waiting.exclude, '-z'], { raw: true }),
  ]);
  const paths = [...new Set([
    ...tracked.stdout.split('\0').filter(Boolean),
    ...untracked.stdout.split('\0').filter(path => path && !waiting.holds(path)),
    ...waiting.include,
    ...versionOnly,
  ])].sort();
  const index = (await runGit(repositoryPath, ['rev-parse', '--git-path', 'index'])).stdout;
  const stamps = await Promise.all([...paths, index].map(async path => {
    try {
      const stat = await lstat(resolve(repositoryPath, path), { bigint: true });
      return [path, stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString(), stat.mode.toString()];
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [path, null];
      throw error;
    }
  }));
  return JSON.stringify([await readGitCheckpointHead(repositoryPath), stamps]);
}

const StampSchema = z.tuple([z.unknown(), z.array(z.tuple([z.string()]).rest(z.unknown()))]);

/** The paths whose stamp differs between two `readGitCheckpointInputStamp` results (`HEAD` for the head), at most 8. */
function changedStampPaths(before: string, after: string): string[] {
  const [[beforeHead, beforePaths], [afterHead, afterPaths]] = [StampSchema.parse(JSON.parse(before)), StampSchema.parse(JSON.parse(after))];
  const [was, now] = [beforePaths, afterPaths].map(paths => new Map(paths.map(([path, ...rest]) => [path, JSON.stringify(rest)])));
  const changed = [...new Set([...was!.keys(), ...now!.keys()])].filter(path => was!.get(path) !== now!.get(path));
  return [...(JSON.stringify(beforeHead) === JSON.stringify(afterHead) ? [] : ['HEAD']), ...changed].slice(0, 8);
}

export async function createGitIntermediateCheckpoint(input: {
  repositoryPath: string;
  spaceId: string;
  revision: number;
  captureId?: string;
  /** Overrides the space checkpoint ref, e.g. for a backup. */
  checkpointRef?: string;
  portableUntrackedPaths?: string[];
  lfs?: MachineGitLfsPublication;
  /** The LFS objects of the snapshot this capture follows; objects it placed are not confirmed or stored again. */
  committedLfs?: GitIntermediateCheckpoint['lfs'];
  /** The version this capture follows. A file it has stays in the snapshot while it is on this disk (`hiddenHere`). */
  version?: Pick<GitIntermediateCheckpoint, 'worktreeTree' | 'headCommit'> | null;
  /** Hears of the large files held back for want of their contents in the cloud. */
  uncommitted?(objects: UncommittedLfsObject[]): void;
  /** Aborting kills the git processes the capture runs. */
  signal?: AbortSignal;
}): Promise<GitIntermediateCheckpoint> {
  const { signal, version } = input;
  const { branch, headCommit } = await readGitCheckpointHead(input.repositoryPath, signal);
  const checkpointRef = input.checkpointRef ?? spaceGitCheckpointRef(input.captureId ?? input.spaceId, input.revision);
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-checkpoint-'));
  const temporaryIndex = join(temporary, 'index');
  const indexEnvironment = { GIT_INDEX_FILE: temporaryIndex };
  try {
    const lfs = await captureGitLfs(input.repositoryPath, headCommit, join(temporary, 'authority-index'), input.lfs, input.committedLfs, signal, version ?? undefined);
    const realIndex = (await runGit(input.repositoryPath, ['rev-parse', '--git-path', 'index'], { signal })).stdout;
    try {
      const index = resolve(input.repositoryPath, realIndex);
      const { mtimeMs } = await stat(index);
      await copyFile(index, temporaryIndex);
      // Git reads again a file whose time is not before the index's: an edit of the same size in the second the index
      // was written leaves nothing else to see. The copy keeps that time, rounded down, or it would pass as unchanged.
      const written = Math.floor(mtimeMs) / 1000;
      await utimes(temporaryIndex, written, written);
    }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
      await runGit(input.repositoryPath, ['read-tree', '--empty'], { env: indexEnvironment, signal });
    }
    await lfs.sanitize(temporaryIndex, 'staged');
    const indexTree = (await runGit(input.repositoryPath, ['write-tree'], { env: indexEnvironment, signal })).stdout;
    const indexCommit = await commitTree(input.repositoryPath, indexTree, headCommit === null ? [] : [headCommit], `GitSpace index checkpoint ${input.revision}`, signal);
    await runGit(input.repositoryPath, [...rawFilters, 'add', '-u', '--', '.'], { env: indexEnvironment, signal });
    await lfs.sanitize(temporaryIndex, 'modified');
    const trackedWorktreeTree = (await runGit(input.repositoryPath, ['write-tree'], { env: indexEnvironment, signal })).stdout;
    const trackedWorktreeCommit = await commitTree(
      input.repositoryPath,
      trackedWorktreeTree,
      [indexCommit],
      `GitSpace tracked worktree checkpoint ${input.revision}`,
      signal,
    );
    const waiting = input.portableUntrackedPaths ? null : await waitingListing(input.repositoryPath);
    const discovered = input.portableUntrackedPaths ?? (await runGit(input.repositoryPath, ['ls-files', '--others', '--exclude-standard', withoutKept, ...waiting?.exclude ?? [], '-z'], { raw: true, signal })).stdout.split('\0').filter(path => path && !waiting?.holds(path));
    const portablePaths = [...new Set(discovered.map((path) => portablePath(input.repositoryPath, path)))].sort();
    // One question for all of them: a workspace can hold thousands of files nobody has committed.
    const [ignored] = await checkIgnore(input.repositoryPath, portablePaths, { signal });
    if (ignored) throw new GitCheckpointError('portable path', `${ignored} is ignored and may contain machine-local or secret state`);
    const existingPaths = async (paths: string[]): Promise<string[]> => {
      const kept: string[] = [];
      for (const path of paths) {
        signal?.throwIfAborted();
        try {
          await lstat(resolve(input.repositoryPath, path));
          kept.push(path);
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
          throw error;
        }
      }
      return kept;
    };
    // By name and over stdin: `:` starts a pathspec's magic, and thousands of names do not fit a command line.
    const add = (paths: readonly string[], ...args: string[]) => runGit(input.repositoryPath, [...rawFilters, 'add', '--sparse', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { env: { ...indexEnvironment, GIT_LITERAL_PATHSPECS: '1' }, input: paths.map(path => `${path}\0`).join(''), signal });
    // A repository inside this one is listed as its folder, and would be added as a link to a commit nobody else has.
    // Where the version has files in that folder, they go on being files.
    const nested = version ? discovered.filter(path => path.endsWith('/')) : [];
    const inNested = nested.length && version ? (await runGit(input.repositoryPath, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', version.worktreeTree, '--', ...nested], { raw: true, signal })).stdout.split('\0').filter(Boolean) : [];
    const shared = new Set(nested.filter(folder => inNested.some(name => name.startsWith(folder))).map(folder => portablePath(input.repositoryPath, folder)));
    const toAdd = await existingPaths(portablePaths.filter(path => !shared.has(path)));
    if (toAdd.length > 0) {
      try {
        await add(toAdd);
      } catch (error) {
        if (!(error instanceof GitCheckpointError) || !error.message.includes('did not match any files')) throw error;
        const remaining = await existingPaths(toAdd);
        if (remaining.length > 0) await add(remaining);
      }
    }
    // Git ignores the folder these are in here (`info/exclude`), though they are the workspace's own.
    const ofVersion = await existingPaths(waiting?.include ?? []);
    if (ofVersion.length) await add(ofVersion, '--force');
    if (version) {
      const missing = new Map<string, string>(), fields = (await runGit(input.repositoryPath, ['diff-index', '--cached', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=D', '-z', version.worktreeTree], { env: indexEnvironment, raw: true, signal })).stdout.split('\0');
      for (let index = 0; index + 1 < fields.length; index += 2) {
        // `:<old mode> 000000 <old oid> …`, then the path.
        const [mode = '', , oid = ''] = (fields[index] ?? '').split(' ');
        missing.set(fields[index + 1] ?? '', `${mode.slice(1)} ${oid}`);
      }
      const links: string[] = [], files: string[] = [];
      for (const path of await hiddenHere(input.repositoryPath, [...missing.keys()], signal)) {
        // A folder where the version has a file is a person's change; where it has a repository, that repository.
        const link = missing.get(path)?.startsWith('160000') ?? false, folder = (await lstat(resolve(input.repositoryPath, path))).isDirectory();
        if (link && folder) links.push(`${missing.get(path)}\t${path}\0`);
        else if (!link && !folder) files.push(`${path}\0`);
      }
      if (links.length) await runGit(input.repositoryPath, ['update-index', '-z', '--index-info'], { env: indexEnvironment, input: links.join(''), signal });
      if (files.length) await runGit(input.repositoryPath, [...rawFilters, 'update-index', '--add', '--replace', '-z', '--stdin'], { env: indexEnvironment, input: files.join(''), signal });
    }
    await lfs.sanitize(temporaryIndex, 'added');
    const worktreeTree = (await runGit(input.repositoryPath, ['write-tree'], { env: indexEnvironment, signal })).stdout;
    const worktreeCommit = await commitTree(
      input.repositoryPath,
      worktreeTree,
      [trackedWorktreeCommit],
      `GitSpace portable worktree checkpoint ${input.revision}`,
      signal,
    );
    await runGit(input.repositoryPath, ['update-ref', checkpointRef, worktreeCommit], { signal });
    input.uncommitted?.(lfs.uncommitted());
    return { checkpointRef, headCommit, branch, indexCommit, trackedWorktreeCommit, worktreeCommit, indexTree, worktreeTree, lfs: lfs.snapshot };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
export async function completeGitCheckpoint(repositoryPath: string, checkpoint: SpaceCheckpointManifest['repository'], signal?: AbortSignal): Promise<GitIntermediateCheckpoint> {
  const complete = RuntimeGitCheckpointSchema.safeParse(checkpoint);
  if (complete.success) return complete.data;
  const [trackedWorktreeCommit, indexTree, worktreeTree] = await Promise.all([
    runGit(repositoryPath, ['rev-parse', `${checkpoint.worktreeCommit}^`], { signal }),
    runGit(repositoryPath, ['rev-parse', `${checkpoint.indexCommit}^{tree}`], { signal }),
    runGit(repositoryPath, ['rev-parse', `${checkpoint.worktreeCommit}^{tree}`], { signal }),
  ]);
  return RuntimeGitCheckpointSchema.parse({ ...checkpoint, trackedWorktreeCommit: trackedWorktreeCommit.stdout, indexTree: indexTree.stdout, worktreeTree: worktreeTree.stdout });
}

// The on-disk base filename is retained so existing cache reconciliation keeps its merge base.
export async function readGitCacheBase(repositoryPath: string): Promise<GitIntermediateCheckpoint | null> {
  const path = resolve(repositoryPath, (await runGit(repositoryPath, ['rev-parse', '--git-path', 'gitspace-replica-base.json'])).stdout);
  try { return RuntimeGitCheckpointSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveGitCacheBase(repositoryPath: string, checkpoint: GitIntermediateCheckpoint): Promise<void> {
  const path = resolve(repositoryPath, (await runGit(repositoryPath, ['rev-parse', '--git-path', 'gitspace-replica-base.json'])).stdout);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(checkpoint)); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
    const directory = await open(dirname(path), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }); }
}


export async function restoreGitIntermediateCheckpoint(input: {
  repositoryPath: string;
  checkpoint: SpaceCheckpointManifest['repository'];
  branch: string;
  lfs?: MachineGitLfs;
  /** Aborting kills the git processes the restore runs. */
  signal?: AbortSignal;
  /** Over files already there: the index to write by (`withFilesIndex`), and the large files left as they are. */
  over?: { index: string; left: readonly string[] };
}): Promise<void> {
  const { signal } = input;
  if (!/^[A-Za-z0-9._/-]+$/u.test(input.branch) || input.branch.startsWith('/') || input.branch.includes('..')) {
    throw new GitCheckpointError('restore branch', `invalid branch ${input.branch}`);
  }
  await hydrateGitLfs(input.repositoryPath, [input.checkpoint.worktreeCommit], input.checkpoint.lfs, input.lfs, signal);
  const { headCommit, worktreeCommit } = input.checkpoint;
  const holding = await holdExposedFiles(input.repositoryPath, headCommit === null ? [worktreeCommit] : [headCommit, worktreeCommit], signal);
  const branchRef = `refs/heads/${input.branch}`;
  await runGit(input.repositoryPath, ['symbolic-ref', 'HEAD', branchRef], { signal });
  await runGit(input.repositoryPath, headCommit === null ? ['update-ref', '-d', branchRef] : ['update-ref', branchRef, headCommit], { signal });
  const { index, left } = input.over ?? {};
  await forgetIgnored(input.repositoryPath, worktreeCommit, { index, signal });
  // Straight to the version's files: going through HEAD's would write them over a local file that HEAD has and the
  // version no longer shares.
  await runGit(input.repositoryPath, ['read-tree', '--reset', '-u', worktreeCommit], { env: { GIT_LFS_SKIP_SMUDGE: '1', ...(index === undefined ? {} : { GIT_INDEX_FILE: index }) }, signal });
  // Ends a merge, a cherry-pick or a revert that was under way.
  if (headCommit !== null) await runGit(input.repositoryPath, ['reset', '--quiet', '--no-refresh', headCommit], { signal });
  // `--reset` keeps the size and time of what the index has already.
  await runGit(input.repositoryPath, ['read-tree', '--reset', input.checkpoint.indexCommit], { signal });
  const leftAsPointers = await checkoutGitLfs(input.repositoryPath, input.checkpoint.worktreeCommit, left, signal);
  const restored = await restoredGitLfsPaths(input.repositoryPath, input.checkpoint.worktreeCommit, input.checkpoint.lfs, signal, leftAsPointers);
  await gitLfsRestoreReceipt(input.repositoryPath, restored.filter(file => !left?.includes(file.path)));
  await saveGitCacheBase(input.repositoryPath, await completeGitCheckpoint(input.repositoryPath, input.checkpoint, signal));
  await holding.done();
}

/** Has Git forget what its index holds and stays on this disk without `commit` (`staysOnDisk`), so that writing `commit`'s
 * files leaves it. `index`: the one they are written by, the checkout's own when absent. */
async function forgetIgnored(repositoryPath: string, commit: string, options: { index?: string; signal?: AbortSignal } = {}): Promise<void> {
  const { signal } = options, env = options.index === undefined ? undefined : { GIT_INDEX_FILE: options.index };
  const gone = (await runGit(repositoryPath, ['diff-index', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', commit], { env, raw: true, signal })).stdout.split('\0').filter(Boolean);
  const { ignored } = await staysOnDisk(repositoryPath, commit, gone, { signal });
  if (ignored.length) await runGit(repositoryPath, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: ignored.map(path => `${path}\0`).join(''), signal });
}

export interface GitTreeChange { status: string; path: string }
/** Paths that differ between two trees as Git name-status entries, at most `limit` of them. */
export async function gitTreeChanges(repositoryPath: string, from: string, to: string, limit: number): Promise<{ changes: GitTreeChange[]; truncated: boolean }> {
  const fields = (await runGit(repositoryPath, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to], { raw: true })).stdout.split('\0').filter(Boolean);
  const changes: GitTreeChange[] = [];
  for (let index = 0; index + 1 < fields.length && changes.length < limit; index += 2) changes.push({ status: fields[index]!, path: fields[index + 1]! });
  return { changes, truncated: fields.length / 2 > limit };
}

/** A unified diff of one path between two trees. */
export async function gitTreePatch(repositoryPath: string, from: string, to: string, path: string): Promise<string> {
  return (await runGit(repositoryPath, ['diff-tree', '-p', '--no-renames', from, to, '--', path], { raw: true })).stdout;
}

export async function deleteGitRef(repositoryPath: string, ref: string): Promise<void> {
  await runGit(repositoryPath, ['update-ref', '-d', ref]);
}

/** Local branches holding commits that neither `head` nor the remote branch of the same name contains, and the stash:
 * work a checkout's sync never sends. A commit the shallow history cannot place counts as not contained. Tags are not
 * read: those fetched from an origin cannot be placed in shallow history, and one made here on unsent commits is on
 * `head` too. */
export async function gitRefsBeyond(repositoryPath: string, head: string | null): Promise<string[]> {
  const format = '--format=%(refname) %(objectname)';
  const remotes = (await runGit(repositoryPath, ['for-each-ref', format, 'refs/remotes'])).stdout.split('\n').filter(Boolean).map(line => line.split(' '));
  const local = (await runGit(repositoryPath, ['for-each-ref', format, 'refs/heads', 'refs/stash'])).stdout.split('\n').filter(Boolean).map(line => line.split(' '));
  const beyond: string[] = [];
  for (const [ref = '', commit = ''] of local) {
    const name = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
    // A remote branch `refs/remotes/<remote>/<name>` is the same branch pushed.
    const tips = [...(head === null ? [] : [head]), ...remotes.flatMap(([remote = '', tip = '']) => name !== null && remote.split('/').slice(3).join('/') === name ? [tip] : [])];
    let contained = false;
    for (const tip of tips) {
      if ((await runGit(repositoryPath, ['merge-base', '--is-ancestor', commit, tip], { allowMissingRef: true })).exitCode !== 0) continue;
      contained = true;
      break;
    }
    if (!contained) beyond.push(ref);
  }
  return beyond;
}

/** What a checkout already at a workspace's path holds that the cloud's version `cloud` lacks, or null when it holds
 * nothing: its index and files equal its HEAD (`observed`, a checkpoint of it, which has no large file nobody
 * committed but names it), and each commit on HEAD is on `cloud`'s
 * head or on a remote-tracking branch. With a `remote` (the cloud repository), `cloud`'s commits are fetched from it
 * first: `cloud`'s head with its history, which the remote sends only down to the newest commit of HEAD's history it
 * holds, then each layer commit still absent at depth 1, as an acquisition fetches them. A depth-1 fetch of the head
 * alone would cut its parents, so HEAD could never be found in its history. */
export async function gitCheckoutUnsyncedWork(input: {
  repositoryPath: string;
  observed: GitIntermediateCheckpoint;
  cloud: GitIntermediateCheckpoint;
  remote: string | null;
  env: Record<string, string>;
  /** Aborting kills the git processes the check runs. */
  signal?: AbortSignal;
}): Promise<string | null> {
  const { repositoryPath, observed, cloud, signal } = input;
  const head = observed.headCommit;
  const headTree = (head === null ? await runGit(repositoryPath, ['hash-object', '-t', 'tree', '--stdin'], { input: '', signal }) : await runGit(repositoryPath, ['rev-parse', `${head}^{tree}`], { signal })).stdout;
  if (observed.indexTree !== headTree || observed.worktreeTree !== headTree) return 'has uncommitted changes';
  const held = (observed.lfs?.heldBack ?? []).map(file => file.path);
  if (held.length) return `has large files that are in no commit: ${held.slice(0, 5).join(', ')}${held.length > 5 ? ` and ${held.length - 5} more` : ''}`;
  const env = { ...input.env, GIT_LFS_SKIP_SMUDGE: '1' };
  const absent = async (commits: string[]) => {
    const checked = await runGit(repositoryPath, ['cat-file', '--batch-check=%(objectname)'], { input: commits.map(commit => `${commit}\n`).join(''), signal });
    return checked.stdout.split('\n').flatMap(line => line.endsWith(' missing') ? [line.slice(0, -' missing'.length)] : []);
  };
  const unsent = async (from: string) => {
    const tips = cloud.headCommit !== null && !(await absent([cloud.headCommit])).length ? [cloud.headCommit] : [];
    return (await runGit(repositoryPath, ['rev-list', '--abbrev-commit', from, '--not', '--remotes', ...tips], { signal })).stdout.split('\n').filter(Boolean);
  };
  let commits = head === null ? [] : await unsent(head);
  if (head !== null && commits.length && input.remote && cloud.headCommit !== null) {
    // The remote fails a fetch it cannot serve: Artifacts with HTTP 500 when no commit of HEAD's history is one it holds
    // and its own history ends at a boundary it never recorded. HEAD then stays outside `cloud`'s history.
    await runGit(repositoryPath, ['fetch', '--no-tags', '--update-shallow', input.remote, cloud.headCommit], { env, signal }).catch((error: unknown) => {
      if (!(error instanceof GitCheckpointError)) throw error;
    });
    commits = await unsent(head);
  }
  if (commits.length) return `has commits ${commits.slice(0, 5).join(', ')}${commits.length > 5 ? ` and ${commits.length - 5} more` : ''} that GitSpace never received`;
  const needed = await absent([cloud.headCommit, cloud.indexCommit, cloud.trackedWorktreeCommit, cloud.worktreeCommit].filter(commit => commit !== null));
  if (input.remote && needed.length) await runGit(repositoryPath, ['fetch', '--depth', '1', '--update-shallow', '--no-tags', input.remote, ...needed], { env, signal });
  return null;
}

/** The working copy exactly as a snapshot following `committed` would send it, without publishing anything. The LFS
 * objects of `committed`, the last synced snapshot, are taken as placed; any other LFS object in the history needs the
 * store, which this has not. */
export async function readGitWorktreeSnapshot(repositoryPath: string, spaceId: string, committed?: GitIntermediateCheckpoint | null, signal?: AbortSignal): Promise<GitIntermediateCheckpoint> {
  const scratch = await createGitIntermediateCheckpoint({ repositoryPath, spaceId, captureId: `status-${crypto.randomUUID()}`, revision: Date.now(), committedLfs: committed?.lfs, version: committed, signal });
  await runGit(repositoryPath, ['update-ref', '-d', scratch.checkpointRef]);
  return scratch;
}

/** Resets the working copy, index, HEAD and branch to `base`. Files `current` added are removed too; one that `base`
 * ignores is never removed, and one ignored now is kept beside what `base` has there (`keep`), as in an install. A large
 * file nobody committed is in no version and no backup: it stays as it is, staged if it was. Returns their paths. */
export async function resetGitWorktree(input: { repositoryPath: string; current: GitIntermediateCheckpoint; base: GitIntermediateCheckpoint; lfs?: MachineGitLfs; keep?: KeepsGitFiles }): Promise<string[]> {
  const { repositoryPath, current, base } = input, left = await gitLfsHeldOf(repositoryPath, current.worktreeCommit, (current.lfs?.heldBack ?? []).map(file => file.path));
  const { moves } = await ignoredInTheWay(repositoryPath, current.worktreeTree, base.worktreeTree, left);
  await moveAside(repositoryPath, moves, input.keep);
  const staged = left.length ? changedEntries((await runGit(repositoryPath, ['diff-index', '--cached', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=AMT', '-z', current.indexCommit], { raw: true })).stdout, left) : '';
  await withFilesIndex(repositoryPath, current.worktreeCommit, base.worktreeCommit, left, index =>
    restoreGitIntermediateCheckpoint({ repositoryPath, checkpoint: base, branch: base.branch, lfs: input.lfs, over: { index, left } }));
  if (staged) await runGit(repositoryPath, ['update-index', '-z', '--index-info'], { input: staged });
  return left;
}

/** Re-applies the changes `backup` made since `base` onto the current files, as unsent changes. HEAD, the branch
 * and the index stay where they are. Overlapping edits are left as Git conflict markers and returned. An ignored file
 * where the backup has one is kept beside it (`keep`). A large file nobody committed stays as it is; one the backup
 * changes too is a conflict. */
export async function mergeGitBackupIntoWorktree(input: { repositoryPath: string; current: GitIntermediateCheckpoint; base: string; backup: string; keep?: KeepsGitFiles }): Promise<{ changes: GitTreeChange[]; conflicts: string[] }> {
  const { repositoryPath, current } = input, left = await gitLfsHeldOf(repositoryPath, current.worktreeCommit, (current.lfs?.heldBack ?? []).map(file => file.path));
  // Exit 1 means the merge has conflicts; the tree is still written, with markers.
  const fields = (await runGit(repositoryPath, ['merge-tree', '--write-tree', '-z', '--name-only', `--merge-base=${input.base}`, current.worktreeCommit, input.backup], { raw: true, allowMissingRef: true })).stdout.split('\0');
  const tree = fields[0]!;
  const end = fields.indexOf('', 1);
  const { changes } = await gitTreeChanges(repositoryPath, current.worktreeTree, tree, 10_000);
  const conflicts = [...new Set([...fields.slice(1, end === -1 ? fields.length : end), ...changes.map(change => change.path).filter(path => left.includes(path))])];
  const { moves } = await ignoredInTheWay(repositoryPath, current.worktreeTree, tree, left);
  await moveAside(repositoryPath, moves, input.keep);
  await withFilesIndex(repositoryPath, current.worktreeCommit, tree, left, async index => {
    await forgetIgnored(repositoryPath, tree, { index });
    await runGit(repositoryPath, ['read-tree', '--reset', '-u', tree], { env: { GIT_LFS_SKIP_SMUDGE: '1', GIT_INDEX_FILE: index } });
  });
  await checkoutGitLfs(repositoryPath, tree, left);
  return { changes: changes.filter(change => !left.includes(change.path)), conflicts };
}

/** The entries `git diff-index` or `git diff-tree` (`--raw -z`) has for `paths`, as they are after the change, for
 * `git update-index --index-info`. */
function changedEntries(raw: string, paths: readonly string[]): string {
  const fields = raw.split('\0');
  let entries = '';
  for (let at = 0; at + 1 < fields.length; at += 2) {
    // `:<old mode> <mode> <old oid> <oid> <status>`, then the path.
    const [, mode = '', , oid = ''] = (fields[at] ?? '').split(' '), path = fields[at + 1] ?? '';
    if (paths.includes(path)) entries += `${mode} ${oid}\t${path}\0`;
  }
  return entries;
}

/** Runs `write` with an index in which this checkout has the files of `from`, so that writing the files of `to` by it
 * removes what `to` lacks. Those of `left` are in it as in `to` already, and not to be written. The checkout's own index
 * keeps the size and time of each file it knows. */
async function withFilesIndex(repositoryPath: string, from: string, to: string, left: readonly string[], write: (index: string) => Promise<void>): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-files-')), index = join(temporary, 'index'), env = { GIT_INDEX_FILE: index };
  try {
    await runGit(repositoryPath, ['read-tree', from], { env });
    if (left.length) {
      const entries = changedEntries((await runGit(repositoryPath, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', from, to], { raw: true })).stdout, left);
      if (entries) await runGit(repositoryPath, ['update-index', '-z', '--index-info'], { env, input: entries });
      const known = new Set((await runGit(repositoryPath, ['ls-files', '-z'], { env, raw: true })).stdout.split('\0'));
      await runGit(repositoryPath, ['update-index', '--skip-worktree', '-z', '--stdin'], { env, input: left.filter(path => known.has(path)).map(path => `${path}\0`).join('') });
    }
    await write(index);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** An ignored local file or folder moved aside for what the cloud's version has at its path: repository paths of where
 * it was and where it is. */
export interface KeptGitFile { path: string; kept: string }
/** Hears what is about to be moved aside, before any of it moves, so a process that stops part way has recorded it. */
type KeepsGitFiles = (files: readonly KeptGitFile[]) => Promise<void>;
type AddedEntry = { path: string; mode: string; oid: string };

async function standingAt(path: string): Promise<'nothing' | 'folder' | 'file'> {
  try { return (await lstat(path)).isDirectory() ? 'folder' : 'file'; }
  catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return 'nothing';
    throw error;
  }
}

/** Whether the file at an added entry's path has that entry's content, as `git add` would store it, and its kind. */
async function holdsEntry(repositoryPath: string, entry: AddedEntry, signal?: AbortSignal): Promise<boolean> {
  const path = join(repositoryPath, entry.path);
  const link = (await lstat(path)).isSymbolicLink();
  if (link !== (entry.mode === '120000') || entry.mode === '160000') return false;
  const hashed = link
    ? await runGit(repositoryPath, ['hash-object', '--stdin'], { input: await readlink(path), signal })
    : await runGit(repositoryPath, [...rawFilters, 'hash-object', '--', entry.path], { signal });
  return hashed.stdout === entry.oid;
}

/**
 * The ignored files and folders of this checkout that stand where going from `before` to `after` adds a path, which
 * `git apply` would refuse or fail on part way. `moves`: each one to move aside, a file where the version has a file or
 * a folder, a folder where it has a file. `same`: the added entries an ignored file here already equals; nothing of
 * theirs is moved or written. Anything in the way that Git does not ignore is a change this checkout has not sent: a
 * file is left for `git apply` to refuse, and a file against a folder is refused here, before anything is written.
 */
async function ignoredInTheWay(repositoryPath: string, before: string, after: string, protectedPaths: readonly string[], signal?: AbortSignal): Promise<{ moves: KeptGitFile[]; same: AddedEntry[] }> {
  const added: AddedEntry[] = [], removed = new Set<string>();
  const fields = (await runGit(repositoryPath, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', before, after], { raw: true, signal })).stdout.split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) {
    // `:<old mode> <mode> <old oid> <oid> <status>`, then the path.
    const [, mode = '', , oid = '', status] = (fields[index] ?? '').split(' '), path = fields[index + 1] ?? '';
    if (protectedPaths.includes(path)) continue;
    if (status === 'A') added.push({ path, mode, oid });
    else if (status === 'D') removed.add(path);
  }
  const seen = new Map<string, 'nothing' | 'folder' | 'file'>();
  const at = async (path: string) => {
    const standing = seen.get(path) ?? await standingAt(join(repositoryPath, path));
    seen.set(path, standing);
    return standing;
  };
  const files: AddedEntry[] = [], filesForFolders = new Set<string>(), foldersForFiles: string[] = [];
  for (const entry of added) {
    let above: 'nothing' | 'folder' | 'file' = 'folder';
    for (let slash = entry.path.indexOf('/'); slash !== -1 && above === 'folder'; slash = entry.path.indexOf('/', slash + 1)) {
      const folder = entry.path.slice(0, slash);
      above = await at(folder);
      if (above === 'file' && !removed.has(folder)) filesForFolders.add(folder);
    }
    if (above !== 'folder') continue;
    const standing = await at(entry.path);
    if (standing === 'file') files.push(entry);
    // A submodule's folder may be there already; Git leaves what is in it.
    else if (standing === 'folder' && entry.mode !== '160000') foldersForFiles.push(entry.path);
  }
  const inTheWay = [...files.map(entry => entry.path), ...filesForFolders, ...foldersForFiles];
  if (!inTheWay.length) return { moves: [], same: [] };
  const ignored = new Set(await checkIgnore(repositoryPath, inTheWay, { signal }));
  for (const { path } of await waitingFiles(repositoryPath)) ignored.add(path);
  const taken = new Set(added.map(entry => entry.path));
  const keptName = async (path: string) => {
    for (let number = 1; ; number++) {
      const name = `${path}${KEPT}${number}`;
      if (!taken.has(name) && await standingAt(join(repositoryPath, name)) === 'nothing') { taken.add(name); return name; }
    }
  };
  const moves: KeptGitFile[] = [], same: AddedEntry[] = [];
  for (const entry of files) {
    if (!ignored.has(entry.path)) continue;
    if (await holdsEntry(repositoryPath, entry, signal)) same.push(entry);
    else moves.push({ path: entry.path, kept: await keptName(entry.path) });
  }
  for (const path of filesForFolders) {
    if (!ignored.has(path)) throw new GitCheckpointError('git apply', `${path}: a file with unsent changes here, a folder in the cloud's version`);
    moves.push({ path, kept: await keptName(path) });
  }
  for (const path of foldersForFiles) {
    const list = async (...args: string[]) => (await runGit(repositoryPath, ['ls-files', ...args, '-z', '--', `:(literal)${path}`], { raw: true, signal })).stdout.split('\0').filter(Boolean);
    const waiting = await waitingListing(repositoryPath);
    const untracked = (await list('--others', '--exclude-standard', withoutKept, ...waiting.exclude)).filter(file => !waiting.holds(file));
    const own = [...await list(), ...untracked].filter(file => !removed.has(file));
    if (own.length) throw new GitCheckpointError('git apply', `${path}: a folder with unsent files here, a file in the cloud's version`);
    const held = await list('--others', '--ignored', '--exclude-standard', '--directory');
    if (!held.length) continue;
    const kept = await keptName(path);
    if (![...removed].some(file => file.startsWith(`${path}/`))) { moves.push({ path, kept }); continue; }
    // The version removes files of this folder itself: only the ignored ones move. Git lists a folder it ignores whole
    // (`name/`) and what is in it.
    const folders = held.filter(item => item.endsWith('/'));
    for (const item of held) {
      if (folders.some(folder => item !== folder && item.startsWith(folder))) continue;
      const inside = item.replace(/\/$/u, '');
      moves.push({ path: inside, kept: `${kept}${inside.slice(path.length)}` });
    }
  }
  return { moves, same };
}

/** `tree` with `entries` added, and without the files of `leaving`. */
async function treeWithEntries(repositoryPath: string, tree: string, entries: readonly AddedEntry[], leaving: readonly string[], signal?: AbortSignal): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-same-'));
  const env = { GIT_INDEX_FILE: join(temporary, 'index') };
  try {
    await runGit(repositoryPath, ['read-tree', tree], { env, signal });
    if (leaving.length) await runGit(repositoryPath, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: leaving.map(path => `${path}\0`).join(''), signal });
    await runGit(repositoryPath, ['update-index', '-z', '--index-info'], { env, input: entries.map(entry => `${entry.mode} ${entry.oid}\t${entry.path}\0`).join(''), signal });
    return (await runGit(repositoryPath, ['write-tree'], { env, signal })).stdout;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** Has Git ignore the files kept aside in this checkout, so nobody's `git add` picks one up. */
async function ignoreKeptFiles(repositoryPath: string, signal?: AbortSignal): Promise<void> {
  const path = resolve(repositoryPath, (await runGit(repositoryPath, ['rev-parse', '--git-path', 'info/exclude'], { signal })).stdout);
  await mkdir(dirname(path), { recursive: true });
  const rules = await readFile(path, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  });
  const pattern = `*${KEPT}*`;
  if (!rules.split('\n').includes(pattern)) await appendFile(path, `${rules === '' || rules.endsWith('\n') ? '' : '\n'}# Ignored files GitSpace moved aside for files of the same name in the workspace.\n${pattern}\n`);
}

/** Moves files aside, adding each to `moved` once it is there. */
async function moveAside(repositoryPath: string, moves: readonly KeptGitFile[], keep?: KeepsGitFiles, moved: KeptGitFile[] = [], signal?: AbortSignal): Promise<void> {
  if (!moves.length) return;
  await ignoreKeptFiles(repositoryPath, signal);
  await keep?.(moves);
  for (const move of moves) {
    await mkdir(dirname(join(repositoryPath, move.kept)), { recursive: true });
    await rename(join(repositoryPath, move.path), join(repositoryPath, move.kept));
    moved.push(move);
  }
}

/** Apply only the portable delta. Git checks preimages before writing, so concurrent
 * human edits reject reconciliation rather than being reset out of the checkout. An ignored local file or folder where
 * the version adds a path is kept beside it, under a name of its own (`KEPT`); a refused version puts it back. A file the
 * version stops ignoring waits for a person (`holdExposedFiles`). One the version no longer has because it, or a version
 * since `previous`, ignored it was deleted by nobody: it stays on this disk (`staysOnDisk`). Between two versions with
 * the same files, index and HEAD nothing is compared and the index is not rewritten, which the watcher would take for a
 * change; a file holding only its LFS pointer is still filled in. */
export async function applyGitCacheCheckpoint(input: {
  repositoryPath: string;
  previous: GitIntermediateCheckpoint;
  checkpoint: GitIntermediateCheckpoint;
  lfs?: MachineGitLfs;
  keep?: KeepsGitFiles;
  /** Aborting kills the git processes the apply runs. */
  signal?: AbortSignal;
}): Promise<void> {
  const { repositoryPath, previous, checkpoint, signal } = input;
  const unchanged = sameGitState(previous, checkpoint);
  if (!unchanged) await hydrateGitLfs(repositoryPath, [previous.worktreeCommit], previous.lfs, input.lfs, signal);
  await hydrateGitLfs(repositoryPath, [checkpoint.worktreeCommit], checkpoint.lfs, input.lfs, signal);
  const protectedPaths = await gitLfsHeldOf(repositoryPath, previous.worktreeCommit, [...new Set([...(previous.lfs?.heldBack ?? []), ...(checkpoint.lfs?.heldBack ?? [])].map(item => item.path))], signal);
  if (unchanged) {
    const holding = await holdExposedFiles(repositoryPath, [checkpoint.worktreeCommit], signal);
    await checkoutGitLfs(repositoryPath, checkpoint.worktreeCommit, protectedPaths, signal);
    await holding.done();
    return;
  }
  await noteDivergedGitLfs(repositoryPath, previous.worktreeCommit, checkpoint.worktreeCommit, protectedPaths, signal);
  const [beforeTree, afterTree] = await Promise.all([
    gitLfsWorktreeTree(repositoryPath, previous.worktreeCommit, checkpoint.worktreeCommit, protectedPaths, true, signal),
    gitLfsWorktreeTree(repositoryPath, checkpoint.worktreeCommit, previous.worktreeCommit, protectedPaths, false, signal),
  ]);
  const gone = (await runGit(repositoryPath, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=D', beforeTree, afterTree], { raw: true, signal })).stdout.split('\0').filter(path => path && !protectedPaths.includes(path));
  const stays = await staysOnDisk(repositoryPath, checkpoint.worktreeCommit, gone, { held: previous, signal });
  const holding = await holdExposedFiles(repositoryPath, [checkpoint.worktreeCommit], signal, stays.dropped);
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-delta-'));
  let same: AddedEntry[];
  try {
    const inTheWay = await ignoredInTheWay(repositoryPath, beforeTree, afterTree, protectedPaths, signal);
    const { moves } = inTheWay;
    same = inTheWay.same;
    const leaving = [...stays.ignored, ...stays.dropped];
    const presentTree = same.length || leaving.length ? await treeWithEntries(repositoryPath, beforeTree, same, leaving, signal) : beforeTree;
    // A file, never a string: decoding the patch as text would change the bytes of a file that is not UTF-8. `diff-tree`
    // reads none of the settings a person may have for `git diff` (no prefixes, colours, a diff command of their own).
    const patch = join(temporary, 'patch');
    await runGit(repositoryPath, ['diff-tree', '-r', '-p', '--binary', '--no-ext-diff', '--no-textconv', `--output=${patch}`, presentTree, afterTree, '--', '.', ...protectedPaths.map(path => `:(exclude,literal)${path}`)], { signal });
    const moved: KeptGitFile[] = [];
    try {
      await moveAside(repositoryPath, moves, input.keep, moved, signal);
      if ((await lstat(patch)).size) {
        try { await runGit(repositoryPath, [...rawFilters, 'apply', '--binary', '--whitespace=nowarn', patch], { signal }); }
        catch (error) {
          // The worktree update may have completed before a process stopped while
          // updating the index/HEAD. Accept only a verifiably installed delta.
          try { await runGit(repositoryPath, [...rawFilters, 'apply', '--reverse', '--check', patch], { signal }); }
          catch { throw error; }
        }
      }
    } catch (error) {
      for (const { path, kept } of moved.reverse()) {
        // A path the stopped apply already wrote stays, and so does one that cannot go back: its file is kept beside it.
        if (await standingAt(join(repositoryPath, path)) === 'nothing') await rename(join(repositoryPath, kept), join(repositoryPath, path)).catch(() => undefined);
        // The folder made to keep part of another in; one still holding something stays.
        for (let folder = dirname(kept); folder.includes(KEPT); folder = dirname(folder)) await rmdir(join(repositoryPath, folder)).catch(() => undefined);
      }
      throw error;
    }
  } catch (error) {
    await holding.undo();
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
  for (const { path, mode } of same) {
    const file = join(repositoryPath, path), present = (await lstat(file)).mode, runs = mode === '100755';
    if (mode !== '120000' && Boolean(present & 0o100) !== runs) await chmod(file, runs ? present | 0o111 : present & ~0o111);
  }
  // Two-tree merging preserves concurrently staged changes or refuses them.
  await runGit(repositoryPath, ['read-tree', '-i', '-m', previous.indexCommit, checkpoint.indexCommit], { signal });
  if (checkpoint.headCommit !== previous.headCommit || checkpoint.branch !== previous.branch) {
    const head = await readGitCheckpointHead(repositoryPath, signal);
    if (head.headCommit !== checkpoint.headCommit || head.branch !== checkpoint.branch) {
      if (head.headCommit !== previous.headCommit || head.branch !== previous.branch) throw new GitCheckpointError('cache HEAD', 'HEAD changed during reconciliation');
      const target = `refs/heads/${checkpoint.branch}`;
      const zero = '0000000000000000000000000000000000000000';
      if (checkpoint.branch === previous.branch) {
        if (checkpoint.headCommit) await runGit(repositoryPath, ['update-ref', target, checkpoint.headCommit, previous.headCommit ?? zero], { signal });
        else await runGit(repositoryPath, ['update-ref', '-d', target, previous.headCommit ?? zero], { signal });
      } else {
        const existing = await runGit(repositoryPath, ['show-ref', '--verify', '--quiet', target], { allowMissingRef: true, signal });
        if (existing.exitCode === 0 && (await runGit(repositoryPath, ['rev-parse', target], { signal })).stdout !== checkpoint.headCommit) throw new GitCheckpointError('cache branch', 'Target branch changed during reconciliation');
        if (existing.exitCode === 1 && checkpoint.headCommit) await runGit(repositoryPath, ['update-ref', target, checkpoint.headCommit, zero], { signal });
        await runGit(repositoryPath, ['symbolic-ref', 'HEAD', target], { signal });
      }
    }
  }
  await checkoutGitLfs(repositoryPath, checkpoint.worktreeCommit, protectedPaths, signal);
  await noteInstalledGitLfs(repositoryPath, previous.worktreeCommit, checkpoint.worktreeCommit, protectedPaths, signal);
  await holding.done();
}

export async function gitCheckpointIncludes(repositoryPath: string, checkpoint: GitIntermediateCheckpoint, previous: GitIntermediateCheckpoint): Promise<boolean> {
  return (await runGit(repositoryPath, ['merge-base', '--is-ancestor', previous.worktreeCommit, checkpoint.worktreeCommit], { allowMissingRef: true })).exitCode === 0;
}

/** Whether two checkpoints hold the same files, staged changes, HEAD and branch. */
export function sameGitState(a: GitIntermediateCheckpoint, b: GitIntermediateCheckpoint): boolean {
  return a.headCommit === b.headCommit && a.branch === b.branch && a.indexTree === b.indexTree && a.worktreeTree === b.worktreeTree;
}

/** Makes the commit of `accepted`, the cloud's answer to the snapshot `sent`, from that snapshot and `previous`, the
 * version it was taken against (null for a workspace's first), without a fetch, and keeps it with its history under its
 * checkpoint ref as a fetch does. It is written as the cloud writes the version of a snapshot it had nothing to merge
 * into (`writeArtifactsSnapshot`), so an equal id proves equal files, index and history. False when another commit comes
 * out or a parent is not in this checkout: `accepted` then has to be fetched. */
export async function buildAcceptedVersion(input: {
  repositoryPath: string;
  previous: GitIntermediateCheckpoint | null;
  sent: GitIntermediateCheckpoint;
  accepted: GitIntermediateCheckpoint;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { repositoryPath, sent, accepted, signal } = input;
  const previous = input.previous ?? sent;
  try {
    const [time, trackedTree] = await Promise.all([
      // `<seconds> <commit>`; no setting of the person's changes it, as `log.showSignature` changes `git show`.
      runGit(repositoryPath, ['rev-list', '--no-walk', '--timestamp', previous.worktreeCommit], { signal }),
      runGit(repositoryPath, ['rev-parse', '--verify', `${sent.trackedWorktreeCommit}^{tree}`], { signal }),
    ]);
    const seconds = Number.parseInt(time.stdout, 10) + 1;
    // `commit-tree` refuses a parent this repository lacks.
    const tracked = await commitTree(repositoryPath, trackedTree.stdout, [previous.trackedWorktreeCommit], 'GitSpace cloud tracked worktree snapshot', signal, seconds);
    const built = await commitTree(repositoryPath, sent.worktreeTree, [...new Set([previous.worktreeCommit, tracked, sent.indexCommit, sent.worktreeCommit])], 'GitSpace cloud worktree snapshot', signal, seconds);
    if (built !== accepted.worktreeCommit) return false;
  } catch (error) {
    if (signal?.aborted || !(error instanceof GitCheckpointError)) throw error;
    return false;
  }
  await anchorCheckpoint(repositoryPath, accepted.checkpointRef, accepted.worktreeCommit);
  return true;
}

/** A captured snapshot and the committed worktree it was taken against. */
export interface PendingGitSnapshot { checkpoint: GitIntermediateCheckpoint; base: string | null }

const UNCHANGED_FREE = 3;
const UNCHANGED_WAIT_MS = 60_000;
const UNCHANGED_WAIT_MAX_MS = 60 * 60_000;
/** Snapshots of a checkout whose files, index, HEAD and branch are those of the version it has, so all they bring is
 * another LFS list. A few in a row are news; one after another is two machines replacing each other's, each waking the
 * workspace and every other machine. After `UNCHANGED_FREE` of them the next waits a minute, then twice as long each
 * time, up to an hour. Nothing schedules it: it goes with the first capture after the wait. A change is never held. */
export class UnchangedSnapshots {
  private sent = 0;
  private last = 0;
  private said = false;
  constructor(private readonly now: () => number = Date.now) {}
  /** A capture that holds a change. */
  changed(): void { this.sent = 0; this.said = false; }
  /** Whether the next one may go now; it then counts. The first that may not is logged. */
  admit(repository: string): boolean {
    const now = this.now();
    if (now - this.last > 2 * UNCHANGED_WAIT_MAX_MS) this.changed();
    const wait = this.sent < UNCHANGED_FREE ? 0 : this.last + Math.min(UNCHANGED_WAIT_MS * 2 ** (this.sent - UNCHANGED_FREE), UNCHANGED_WAIT_MAX_MS) - now;
    if (wait <= 0) { this.sent++; this.last = now; return true; }
    if (!this.said) console.warn(JSON.stringify({ event: 'unchanged_snapshots_slowed', repository, sent: this.sent, waitMs: wait }));
    this.said = true;
    return false;
  }
}

/** Serializes capture/publication; only uncertain writes retain their immutable pending ref. */
export class IncrementalGitSnapshots {
  private pending: Promise<GitIntermediateCheckpoint> | undefined;
  private unpublished: PendingGitSnapshot | undefined;
  /** The inputs (`readGitCheckpointInputStamp`) of the last capture that matched the committed snapshot, and that
   *  snapshot. While both still hold, a trigger has nothing to capture: one stamp read answers it, where a capture reads
   *  the stamp at least four times. */
  private unchanged: { stamp: string; worktreeCommit: string } | undefined;
  /** The held-back files this checkout last reported (`gitLfsHeldHere`), once read. */
  private heldHere: readonly GitLfsHeldBack[] | undefined;
  private readonly unchangedSnapshots: UnchangedSnapshots;
  private versionOnly: { worktreeCommit: string; paths: readonly string[] } | undefined;

  constructor(private readonly options: {
    repositoryPath: string;
    spaceId: string;
    captureId?: string;
    lfs?: (publicationId: string) => Promise<MachineGitLfsPublication>;
    /** The large files the last capture held back for want of their contents in the cloud. */
    uncommitted?(objects: UncommittedLfsObject[]): void;
    // Human writers have no completion protocol. Require this much unchanged
    // size/mtime/ctime for the complete dirty set, then recheck on both sides of
    // capture. This conservatively coalesces bursts, not arbitrarily long pauses.
    settleWindowMs?: number;
    clock?: GitWorktreeClock;
    signal?: AbortSignal;
    normalizeBranch?(branch: string, committed: GitIntermediateCheckpoint | null): string;
    allocateRevision(): Promise<number>;
    loadPending(): Promise<PendingGitSnapshot | null>;
    loadCommitted(): Promise<GitIntermediateCheckpoint | null>;
    savePending(pending: PendingGitSnapshot): Promise<void>;
    clearPending(): Promise<void>;
    /** Outlives this stream: a capture cut off at its deadline drops the stream. */
    unchangedSnapshots?: UnchangedSnapshots;
    /** `committed` is the last accepted checkpoint, whose HEAD the remote holds. */
    publish(checkpoint: GitIntermediateCheckpoint, committed: GitIntermediateCheckpoint | null): Promise<void>;
    /** `base` is the committed worktree the snapshot was taken against, never the current one. */
    commit(checkpoint: GitIntermediateCheckpoint, base: string | null): Promise<GitIntermediateCheckpoint>;
  }) { this.unchangedSnapshots = options.unchangedSnapshots ?? new UnchangedSnapshots(); }

  capture(options?: { immediate?: boolean }): Promise<GitIntermediateCheckpoint> {
    if (this.pending) return this.pending;
    const operation = this.captureNext(options?.immediate ?? false);
    this.pending = operation;
    void operation.finally(() => { this.pending = undefined; }).catch(() => {});
    return operation;
  }

  async settle(): Promise<void> {
    await this.pending;
  }

  /** Something other than the checkout changed what a capture finds: the next one looks again. */
  recapture(): void { this.unchanged = undefined; }

  /** The files of `committed` that its index lacks. */
  private async onlyInVersion(committed: GitIntermediateCheckpoint): Promise<readonly string[]> {
    if (this.versionOnly?.worktreeCommit !== committed.worktreeCommit) {
      const { stdout } = await runGit(this.options.repositoryPath, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=A', committed.indexTree, committed.worktreeTree], { raw: true });
      this.versionOnly = { worktreeCommit: committed.worktreeCommit, paths: stdout.split('\0').filter(Boolean) };
    }
    return this.versionOnly.paths;
  }

  private async captureNext(immediate = false): Promise<GitIntermediateCheckpoint> {
    const committed = await this.options.loadCommitted();
    const base = committed?.worktreeCommit ?? null;
    let stored = this.unpublished ?? await this.options.loadPending();
    // A snapshot taken against an older base would undo everything applied since. The checkout already
    // holds those changes, so drop the stale snapshot and capture again.
    if (stored && stored.base !== base) {
      // The ref may already be gone; it is only this snapshot's own publication ref.
      await runGit(this.options.repositoryPath, ['update-ref', '-d', stored.checkpoint.checkpointRef], { allowMissingRef: true }).catch(() => undefined);
      await (await this.options.lfs?.(stored.checkpoint.checkpointRef))?.releasePublication?.();
      // Its journal row goes too, or every later capture loads and drops it again.
      await this.options.clearPending();
      this.unpublished = undefined;
      stored = null;
    }
    let checkpoint = stored?.checkpoint ?? null;
    // Only a snapshot this call captured may be dropped on rejection; a reused pending one may already be on the remote.
    const fresh = !checkpoint;
    let captured: string | undefined;
    if (!checkpoint) {
      await settleWaitingFiles(this.options.repositoryPath, undefined, this.options.signal);
      for (;;) {
        this.options.signal?.throwIfAborted();
        const versionOnly = committed ? await this.onlyInVersion(committed) : [];
        let stable = await readGitCheckpointInputStamp(this.options.repositoryPath, versionOnly);
        if (committed && this.unchanged?.worktreeCommit === committed.worktreeCommit && this.unchanged.stamp === stable) return committed;
        // A large file an earlier release left out here is nobody's deletion.
        if (committed?.lfs?.objects.length && (await restoreLeftOutGitLfs(this.options.repositoryPath, committed.worktreeCommit, this.options.signal)).length) continue;
        if (this.options.settleWindowMs !== undefined && !immediate) {
          for (let rounds = 1; ; rounds++) {
            await gitWorktreeDelay(this.options.clock ?? gitWorktreeClock, this.options.settleWindowMs, this.options.signal);
            const next = await readGitCheckpointInputStamp(this.options.repositoryPath, versionOnly);
            if (next === stable) break;
            // Each unsettled window reads git again: say what keeps changing.
            if (rounds === 1 || rounds % 30 === 0) console.info(JSON.stringify({ event: 'worktree_unsettled', repository: this.options.repositoryPath, rounds, changed: changedStampPaths(stable, next) }));
            stable = next;
          }
        }
        const revision = await this.options.allocateRevision();
        const publicationId = spaceGitSnapshotRef(this.options.captureId ?? this.options.spaceId);
        const lfs = await this.options.lfs?.(publicationId);
        // Allocation and storage preparation can yield after the settle check.
        if (stable !== await readGitCheckpointInputStamp(this.options.repositoryPath, versionOnly)) {
          await lfs?.releasePublication?.();
          continue;
        }
        checkpoint = await createGitIntermediateCheckpoint({
          repositoryPath: this.options.repositoryPath,
          spaceId: this.options.spaceId,
          captureId: this.options.captureId,
          revision,
          checkpointRef: publicationId,
          lfs,
          committedLfs: committed?.lfs,
          version: committed,
          uncommitted: this.options.uncommitted,
          signal: this.options.signal,
        });
        if (stable !== await readGitCheckpointInputStamp(this.options.repositoryPath, versionOnly)) {
          // Never journal, upload, or admit a candidate captured across a write.
          await runGit(this.options.repositoryPath, ['update-ref', '-d', checkpoint.checkpointRef, checkpoint.worktreeCommit], { allowMissingRef: true });
          await lfs?.releasePublication?.();
          continue;
        }
        this.options.signal?.throwIfAborted();
        checkpoint.branch = this.options.normalizeBranch?.(checkpoint.branch, committed) ?? checkpoint.branch;
        captured = stable;
        break;
      }
    }
    const held = fresh ? checkpoint.lfs?.heldBack ?? [] : undefined;
    const heldBefore = this.heldHere ??= await gitLfsHeldHere(this.options.repositoryPath);
    const reported = async () => {
      if (held && JSON.stringify(held) !== JSON.stringify(this.heldHere)) this.heldHere = await gitLfsHeldHere(this.options.repositoryPath, held);
    };
    // Files, index, HEAD and branch as in the version this checkout has: only the LFS lists can still say something. A
    // base branch's checkpoint, which the cloud writes from the branch head, carries no LFS listing at all: a capture of
    // the same files lists the objects they point to and changes nothing unless it holds a change back. Compared as
    // listed, every checkout admitted or updated at such a checkpoint published a snapshot of nothing before it could
    // attach.
    if (committed && sameGitState(committed, checkpoint)) {
      if (committed.lfs && checkpoint.lfs) checkpoint = { ...checkpoint, lfs: joinedGitLfs(committed.lfs, checkpoint.lfs, heldBefore) };
      const nothingNew = committed.lfs === undefined ? !checkpoint.lfs?.heldBack.length : sameGitLfsSnapshot(committed.lfs, checkpoint.lfs);
      if (nothingNew || !this.unchangedSnapshots.admit(this.options.repositoryPath)) {
        // A stored snapshot can match what was committed after it (a restore, an applied cloud version) and its ref may
        // be gone already: it is dropped, not replayed, or every later capture would fail on it.
        if (committed.checkpointRef !== checkpoint.checkpointRef) await runGit(this.options.repositoryPath, ['update-ref', '-d', checkpoint.checkpointRef, checkpoint.worktreeCommit], { allowMissingRef: true });
        if (!fresh) { this.unpublished = undefined; await this.options.clearPending(); }
        if (nothingNew) {
          if (captured !== undefined) this.unchanged = { stamp: captured, worktreeCommit: committed.worktreeCommit };
          await reported();
        }
        await (await this.options.lfs?.(checkpoint.checkpointRef))?.releasePublication?.();
        return committed;
      }
    } else this.unchangedSnapshots.changed();
    this.options.signal?.throwIfAborted();
    this.unpublished = { checkpoint, base };
    await this.options.savePending({ checkpoint, base });
    try { await this.options.publish(checkpoint, committed); }
    catch (error) {
      if (fresh && artifactsPublicationRejection(error)) {
        // Publication preflight guarantees these bytes never reached the remote; the next capture tries again.
        // Uncertain publication/commit failures must never take this branch.
        this.unpublished = undefined;
        await this.options.clearPending();
        await (await this.options.lfs?.(checkpoint.checkpointRef))?.releasePublication?.();
      }
      throw error;
    }
    // An aborted stream (e.g. a sync discard reset the checkout meanwhile) must not commit what it published.
    this.options.signal?.throwIfAborted();
    let accepted: GitIntermediateCheckpoint;
    try { accepted = await this.options.commit(checkpoint, base); }
    catch (error) { this.unpublished = undefined; throw error; }
    this.unpublished = undefined;
    await reported();
    await (await this.options.lfs?.(checkpoint.checkpointRef))?.releasePublication?.();
    return accepted;
  }
}
