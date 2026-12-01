import { access, copyFile, link, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { join } from 'node:path';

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

async function execute(binary: string, args: string[], env: Record<string, string>, cwd: string | undefined, signal: AbortSignal, stdin?: string): Promise<string> {
  const child = Bun.spawn([binary, ...args], { cwd, signal, env: { ...Bun.env, ...env }, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${binary} ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

/** Refs a borrowing checkout holds at its donor's tips until its fetch ends. */
const DONOR_REFS = 'refs/gitspace/donor/';

/**
 * Gives a new checkout's `.git` (`gitDirectory`) the objects of another repository on this machine (`donor`, a git
 * directory) as hardlinks, its shallow boundaries, and refs under `DONOR_REFS` at its tips. The fetch that follows
 * offers those tips as held, so the source sends only what the donor lacks. Returns the refs to delete after it.
 * A hardlink, unlike an alternate, outlives the donor's removal and repacking. `git clone --local` links the same way,
 * but ignores `--local` for a shallow donor, and every Git-mode checkout is shallow.
 * Refuses a donor that borrows objects itself (alternates) or lacks some (a partial clone, as an ArtifactFS mount is),
 * and fails on another filesystem (`EXDEV`).
 */
async function borrowObjects(donor: string, gitDirectory: string, git: (args: string[], stdin?: string) => Promise<string>): Promise<string[]> {
  if (existsSync(join(donor, 'objects', 'info', 'alternates'))) throw new Error('The donor borrows its objects');
  if (await git(['--git-dir', donor, 'config', '--get', 'extensions.partialClone']).then(() => true, () => false)) throw new Error('The donor is a partial clone');
  const head = await git(['--git-dir', donor, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => '');
  const tips = [...new Set([head, ...(await git(['--git-dir', donor, 'for-each-ref', '--format=%(objectname)'])).split('\n')].filter(Boolean))];
  if (!tips.length) throw new Error('The donor holds no commits');
  const pack = join(donor, 'objects', 'pack');
  const packs = (await readdir(pack)).filter(name => !name.startsWith('tmp_') && !name.endsWith('.keep'));
  if (packs.some(name => name.endsWith('.promisor'))) throw new Error('The donor is a partial clone');
  for (const name of packs) await link(join(pack, name), join(gitDirectory, 'objects', 'pack', name));
  for (const fanout of (await readdir(join(donor, 'objects'))).filter(name => /^[0-9a-f]{2}$/u.test(name))) {
    await mkdir(join(gitDirectory, 'objects', fanout), { recursive: true });
    for (const name of await readdir(join(donor, 'objects', fanout))) if (!name.startsWith('tmp_')) await link(join(donor, 'objects', fanout, name), join(gitDirectory, 'objects', fanout, name));
  }
  if (await lstat(join(donor, 'shallow')).then(() => true, () => false)) await copyFile(join(donor, 'shallow'), join(gitDirectory, 'shallow'));
  const refs = tips.map((_, index) => `${DONOR_REFS}${index}`);
  // `update-ref` refuses a tip whose object did not arrive (the donor repacked while it was read).
  await git(['update-ref', '--stdin'], tips.map((tip, index) => `create ${refs[index]} ${tip}\n`).join(''));
  return refs;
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
  /** Submodules come from their own remotes (often GitHub over SSH), not Artifacts: they need the machine's origin
   * access, which the Artifacts credential environment does not carry. */
  submoduleEnvironment(directory: string): Promise<Record<string, string>>;
  /** A git directory on this machine whose objects a Git-mode acquisition borrows (`borrowObjects`); null: none. */
  donor: string | null;
}): Promise<{ mode: 'artifactfs' | 'git'; directory: string; commit: string }> {
  const command = (binary: string, args: string[], env: Record<string, string>, cwd?: string, stdin?: string) => execute(binary, args, env, cwd, input.signal, stdin);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(input.name)) throw new Error('Invalid checkout identity');
  if (!/^[0-9a-f]{40}$/u.test(input.source.commit) || input.source.layers?.some(layer => !/^[0-9a-f]{40}$/u.test(layer))) throw new Error('Checkout requires full source commits');
  if (!/^[0-9a-f]{40}$/u.test(input.source.ref) && (!/^refs\/[A-Za-z0-9._/-]+$/u.test(input.source.ref) || input.source.ref.includes('..'))) throw new Error('Checkout requires a canonical source ref or full commit');
  const remote = new URL(input.source.remote);
  if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Checkout requires a credential-free HTTPS remote');
  input.signal.throwIfAborted();
  const env = await input.host.gitEnvironment();
  if (!input.host.binary || /^[0-9a-f]{40}$/u.test(input.source.ref) || input.requiresFiltersOrSubmodules || !await artifactFsAvailable(input.host.binary)) {
    const initialize = async () => {
      await mkdir(input.directory, { recursive: true });
      await command('git', ['init', input.directory], env);
      await writeFile(join(input.directory, '.git', CHECKOUT_ACQUIRING_MARKER), '');
    };
    await initialize();
    let borrowed: string[] = [];
    if (input.donor) {
      const started = Date.now();
      try {
        borrowed = await borrowObjects(input.donor, join(input.directory, '.git'), (args, stdin) => command('git', args, env, input.directory, stdin));
        console.log(JSON.stringify({ event: 'checkout_objects_shared', directory: input.directory, donor: input.donor, ms: Date.now() - started }));
      } catch (error) {
        input.signal.throwIfAborted();
        // The checkout starts again empty and fetches everything, as without a donor.
        console.warn(JSON.stringify({ event: 'checkout_objects_not_shared', directory: input.directory, donor: input.donor, error: error instanceof Error ? error.message : String(error) }));
        await rm(input.directory, { recursive: true, force: true });
        await initialize();
      }
    }
    await command('git', ['config', 'remote.origin.url', input.source.remote], env, input.directory);
    await command('git', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], env, input.directory);
    // Artifacts holds recent history only, and a boundary it never recorded makes a full fetch ask for objects it was
    // never sent (HTTP 500, 2026-10-20). Fetch exactly what the checkout uses, each commit without its history. The
    // assigned commit is fetched by id, not through its ref: the workspace may checkpoint again between the assignment
    // and this fetch, moving the ref past it, and the newer state arrives through sync once the checkout is up.
    await command('git', ['fetch', '--depth', '1', '--update-shallow', '--no-tags', input.source.remote, input.source.commit, ...input.source.layers ?? []], { ...env, GIT_LFS_SKIP_SMUDGE: '1' }, input.directory);
    const acquired = await command('git', ['rev-parse', 'FETCH_HEAD^{commit}'], env, input.directory);
    if (acquired !== input.source.commit) throw new Error('Acquired source differs from assigned commit');
    if (borrowed.length) await command('git', ['update-ref', '--stdin'], env, input.directory, borrowed.map(ref => `delete ${ref}\n`).join(''));
    const branch = input.source.ref.startsWith('refs/heads/') ? input.source.ref.slice('refs/heads/'.length) : input.source.ref;
    await command('git', input.fixed || /^[0-9a-f]{40}$/u.test(input.source.ref) ? ['checkout', '--detach', input.source.commit] : ['checkout', '-b', branch, input.source.commit], { ...env, GIT_LFS_SKIP_SMUDGE: '1' }, input.directory);
    await input.hydrateLfs(input.directory);
    if (input.requiresFiltersOrSubmodules) {
      // Only submodules `.gitmodules` declares are initialized. A gitlink it doesn't declare has no URL to fetch, and
      // `git submodule update` fails the whole checkout on it ("No url found for submodule path"): a branch carrying
      // stray `.worktrees/*` gitlinks could not be checked out at all (2026-11-28). Those stay empty directories.
      const declared = existsSync(join(input.directory, '.gitmodules'))
        ? (await command('git', ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], env, input.directory).catch(() => '')).split('\n').filter(Boolean).map(line => line.slice(line.indexOf(' ') + 1))
        : [];
      const gitlinks = (await command('git', ['ls-files', '--stage', '-z'], env, input.directory)).split('\0').filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1));
      const stray = gitlinks.filter(path => !declared.includes(path));
      if (stray.length) console.warn(JSON.stringify({ event: 'checkout_stray_gitlinks', directory: input.directory, paths: stray }));
      const initialized = gitlinks.filter(path => declared.includes(path));
      if (initialized.length) await command('git', ['submodule', 'update', '--init', '--recursive', '--', ...initialized], await input.submoduleEnvironment(input.directory), input.directory);
    }
    input.signal.throwIfAborted();
    return { mode: 'git', directory: input.directory, commit: acquired };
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
      const head = await command('git', ['rev-parse', 'HEAD'], env, directory);
      if (head !== input.source.commit) throw new Error('Mounted checkout differs from assigned commit');
      return { mode: 'artifactfs', directory, commit: head };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  input.signal.throwIfAborted();
  throw new Error('Checkout acquisition interrupted');
}
