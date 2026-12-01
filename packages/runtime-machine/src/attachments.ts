import { mkdir, realpath, lstat, rm } from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import { RuntimeAttachResultSchema } from '@gitspace/protocol-runtime';
import { checkoutRootOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import type { z } from 'zod';
import { checkpointRepositories, type ExecutorJournal, type LocalAttachment } from './journal.js';
import { runSupervisorCommand, type RunExecutorCommand } from './commands.js';
import { acquireCheckout, CHECKOUT_ACQUIRING_MARKER } from './artifactfs.js';
import type { ArtifactFsHost, CheckoutSource } from './artifactfs.js';

export type AttachmentEnrollment = z.infer<typeof RuntimeAttachResultSchema>;
/** Where one of the workspace's repositories is acquired from. */
export type RepositoryPreparation = {
  repoId: string;
  repository: CheckoutSource;
  /** The repository's ArtifactFS host; its `root` is the folder holding the repository's checkout. */
  host: Omit<ArtifactFsHost, 'root'>;
  requiresFiltersOrSubmodules: boolean;
  hydrateLfs(directory: string): Promise<void>;
  submoduleEnvironment(directory: string): Promise<Record<string, string>>;
};
export type AttachmentPreparation = {
  enrolled: AttachmentEnrollment;
  source: {
    /** One per repository the cloud sent a source for. */
    repositories: RepositoryPreparation[];
    /** This machine's cache of the project's origin (the `origin` repository), the last donor `findObjectDonor` picks. */
    originCache?: string;
  } | null;
  /** The workspace's standard checkout path: its root folder. */
  canonicalPath: string;
  /** The workspace's repositories from its assignment; absent means the default. Each is checked out at its folder
   * (`checkoutRootOf`); with several, or one not at `.`, the workspace root is a plain folder. */
  repositories?: LocalAttachment['repositories'];
  deadlineAt: string;
  signal: AbortSignal;
  /** `acquired`: the repositories (by id) whose checkouts this preparation created (new ones, or ones an unfinished
   * acquisition left), so they hold only their sources. */
  prerequisites: (local: LocalAttachment, signal: AbortSignal, acquired: ReadonlySet<string>) => Promise<void>;
};

/** A Git checkout whose acquisition did not finish: it still carries the marker, or (left by a version without the
 * marker) its HEAD is detached and it has no branch at all, which a finished checkout always has. */
async function unfinishedAcquisition(rootPath: string, git: (args: string[]) => Promise<{ exitCode: number; output: string }>): Promise<boolean> {
  if (await lstat(join(rootPath, '.git', CHECKOUT_ACQUIRING_MARKER)).then(() => true, () => false)) return true;
  if ((await git(['symbolic-ref', '-q', 'HEAD'])).exitCode === 0) return false;
  const branches = await git(['for-each-ref', '--count=1', 'refs/heads']);
  return branches.exitCode === 0 && branches.output.trim() === '';
}

/**
 * The git directory on this machine a new checkout of `local`'s repository `repoId` borrows objects from: the
 * repository's checkout in the project's base workspace (workspace id = project id; it holds the base branch), else in
 * another live workspace of the project, else the origin cache (`originCache`, only for `origin`). Only a finished
 * checkout lends: neither `local`'s own directory nor one still carrying the acquiring marker. Null: none.
 */
export async function findObjectDonor(journal: ExecutorJournal, local: LocalAttachment, repoId: string, originCache?: string): Promise<string | null> {
  const { projectId } = local.attachment;
  const baseWorkspace: string = projectId;
  const candidates = journal.attachments()
    .filter(other => other.attachment.projectId === projectId && other.prerequisitesComplete && other.rootPath !== local.rootPath
      && (other.attachment.workspaceId === baseWorkspace || other.attachment.state !== 'detached'))
    .toSorted((left, right) => Number(right.attachment.workspaceId === baseWorkspace) - Number(left.attachment.workspaceId === baseWorkspace))
    .flatMap(other => {
      const list = workspaceRepositories(other);
      return list.some(repo => repo.repoId === repoId) ? [join(checkoutRootOf(list, other.rootPath, repoId), '.git')] : [];
    });
  if (originCache !== undefined && repoId === 'origin') candidates.push(originCache);
  for (const candidate of candidates) {
    if (!(await lstat(candidate).catch(() => null))?.isDirectory()) continue;
    if (await lstat(join(candidate, CHECKOUT_ACQUIRING_MARKER)).then(() => true, () => false)) continue;
    return candidate;
  }
  return null;
}

/** Whether `path` exists; it must be a physical directory, reached through no symlink. */
async function physicalDirectory(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(path) !== path) throw new Error('Checkout must be a physical directory');
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Each workspace has one checkout at its standard path, each of its repositories at its folder there. A repository's
 * checkout left by an earlier attachment is reused when it is on the workspace branch; a missing one is acquired alone. */
export async function prepareMachineAttachment(journal: ExecutorJournal, options: AttachmentPreparation, runCommand: RunExecutorCommand = runSupervisorCommand): Promise<LocalAttachment> {
  const { attachment, executionSecret } = RuntimeAttachResultSchema.parse(options.enrolled);
  const rootPath = resolve(options.canonicalPath);
  let sequence = 0;
  const gitIn = (cwd: string) => (args: string[]) => runCommand({ application: 'git', args, cwd, attemptId: `attach-${attachment.attachmentId}-${attachment.generation}`, sequence: sequence++, deadlineAt: options.deadlineAt, signal: options.signal });
  await mkdir(dirname(rootPath), { recursive: true, mode: 0o700 });
  if (await realpath(dirname(rootPath)) !== dirname(rootPath)) throw new Error('Checkout parent must not contain symlinks');
  const local: LocalAttachment = { attachment: { ...attachment, state: 'attaching' }, rootPath, executionSecret, prerequisitesComplete: false, repositories: options.repositories };
  const targets = checkpointRepositories(local);
  // A workspace whose first repository is at `.` is that repository's checkout; any other's root is a plain folder.
  const plainRoot = targets[0]?.root !== rootPath;
  if (plainRoot) {
    await physicalDirectory(rootPath);
    await mkdir(rootPath, { recursive: true, mode: 0o700 });
  }
  const existing = new Map<string, boolean>();
  for (const { repo, root } of targets) {
    if (plainRoot) {
      await mkdir(dirname(root), { recursive: true, mode: 0o700 });
      if (await realpath(dirname(root)) !== dirname(root)) throw new Error('Checkout parent must not contain symlinks');
    }
    existing.set(repo.repoId, await physicalDirectory(root));
  }
  journal.installAttachment(local);
  const acquired = new Set<string>();
  for (const { repo, root } of targets) {
    const git = gitIn(root);
    let exists = existing.get(repo.repoId) === true;
    if (exists && await unfinishedAcquisition(root, git)) {
      // An acquisition that failed part way (a submodule, LFS) never became a checkout: acquire it again.
      await rm(root, { recursive: true, force: true });
      exists = false;
    }
    if (exists) {
      const head = await git(['symbolic-ref', '-q', '--short', 'HEAD']);
      if (head.exitCode !== 0 || head.output.trim() !== attachment.checkout.branch) throw new Error(`The checkout at ${root} is not on the workspace branch ${attachment.checkout.branch}${head.exitCode !== 0 ? ' (its HEAD is detached)' : ''}; switch it back or move it aside`);
      continue;
    }
    if (!options.source) throw new Error('The cloud did not send a source for this workspace checkout');
    const source = options.source.repositories.find(entry => entry.repoId === repo.repoId);
    if (!source) throw new Error(`The cloud did not send a source for repository ${repo.repoId} of this workspace checkout`);
    await acquireCheckout({ name: basename(root), directory: root, source: source.repository, fixed: true, requiresFiltersOrSubmodules: source.requiresFiltersOrSubmodules, host: { ...source.host, root: dirname(root) }, signal: options.signal, hydrateLfs: source.hydrateLfs, submoduleEnvironment: source.submoduleEnvironment,
      donor: await findObjectDonor(journal, local, repo.repoId, options.source.originCache) });
    const checkout = await git(['checkout', '-B', attachment.checkout.branch]);
    if (checkout.exitCode !== 0) throw new Error(checkout.output);
    acquired.add(repo.repoId);
  }
  await options.prerequisites(local, options.signal, acquired);
  // Only now is each checkout what its workspace holds: until here a failure leaves the marker and the next attach acquires again.
  for (const { repo, root } of targets) if (acquired.has(repo.repoId)) await rm(join(root, '.git', CHECKOUT_ACQUIRING_MARKER), { force: true });
  const ready: LocalAttachment = { ...local, prerequisitesComplete: true, attachment: { ...(journal.attachment(attachment.attachmentId)?.attachment ?? attachment), state: 'ready', updatedAt: new Date().toISOString() } };
  journal.installAttachment(ready);
  return ready;
}
