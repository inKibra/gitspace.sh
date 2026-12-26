// GitSpace's own file work in folders a workspace can write: its checkout, its `.git`, its temporary folder. GitSpace runs
// outside the workspace's boundary, so a name there may lead anywhere by the time it is opened. Everything here starts
// at the area's root and opens one folder at a time from the folder already open, never following a link: what is read,
// written, moved or removed lies in the area, whatever the workspace changes meanwhile.
import { dlopen, FFIType, ptr, type Pointer } from 'bun:ffi';
import { randomUUID } from 'node:crypto';
import { constants, watch, type BigIntStats, type Dirent, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rename, rmdir, symlink, unlink, type FileHandle } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { commandSandbox } from './command-sandbox.js';
import { watchPinned, type ContainedWatcher, type WatchListener } from './inotify.js';

/** Refused: the path leaves its area, or a link stands on the way. */
export class ContainedPathError extends Error {
  constructor(message: string) { super(message); this.name = 'ContainedPathError'; }
}

export type ContainedContent = string | Uint8Array | AsyncIterable<Uint8Array>;

/** Opens a location alone, which needs no right to read what is there (Linux). */
const LOCATION = 0o10000000 /* O_PATH */;
const FOLDER = constants.O_DIRECTORY | (process.platform === 'linux' ? LOCATION : constants.O_RDONLY);

/** A path that names the open folder itself, whatever its name leads to now. */
async function pinned(folder: FileHandle): Promise<string> {
  if (process.platform === 'linux') return `/proc/self/fd/${folder.fd}`;
  const { dev, ino } = await folder.stat({ bigint: true });
  return `/.vol/${dev}/${ino}`;
}

/** Opens `at`, which names `shown`, and refuses a link there. */
async function openHere(at: string, shown: string, flags: number, mode?: number): Promise<FileHandle> {
  try { return await open(at, flags | constants.O_NOFOLLOW, mode); }
  catch (error) {
    // Systems differ in how they refuse one.
    if ((await lstat(at).catch(() => null))?.isSymbolicLink()) throw new ContainedPathError(`${shown} is a link, which GitSpace does not follow in a workspace`);
    throw error;
  }
}

const missing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';
/** Nothing stands there, or what is on the way is no folder of the area. */
const absent = (error: unknown): boolean => error instanceof ContainedPathError || missing(error) || (error instanceof Error && 'code' in error && error.code === 'ENOTDIR');

/** A system error with the path that was asked for in place of the pinned one. */
function named(error: unknown, asked: string): unknown {
  if (!(error instanceof Error && 'code' in error && 'path' in error && typeof error.path === 'string' && /^\/(?:proc\/self\/fd|\.vol)\//u.test(error.path))) return error;
  return Object.assign(new Error(`${error.message.split(',')[0]}, '${asked}'`), { code: error.code, path: asked });
}

/** renameat2(2) with `RENAME_NOREPLACE`, renamex_np(2) with `RENAME_EXCL`: 0 once moved. */
type MoveToNew = (from: Pointer, to: Pointer) => number;
let move: MoveToNew | undefined;
function openMove(): MoveToNew {
  if (process.platform === 'linux') {
    const { renameat2 } = dlopen('libc.so.6', { renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } }).symbols;
    return (from, to) => renameat2(-100 /* AT_FDCWD */, from, -100, to, 1);
  }
  const { renamex_np } = dlopen('/usr/lib/libSystem.B.dylib', { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } }).symbols;
  return (from, to) => renamex_np(from, to, 4);
}
/** Moves `from` to `to` without replacing what is there: a plain rename takes the place of a file, and of an empty
 * folder something may be about to write in. */
async function moveToNew(from: string, to: string): Promise<void> {
  move ??= openMove();
  if (move(ptr(Buffer.from(`${from}\0`)), ptr(Buffer.from(`${to}\0`))) === 0) return;
  if (await lstat(to).then(() => true, () => false)) throw Object.assign(new Error(`EEXIST: file already exists, rename '${from}' -> '${to}'`), { code: 'EEXIST', path: to });
  // Fails for the same reason, in Node's words, or moves it on a disk that knows no such request.
  await rename(from, to);
}

