import { existsSync } from 'node:fs';
import { mkdir, realpath, rename } from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import { RuntimeAttachResultSchema } from '@gitspace/protocol-runtime';
import { ContainedFiles } from '@gitspace/supervisor';
import type { z } from 'zod';
import { checkpointRepositories, type ExecutorJournal, type LocalAttachment } from './journal.js';
import { runSupervisorCommand, type RunExecutorCommand } from './commands.js';
import { acquireCheckout, CHECKOUT_ACQUIRING_MARKER } from './artifactfs.js';
import type { ArtifactFsHost, CheckoutSource } from './artifactfs.js';
import { objectStorePath } from './object-store.js';

export type AttachmentEnrollment = z.infer<typeof RuntimeAttachResultSchema>;
/** Where one of the workspace's repositories is acquired from. */
export type RepositoryPreparation = {
  repoId: string;
  repository: CheckoutSource;
  /** The repository's ArtifactFS host; its `root` is the folder holding the repository's checkout. */
  host: Omit<ArtifactFsHost, 'root'>;
  requiresFiltersOrSubmodules: boolean;
  hydrateLfs(directory: string): Promise<void>;
  submoduleEnvironments(directory: string): Promise<Record<string, string>[]>;
  /** The repository's origin, which the checkout keeps as its own; absent or null: `repository.remote`. */
  origin?: string | null;
  /** This machine's cache of the repository's origin, which a new object store starts from. */
  originCache?: string;
};
export type AttachmentPreparation = {
  enrolled: AttachmentEnrollment;
  source: {
    /** One per repository the cloud sent a source for. */
    repositories: RepositoryPreparation[];
  } | null;
  /** The workspace's standard checkout path: its root folder. */
  canonicalPath: string;
  /** The folder every project's checkouts lie in (`<spacesRoot>/<projectId>/<workspaceId>`), and their object stores. */
  spacesRoot: string;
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
async function unfinishedAcquisition(files: ContainedFiles, rootPath: string, git: (args: string[]) => Promise<{ exitCode: number; output: string }>): Promise<boolean> {
  if (await files.exists(join(rootPath, '.git', CHECKOUT_ACQUIRING_MARKER))) return true;
  if ((await git(['symbolic-ref', '-q', 'HEAD'])).exitCode === 0) return false;
  const branches = await git(['for-each-ref', '--count=1', 'refs/heads']);
  return branches.exitCode === 0 && branches.output.trim() === '';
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
  if (plainRoot) await mkdir(rootPath, { recursive: true, mode: 0o700 });
  const files = new ContainedFiles(rootPath);
  const existing = new Map<string, boolean>();
  for (const { repo, root } of targets) {
    const entry = await files.lstat(root).catch((error: unknown) => { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error; });
    if (entry && !entry.isDirectory()) throw new Error(`The checkout at ${root} is not a folder; move it aside`);
    existing.set(repo.repoId, entry !== null);
  }
  journal.installAttachment(local);
  const acquired = new Set<string>();
  for (const { repo, root } of targets) {
    const git = gitIn(root);
    let exists = existing.get(repo.repoId) === true;
    if (exists && await unfinishedAcquisition(files, root, git)) {
      // An acquisition that failed part way (a submodule, LFS) never became a checkout: acquire it again.
      // What an earlier command left running may still change it: no link is followed out of it.
      await new ContainedFiles(dirname(root)).remove(basename(root));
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
    await acquireCheckout({
      name: basename(root), directory: root, source: source.repository, origin: source.origin, fixed: true, requiresFiltersOrSubmodules: source.requiresFiltersOrSubmodules, host: { ...source.host, root: dirname(root) }, signal: options.signal, hydrateLfs: source.hydrateLfs, submoduleEnvironments: source.submoduleEnvironments,
      store: objectStorePath(options.spacesRoot, attachment.projectId, repo.repoId), seed: source.originCache !== undefined && existsSync(source.originCache) ? source.originCache : null,
      place: from => root === rootPath ? rename(from, root) : files.adopt(from, root),
    });
    const checkout = await git(['checkout', '-B', attachment.checkout.branch]);
    if (checkout.exitCode !== 0) throw new Error(checkout.output);
    acquired.add(repo.repoId);
  }
  await options.prerequisites(local, options.signal, acquired);
  // Only now is each checkout what its workspace holds: until here a failure leaves the marker and the next attach acquires again.
  for (const { repo, root } of targets) if (acquired.has(repo.repoId)) await files.remove(join(root, '.git', CHECKOUT_ACQUIRING_MARKER));
  const ready: LocalAttachment = { ...local, prerequisitesComplete: true, attachment: { ...(journal.attachment(attachment.attachmentId)?.attachment ?? attachment), state: 'ready', updatedAt: new Date().toISOString() } };
  journal.installAttachment(ready);
  return ready;
}
