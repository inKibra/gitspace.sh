import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkoutGit, gitOutput, ownGit } from '@gitspace/supervisor';
import { fillObjectStore, shallowBoundaries } from './object-store.js';

/** `layers`: other commits the checkout needs objects for (a checkpoint's head, index and tracked-worktree commits). */
export type CheckoutSource = { remote: string; ref: string; commit: string; layers?: readonly string[] };
/** Kept in `.git` from the start of a Git acquisition until the checkout is prepared (on its branch, at its workspace's
 * cloud version): a directory still carrying it never became a checkout, holds nothing of anyone's, and is acquired again. */
export const CHECKOUT_ACQUIRING_MARKER = 'gitspace-acquiring';
export type ArtifactFsHost = {
  binary?: string;
  root: string;
  /** Supervisor owns the persistent daemon, its private environment and stop evidence. */
  ensureDaemon(input: { binary: string; args: string[]; env: Record<string, string> }): Promise<void>;
  /** Refreshable credential helper environment, never credentials embedded in a remote. */
  gitEnvironment(): Promise<Record<string, string>>;
};

async function execute(binary: string, args: string[], env: Record<string, string>, signal: AbortSignal): Promise<string> {
  const child = Bun.spawn([binary, ...args], { signal, env: { ...Bun.env, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${binary} ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

/** Folders beside a project's stores that checkouts are put together in. */
const ACQUIRING = 'acquiring-';

function inCheckout(checkout: string, args: string[], env: Record<string, string>, signal: AbortSignal): Promise<string> {
  return gitOutput(checkoutGit(checkout, args, { env }), args, signal);
}

/** How a submodule's fetch says that this workspace has no access to it: the machine's SSH refuses a repository that
 * isn't the workspace's, or its host does. */
const NO_ACCESS = /is not one of this workspace’s repositories|could not read Username|Authentication failed|Permission denied|Repository not found|returned error: 40[134]/iu;

/** Initializes the submodules `.gitmodules` declares. A gitlink it doesn't declare has no URL to fetch, and
 * `git submodule update` fails the whole checkout on it ("No url found for submodule path"): a branch carrying stray
 * `.worktrees/*` gitlinks could not be checked out at all (2026-11-28). Those stay empty directories, and so does a
 * submodule whose repository the workspace has no access to. */
async function initializeSubmodules(checkout: string, environments: (directory: string) => Promise<Record<string, string>[]>, signal: AbortSignal): Promise<void> {
  const gitlinks = (await inCheckout(checkout, ['ls-files', '--stage', '-z'], {}, signal)).split('\0').filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1));
  if (!gitlinks.length) return;
  // It fails where there is no `.gitmodules`.
  const declared = (await inCheckout(checkout, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], {}, signal).catch(() => '')).split('\n').filter(Boolean).map(line => line.slice(line.indexOf(' ') + 1));
  const stray = gitlinks.filter(path => !declared.includes(path));
  if (stray.length) console.warn(JSON.stringify({ event: 'checkout_stray_gitlinks', directory: checkout, paths: stray }));
  const tried = await environments(checkout);
  for (const path of gitlinks.filter(path => declared.includes(path))) {
    let refused: Error | null = null;
    for (const env of tried) {
      try { await inCheckout(checkout, ['submodule', 'update', '--init', '--recursive', '--', path], env, signal); refused = null; break; }
      catch (error) {
        signal.throwIfAborted();
        refused = error instanceof Error ? error : new Error(String(error));
        if (!NO_ACCESS.test(refused.message)) throw refused;
      }
    }
    if (refused) console.warn(JSON.stringify({ event: 'checkout_submodule_refused', directory: checkout, path, error: refused.message.slice(-600) }));
  }
}

export async function artifactFsAvailable(binary: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  try {
    await access(binary, constants.X_OK);
    await access('/dev/fuse', constants.R_OK | constants.W_OK);
    return (await readFile('/proc/filesystems', 'utf8')).includes('fuse');
  } catch { return false; }
}

/** A fixed commit constrains the source, not the writable overlay. Unsupported hosts use Git. */
export async function acquireCheckout(input: {
  name: string;
  directory: string;
  source: CheckoutSource;
  fixed: boolean;
  requiresFiltersOrSubmodules: boolean;
  host: ArtifactFsHost;
  signal: AbortSignal;
  hydrateLfs(directory: string): Promise<void>;
  /** The checkout's origin where it isn't `source.remote`. Set before its submodules, whose addresses may be relative. */
  origin?: string | null;
  /** What fetching its submodules runs with, each tried until one works: they come from their own remotes, not
   * Artifacts. */
  submoduleEnvironments(directory: string): Promise<Record<string, string>[]>;
  /** The project's store of this repository's objects (`objectStorePath`), which a Git-mode checkout borrows from. */
  store: string;
  /** A repository of GitSpace's own on this machine whose objects a new store starts with; null: none. */
  seed: string | null;
  /** Moves a Git-mode checkout, still without its files, from where it was put together to `directory`. */
  place(from: string): Promise<void>;
}): Promise<{ mode: 'artifactfs' | 'git'; directory: string; commit: string }> {
  const command = (binary: string, args: string[], env: Record<string, string>) => execute(binary, args, env, input.signal);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(input.name)) throw new Error('Invalid checkout identity');
  if (!/^[0-9a-f]{40}$/u.test(input.source.commit) || input.source.layers?.some(layer => !/^[0-9a-f]{40}$/u.test(layer))) throw new Error('Checkout requires full source commits');
  if (!/^[0-9a-f]{40}$/u.test(input.source.ref) && (!/^refs\/[A-Za-z0-9._/-]+$/u.test(input.source.ref) || input.source.ref.includes('..'))) throw new Error('Checkout requires a canonical source ref or full commit');
  const remote = new URL(input.source.remote);
  if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Checkout requires a credential-free HTTPS remote');
  input.signal.throwIfAborted();
  const env = await input.host.gitEnvironment();
  if (!input.host.binary || /^[0-9a-f]{40}$/u.test(input.source.ref) || input.requiresFiltersOrSubmodules || !await artifactFsAvailable(input.host.binary)) {
    // An empty repository is put together where only GitSpace works, then moved into place. Its files are written there:
    // what a commit holds is its workspace's to choose, so that git runs inside the workspace.
    const project = dirname(input.store);
    await mkdir(project, { recursive: true, mode: 0o700 });
    const directory = join(await mkdtemp(join(project, ACQUIRING)), 'checkout');
    try {
      // A new workspace's base, HEAD, index and files are often one commit.
      const commits = [...new Set([input.source.commit, ...input.source.layers ?? []])];
      await fillObjectStore({ store: input.store, seed: input.seed, remote: input.source.remote, commits, env, signal: input.signal });
      const own = async (repository: string | null, args: string[]) => gitOutput(ownGit(repository, args), args, input.signal);
      await own(null, ['init', directory]);
      const git = join(directory, '.git');
      await writeFile(join(git, CHECKOUT_ACQUIRING_MARKER), '');
      await writeFile(join(git, 'objects', 'info', 'alternates'), `${join(input.store, 'objects')}\n`);
      const boundaries = await shallowBoundaries(input.store);
      const shallow = commits.filter(commit => boundaries.has(commit));
      if (shallow.length) await writeFile(join(git, 'shallow'), shallow.map(commit => `${commit}\n`).join(''));
      await own(directory, ['config', 'remote.origin.url', input.origin ?? input.source.remote]);
      await own(directory, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      const acquired = await own(directory, ['rev-parse', '--verify', `${input.source.commit}^{commit}`]);
      if (acquired !== input.source.commit) throw new Error('Acquired source differs from assigned commit');
      input.signal.throwIfAborted();
      await input.place(directory);
    } finally { await rm(dirname(directory), { recursive: true, force: true }); }
    const branch = input.source.ref.startsWith('refs/heads/') ? input.source.ref.slice('refs/heads/'.length) : input.source.ref;
    await inCheckout(input.directory, input.fixed || /^[0-9a-f]{40}$/u.test(input.source.ref) ? ['checkout', '--detach', input.source.commit] : ['checkout', '-b', branch, input.source.commit], { GIT_LFS_SKIP_SMUDGE: '1' }, input.signal);
    if (input.requiresFiltersOrSubmodules) await initializeSubmodules(input.directory, input.submoduleEnvironments, input.signal);
    await input.hydrateLfs(input.directory);
    input.signal.throwIfAborted();
    return { mode: 'git', directory: input.directory, commit: input.source.commit };
  }
  const directory = join(input.host.root, input.name);
  if (directory !== input.directory) throw new Error('ArtifactFS checkout must use its registered mount path');
  await command(input.host.binary, ['add-repo', '--name', input.name, '--remote', input.source.remote, '--ref', input.source.ref,
    ...(input.fixed ? ['--require-commit', input.source.commit, '--refresh', 'never'] : []), '--mount-root', input.host.root], env);
  await input.host.ensureDaemon({ binary: input.host.binary, args: ['daemon', '--root', input.host.root], env });
  while (!input.signal.aborted) {
    const status = await command(input.host.binary, ['status', '--name', input.name], env);
    if (/state=failed\b/u.test(status)) throw new Error('ArtifactFS acquisition failed');
    if (/state=mounted\b/u.test(status) && status.includes(`base_commit=${input.source.commit}`) && (!input.fixed || /acquisition=verified\b/u.test(status))) {
      const head = await inCheckout(directory, ['rev-parse', 'HEAD'], {}, input.signal);
      if (head !== input.source.commit) throw new Error('Mounted checkout differs from assigned commit');
      return { mode: 'artifactfs', directory, commit: head };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  input.signal.throwIfAborted();
  throw new Error('Checkout acquisition interrupted');
}