/** The files under `root`. Paths are relative to it, or absolute inside it. A missing file fails as `node:fs` does. */
export class ContainedFiles {
  /** Where the walk starts, and the folders from there to the area's root. */
  private readonly base: string;
  private readonly from: readonly string[];

  constructor(readonly root: string) {
    // A repository's folder lies in a checkout the workspace can write, so its own name is walked too.
    const checkout = commandSandbox()?.checkoutRoot(root) ?? root;
    this.base = checkout;
    this.from = relative(checkout, root).split('/').filter(Boolean);
  }

  private segments(path: string): string[] {
    const from = relative(this.root, resolve(this.root, path));
    if (from === '..' || from.startsWith('../') || isAbsolute(from) || path.includes('\0')) throw new ContainedPathError(`${path} leads outside ${this.root}`);
    return from.split('/').filter(Boolean);
  }

  /** Runs `use` with a pinned path of the folder `folders` names, made with its parents where `make`. */
  private async inFolder<T>(folders: readonly string[], make: boolean, use: (folder: string) => Promise<T>, asked = join(this.root, ...folders)): Promise<T> {
    try {
      const folder = await this.walk(folders, make);
      try { return await use(await pinned(folder)); } finally { await folder.close(); }
    } catch (error) { throw named(error, asked); }
  }

  private async walk(folders: readonly string[], make: boolean): Promise<FileHandle> {
    let folder = await openHere(this.base, this.base, FOLDER);
    let shown = this.base;
    for (const name of [...this.from, ...folders]) {
      const outer = folder;
      try {
        const at = `${await pinned(outer)}/${name}`;
        shown = join(shown, name);
        folder = await openHere(at, shown, FOLDER).catch(async (error: unknown) => {
          if (!make || !missing(error)) throw error;
          await mkdir(at).catch((failed: unknown) => { if (!(failed instanceof Error && 'code' in failed && failed.code === 'EEXIST')) throw failed; });
          return openHere(at, shown, FOLDER);
        });
      } finally { await outer.close(); }
    }
    return folder;
  }

  /** Runs `use` with a path of `path` whose folder is pinned. Its last part may itself be a link. */
  private at<T>(path: string, make: boolean, use: (pinnedPath: string) => Promise<T>): Promise<T> {
    const segments = this.segments(path);
    const name = segments.pop();
    if (name === undefined) throw new ContainedPathError(`${path || '.'} is the area itself`);
    return this.inFolder(segments, make, folder => use(`${folder}/${name}`), path);
  }

  /** Where `path` leads through links that stay inside, relative to the root. The part that does not exist yet stays as
   * written. For paths a person or agent names, which may be links of the checkout's own. A link is judged by what it
   * says: nothing outside is looked at, so the answer doesn't tell whether anything is there. */
  async resolve(path: string): Promise<string> {
    const outside = () => new ContainedPathError(`${path} leads outside ${this.root}`);
    let rest = this.segments(path);
    const found: string[] = [];
    for (let links = 0; rest.length;) {
      const [name = '', ...after] = rest;
      rest = after;
      if (name === '..') { if (found.pop() === undefined) throw outside(); continue; }
      const here = [...found, name].join('/');
      const entry = await this.lstat(here).catch((error: unknown) => { if (missing(error)) return null; throw error; });
      if (!entry?.isSymbolicLink()) { found.push(name); continue; }
      if (++links > 40) throw new ContainedPathError(`${path} is a link that leads back to itself`);
      const target = await this.at(here, false, at => readlink(at));
      if (!isAbsolute(target)) { rest = [...target.split('/').filter(part => part !== '' && part !== '.'), ...rest]; continue; }
      const from = [this.root, await realpath(this.root)].map(root => relative(root, resolve(target))).find(from => from !== '..' && !from.startsWith('../') && !isAbsolute(from));
      if (from === undefined) throw outside();
      found.length = 0;
      rest = [...from.split('/').filter(Boolean), ...rest];
    }
    return found.join('/');
  }

  /** Opens a regular file. */
  open(path: string, flags: number = constants.O_RDONLY, mode = 0o666): Promise<FileHandle> {
    return this.at(path, (flags & constants.O_CREAT) !== 0, async at => {
      // A FIFO would hold the open until somebody writes to it.
      const file = await openHere(at, path, flags | constants.O_NONBLOCK, mode);
      if ((await file.stat()).isFile()) return file;
      await file.close();
      throw new ContainedPathError(`${path} is not a file`);
    });
  }

