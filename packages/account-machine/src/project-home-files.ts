// The folders of project homes (`project-home.ts`): copying one, moving a finished copy into a workspace's home folder,
// and making what a run left fit for other places. In a folder a workspace can write it follows no link.
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { constants, chmod, lstat, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { ContainedFiles } from '@gitspace/supervisor';
import { whenMissing } from './checkout-files.js';

/** Runs one of the system's own programs on GitSpace's folders. */
async function run(argv: string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const child = Bun.spawn(argv, { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', signal });
  const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  signal?.throwIfAborted();
  if (code !== 0) throw new Error(`${argv[0]} failed (${code}): ${errors.trim().split('\n').slice(-2).join(' ').slice(-400)}`);
}

/** Whether files copied from the folder `from` into the folder `to` can share their contents until one is changed
 * (FICLONE on Linux, clonefile on macOS): it clones one, since a disk's name doesn't say. */
export function clonesFiles(from: string, to: string): boolean {
  const source = mkdtempSync(join(from, '.clone-')), target = mkdtempSync(join(to, '.clone-'));
  try {
    writeFileSync(join(source, 'file'), 'x'.repeat(8_192));
    try { copyFileSync(join(source, 'file'), join(target, 'file'), constants.COPYFILE_FICLONE_FORCE); return true; }
    catch { return false; }
  } finally { for (const folder of [source, target]) rmSync(folder, { recursive: true, force: true }); }
}

/** The system's `cp` that copies what is in the folder `from` into the empty folder `to`: contents, modes, times, links as
 * links. `clone`: whether every file must share its contents with its original, or does where it can (Linux). */
export function copyCommand(from: string, to: string, clone: 'always' | 'auto'): string[] {
  return ['cp', ...process.platform === 'darwin' ? [clone === 'always' ? '-cpR' : '-pR'] : ['-a', `--reflink=${clone}`], `${from}/.`, to];
}

/** Copies the folder `from`, which only GitSpace changes, to `to`, which doesn't exist. A copy that fails or is stopped
 * leaves nothing. */
export async function copyFolder(from: string, to: string, clone: boolean, signal?: AbortSignal): Promise<void> {
  await mkdir(to, { mode: 0o700 });
  try { await run(copyCommand(from, to, clone ? 'always' : 'auto'), signal); }
  catch (error) { await removeOwn(to).catch(() => undefined); throw error; }
}

/** Has the disk hold everything written to `folder`: what a power cut leaves of a copy isn't one. */
export async function flushFolder(folder: string): Promise<void> {
  await run(process.platform === 'darwin' ? ['sync'] : ['sync', '-f', folder]);
}

/** Deletes `folder` with everything in it, following no link: a program that used it may still change what is there. */
export function removeFolder(folder: string): Promise<void> { return new ContainedFiles(dirname(folder)).remove(basename(folder)); }

/** Deletes `folder`, which only GitSpace changes: ten times as fast, and nothing waits long for a home of many files.
 * One with folders that their tool made read-only takes the other way. */
export async function removeOwn(folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true }).catch(() => removeFolder(folder));
}

const busy = (error: unknown): boolean => error instanceof Error && 'code' in error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOTDIR' || error.code === 'EISDIR');

/** Moves everything in `from`, a folder only GitSpace changes, into the workspace's home folder `home`, on the same disk,
 * leaving `from` gone. What the home folder already has at a path stays, except that folders on both sides are joined;
 * no link in it is followed. Run again after it was cut short, it moves the rest. */
export async function moveInto(from: string, home: string): Promise<void> {
  const files = new ContainedFiles(home);
  const move = async (folder: string): Promise<void> => {
    for (const name of await readdir(join(from, folder)).catch(whenMissing) ?? []) {
      const path = join(folder, name), source = join(from, path);
      const ours = await lstat(source);
      let theirs = await files.lstat(path).catch(whenMissing);
      if (theirs === null) {
        // Moving a folder writes its `..`, which a read-only one refuses.
        const locked = ours.isDirectory() && !(ours.mode & 0o200);
        if (locked) await chmod(source, ours.mode | 0o200);
        try { await files.adopt(source, path); if (locked) await files.chmod(path, ours.mode & 0o7777); continue; }
        // Something was made there meanwhile: GitSpace's git on the checkout has the home folder prepared.
        catch (error) { if (!busy(error)) throw error; theirs = await files.lstat(path); }
      }
      if (ours.isDirectory() && theirs.isDirectory()) await move(path);
    }
  };
  await move('');
  await removeOwn(from);
}

export interface SharedFiles { readonly files: number; readonly bytes: number }

/** Makes `folder`, a private copy of the home folder a run left at `home`, fit to stand in other places, and says what
 * it holds. Removed: git's settings, which name the run's own files, and sockets and pipes. Links into `home` become
 * relative, so they lead into each copy. */
export async function makeShareable(folder: string, home: string): Promise<SharedFiles> {
  const counted = new Set<number>();
  let files = 0, bytes = 0;
  await rm(join(folder, '.gitconfig'), { force: true });
  const visit = async (directory: string): Promise<void> => {
    const { mode } = await lstat(directory);
    // Changing something in a folder its tool made read-only needs it writable meanwhile.
    if ((mode & 0o700) !== 0o700) await chmod(directory, mode | 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), shown = relative(folder, path);
      if (entry.isDirectory()) { await visit(path); continue; }
      if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        if (target === home || target.startsWith(`${home}/`)) {
          await rm(path);
          await symlink(relative(dirname(shown) === '.' ? '/' : join('/', dirname(shown)), join('/', relative(home, target))) || '.', path);
        }
        continue;
      }
      if (!entry.isFile()) { await rm(path); continue; }
      const info = await lstat(path);
      files += 1;
      if (info.nlink > 1 && counted.has(info.ino)) continue;
      counted.add(info.ino);
      bytes += info.blocks * 512;
    }
    if ((mode & 0o700) !== 0o700) await chmod(directory, mode & 0o7777);
  };
  await mkdir(folder, { recursive: true });
  await visit(folder);
  return { files, bytes };
}