  /** The file's bytes; refuses one over `limit`. */
  async read(path: string, limit = Number.POSITIVE_INFINITY): Promise<Buffer> {
    const file = await this.open(path);
    try {
      if ((await file.stat()).size > limit) throw new ContainedPathError(`${path} is larger than ${limit} bytes`);
      return await file.readFile();
    } finally { await file.close(); }
  }
  async readText(path: string, limit?: number): Promise<string> { return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await this.read(path, limit)); }

  /** Makes the file whole or not at all, replacing what stands there, a link itself included. It keeps the replaced
   * file's mode unless `mode` is given. `exclusive`: fails when something stands there. `durable`: on disk before this
   * returns. */
  write(path: string, content: ContainedContent, options: { mode?: number; exclusive?: boolean; durable?: boolean } = {}): Promise<void> {
    return this.at(path, true, async at => {
      const before = await lstat(at).catch((error: unknown) => { if (missing(error)) return null; throw error; });
      if (before && options.exclusive) throw Object.assign(new Error(`EEXIST: ${path} already exists`), { code: 'EEXIST' });
      const partial = `${at.slice(0, at.lastIndexOf('/'))}/.gitspace-${randomUUID()}`;
      const file = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, options.mode ?? 0o666);
      try {
        try {
          if (typeof content === 'string' || content instanceof Uint8Array) await file.writeFile(content);
          else for await (const chunk of content) await file.appendFile(chunk);
          const mode = options.mode ?? (before?.isFile() ? before.mode & 0o777 : undefined);
          if (mode !== undefined) await file.chmod(mode);
          if (options.durable) await file.sync();
        } finally { await file.close(); }
        await rename(partial, at);
        if (!options.durable) return;
        const folder = await open(at.slice(0, at.lastIndexOf('/')), constants.O_RDONLY | constants.O_DIRECTORY);
        try { await folder.sync(); } finally { await folder.close(); }
      } catch (error) { await unlink(partial).catch(() => undefined); throw error; }
    });
  }

  lstat(path: string): Promise<Stats> { return this.segments(path).length ? this.at(path, false, at => lstat(at)) : this.inFolder([], false, folder => lstat(`${folder}/.`)); }

  /** `lstat` of many paths, each folder opened once. Null: nothing stands there, or a link or file is on the way. */
  async lstatAll(paths: Iterable<string>): Promise<Map<string, BigIntStats | null>> {
    const found = new Map<string, BigIntStats | null>();
    const folders = new Map<string, { segments: string[]; entries: { path: string; name: string }[] }>();
    for (const path of paths) {
      const segments = this.segments(path);
      const name = segments.pop();
      if (name === undefined) throw new ContainedPathError(`${path || '.'} is the area itself`);
      const key = segments.join('/');
      const folder = folders.get(key) ?? { segments, entries: [] };
      folder.entries.push({ path, name });
      folders.set(key, folder);
      found.set(path, null);
    }
    const waiting = [...folders.values()];
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let next = waiting.pop(); next; next = waiting.pop()) {
        const { segments, entries } = next;
        await this.inFolder(segments, false, async folder => {
          for (let from = 0; from < entries.length; from += 64) await Promise.all(entries.slice(from, from + 64).map(async ({ path, name }) => {
            found.set(path, await lstat(`${folder}/${name}`, { bigint: true }).catch((error: unknown) => { if (absent(error)) return null; throw error; }));
          }));
        }).catch((error: unknown) => { if (!absent(error)) throw error; });
      }
    }));
    return found;
  }

  /** Whether something, a link included, stands at `path`. A folder on the way that is missing, a file or a link: no. */
  async exists(path: string): Promise<boolean> {
    return this.lstat(path).then(() => true, (error: unknown) => { if (absent(error)) return false; throw error; });
  }

  list(path = '.'): Promise<Dirent[]> { return this.inFolder(this.segments(path), false, folder => readdir(folder, { withFileTypes: true })); }

  /** Makes the folder with its parents. */
  makeFolder(path: string): Promise<void> { return this.inFolder(this.segments(path), true, async () => undefined); }

  /** Makes a new folder named `prefix` and a random part, only the machine's user can open, and returns its path. */
  async makeTemporaryFolder(prefix: string): Promise<string> {
    const name = `${prefix}${randomUUID()}`;
    await this.at(name, false, at => mkdir(at, { mode: 0o700 }));
    return name;
  }

  rename(from: string, to: string): Promise<void> { return this.at(to, true, target => this.at(from, false, source => rename(source, target))); }

  /** The text of the link at `path`. */
  readLink(path: string): Promise<string> { return this.at(path, false, at => readlink(at)); }
  /** Makes a link at `path`, where nothing stands. */
  makeLink(path: string, target: string): Promise<void> { return this.at(path, true, at => symlink(target, at)); }

  /** Watches the file or folder at `path` (not the folders in it), whatever its name leads to later. On macOS Bun adds
   * the watch by the name it finds the file or folder has: a link that takes the name in that moment is followed there. */
  watch(path: string, listener: WatchListener): Promise<ContainedWatcher> {
    return this.location(path, async (at, stats) => {
      if (!stats.isFile() && !stats.isDirectory()) throw new ContainedPathError(`${path} is neither a file nor a folder`);
      return process.platform === 'linux' ? watchPinned(at, listener) : watch(at, listener);
    });
  }

  /** Connects to the Unix socket at `path`. */
  connect(path: string): Promise<Socket> {
    return this.location(path, async (at, stats) => {
      if (!stats.isSocket()) throw new ContainedPathError(`${path} is not a socket`);
      const { promise, resolve: connected, reject } = Promise.withResolvers<Socket>();
      const socket = connect(at);
      socket.once('connect', () => { socket.off('error', reject); connected(socket); });
      socket.once('error', reject);
      return promise;
    });
  }

  /** Runs `use` with a path that names what stands at `path` itself, whatever takes its name later. */
  private location<T>(path: string, use: (at: string, stats: Stats) => Promise<T>): Promise<T> {
    if (!this.segments(path).length) return this.inFolder([], false, async folder => use(folder, await lstat(`${folder}/.`)));
    return this.at(path, false, async at => {
      if (process.platform !== 'linux') {
        const stats = await lstat(at);
        if (stats.isSymbolicLink()) throw new ContainedPathError(`${path} is a link, which GitSpace does not follow in a workspace`);
        return use(`/.vol/${stats.dev}/${stats.ino}`, stats);
      }
      const held = await openHere(at, path, LOCATION);
      try { return await use(`/proc/self/fd/${held.fd}`, await held.stat()); } finally { await held.close(); }
    });
  }

  /** Moves what stands at `from`, a path no workspace can change, to `to` in the area. Fails with `EEXIST` where
   * something stands already. */
  adopt(from: string, to: string): Promise<void> { return this.at(to, true, target => moveToNew(from, target)); }

  /** Sets the mode of a regular file or a folder. */
  chmod(path: string, mode: number): Promise<void> {
    return this.location(path, async (at, stats) => {
      if (!stats.isFile() && !stats.isDirectory()) throw new ContainedPathError(`${path} is neither a file nor a folder`);
      await chmod(at, mode);
    });
  }

  /** Removes a file, a link or a folder with everything in it. What is absent already is no failure. */
  async remove(path: string): Promise<void> {
    await this.at(path, false, removeAt).catch((error: unknown) => { if (!missing(error)) throw error; });
  }
  /** Removes an empty folder. */
  removeFolder(path: string): Promise<void> { return this.at(path, false, at => rmdir(at)); }
}

async function removeAt(at: string): Promise<void> {
  if (!(await lstat(at)).isDirectory()) { await unlink(at); return; }
  const folder = await openHere(at, at, FOLDER);
  try {
    const inside = await pinned(folder);
    // What is in a folder its tool made read-only can't be deleted until it is writable.
    if (((await folder.stat()).mode & 0o700) !== 0o700) await chmod(inside, 0o700);
    const names = await readdir(inside);
    for (const name of names) await removeAt(`${inside}/${name}`).catch((error: unknown) => { if (!missing(error)) throw error; });
  } finally { await folder.close(); }
  await rmdir(at);
}
