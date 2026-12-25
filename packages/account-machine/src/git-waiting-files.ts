// Files that wait for a person. A checkout ignores some files, which may hold secrets, so nothing sends them. When a
// version made elsewhere stops ignoring one, the next capture would send it without anybody here having chosen to.
// Such a file waits instead: it is recorded in the checkout's Git folder before the version is written, and every
// capture leaves it out. Two things end the wait: someone adds it to Git by name (`git add -f`), which sends it, or the
// ignore rules ignore it again (specs/checkout-sync.qnt, FIX_IGNORE). No other change of the rules here does. A folder
// ignored whole waits whole, its path ending in `/`; what a version has in it is still sent.
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { runGit } from './git-command.js';

/** `versionFiles`: what the versions written since have inside the folders that wait. */
const WaitingSchema = z.object({ files: z.string().array(), versionFiles: z.string().array() });
type Waiting = z.infer<typeof WaitingSchema>;

const START = '# GitSpace: files waiting for you, since a version of the workspace made elsewhere stopped ignoring them.';
const END = '# GitSpace: end of the waiting files.';

/** An ignore pattern matching `path` alone. */
const patternOf = (path: string) => `/${path.replace(/[\\*?[\]]/gu, '\\$&').replace(/ $/u, '\\ ')}`;
/** A file of the checkout's Git folder. Only a linked worktree, whose `.git` is a file, needs Git to say where it is. */
const gitPath = async (repositoryPath: string, name: string) => (await lstat(join(repositoryPath, '.git')).catch(absent))?.isFile()
  ? resolve(repositoryPath, (await runGit(repositoryPath, ['rev-parse', '--git-path', name])).stdout)
  : join(repositoryPath, '.git', name);
const absent = (error: unknown) => {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
  throw error;
};

async function readWaiting(repositoryPath: string): Promise<Waiting | null> {
  const stored = await readFile(await gitPath(repositoryPath, 'gitspace-waiting-files.json'), 'utf8').catch(absent);
  return stored === null ? null : WaitingSchema.parse(JSON.parse(stored));
}

/** Records what waits, or nothing, and has Git ignore it here, so a `git add` of everything leaves it unless a rule of the
 * repository names it (`!name`). */
async function saveWaiting(repositoryPath: string, waiting: Waiting | null): Promise<void> {
  const path = await gitPath(repositoryPath, 'gitspace-waiting-files.json');
  if (waiting) {
    await writeFile(`${path}.new`, JSON.stringify(waiting));
    await rename(`${path}.new`, path);
  }
  const exclude = await gitPath(repositoryPath, 'info/exclude');
  const before = await readFile(exclude, 'utf8').catch(absent) ?? '';
  const start = before.indexOf(START), end = before.indexOf(END);
  const rest = start === -1 || end === -1 ? before : before.slice(0, start) + before.slice(end + END.length + 1);
  const named = waiting?.files.filter(file => !file.includes('\n')) ?? [];
  const after = named.length ? `${rest}${rest === '' || rest.endsWith('\n') ? '' : '\n'}${[START, ...named.map(patternOf), END].join('\n')}\n` : rest;
  if (after !== before) {
    await mkdir(dirname(exclude), { recursive: true });
    await writeFile(`${exclude}.new`, after);
    await rename(`${exclude}.new`, exclude);
  }
  if (!waiting) await rm(path, { force: true });
}

/** The `.gitignore` files of a commit, by path. */
async function ignoreFilesOf(repositoryPath: string, commit: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const record of (await runGit(repositoryPath, ['ls-tree', '-r', '-z', commit], { raw: true, signal })).stdout.split('\0')) {
    const [entry = '', path = ''] = record.split('\t'), [mode, , oid] = entry.split(' ');
    if (oid && mode !== '120000' && /(?:^|\/)\.gitignore$/u.test(path)) files.set(path, oid);
  }
  return files;
}
const rulesOf = (files: ReadonlyMap<string, string>) => [...files].map(([path, oid]) => `${oid} ${path}`).sort().join('\n');

/** The `.gitignore` files on disk, as `rulesOf` writes a commit's. */
async function rulesOnDisk(repositoryPath: string, signal?: AbortSignal): Promise<string> {
  const listed = (await runGit(repositoryPath, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/.gitignore'], { raw: true, signal })).stdout.split('\0').filter(Boolean);
  const files = new Map<string, string>();
  for (const path of new Set(listed)) {
    if (!(await lstat(join(repositoryPath, path)).catch(() => null))?.isFile()) continue;
    files.set(path, (await runGit(repositoryPath, ['hash-object', '--', path], { signal })).stdout);
  }
  return rulesOf(files);
}

/** What the ignore rules Git reads in `directory` say of each path: whether one of the repository's or the person's
 * ignores it, or one names it (`!name`). The wait's own lines in `info/exclude`, for the files of `waiting`, are not a
 * rule of either; that file counts after every ignore file. */
async function judge(directory: string, paths: readonly string[], waiting: readonly string[], options: { env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Map<string, 'ignored' | 'named' | 'open'>> {
  const fields = (await runGit(directory, ['check-ignore', '-z', '--verbose', '--non-matching', '--no-index', '--stdin'], { ...options, input: paths.map(path => `${path}\0`).join(''), raw: true, allowMissingRef: true })).stdout.split('\0');
  const own = new Set(waiting.map(patternOf)), verdicts = new Map<string, 'ignored' | 'named' | 'open'>();
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [source = '', , pattern = '', path = ''] = fields.slice(index, index + 4);
    verdicts.set(path, pattern.startsWith('!') ? 'named' : pattern === '' || (source.endsWith('info/exclude') && own.has(pattern)) ? 'open' : 'ignored');
  }
  return verdicts;
}

/** Of what the checkout ignores now, and of `waiting`, what the ignore files of `commit` do not ignore. */
async function exposedBy(repositoryPath: string, commit: string, waiting: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const ignored = (await runGit(repositoryPath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { raw: true, signal })).stdout.split('\0').filter(Boolean);
  // Git also lists a folder it does not ignore whose files it all ignores, and then the files.
  const folders = ignored.filter(path => path.endsWith('/'));
  const whole = new Set(folders.length ? (await runGit(repositoryPath, ['check-ignore', '-z', '--stdin'], { input: folders.map(path => `${path}\0`).join(''), raw: true, allowMissingRef: true, signal })).stdout.split('\0') : []);
  const paths = [...new Set([...waiting, ...ignored.filter(path => !path.endsWith('/') || whole.has(path))])];
  if (!paths.length) return [];
  const gitDirectory = (await runGit(repositoryPath, ['rev-parse', '--absolute-git-dir'], { signal })).stdout;
  // A folder holding only that commit's ignore files, for Git to judge the paths in.
  const scratch = await mkdtemp(join(tmpdir(), 'gitspace-ignore-'));
  try {
    for (const [path, oid] of await ignoreFilesOf(repositoryPath, commit, signal)) {
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), (await runGit(repositoryPath, ['cat-file', 'blob', oid], { raw: true, signal })).stdout);
    }
    for (const path of paths) if (path.endsWith('/')) await mkdir(join(scratch, path), { recursive: true });
    const verdicts = await judge(scratch, paths, waiting, { env: { GIT_DIR: gitDirectory, GIT_WORK_TREE: scratch }, signal });
    return paths.filter(path => verdicts.get(path) !== 'ignored');
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function filesOf(repositoryPath: string, commit: string, signal?: AbortSignal): Promise<string[]> {
  return (await runGit(repositoryPath, ['ls-tree', '-r', '-z', '--name-only', commit], { raw: true, signal })).stdout.split('\0').filter(Boolean);
}
/** The `names` inside the folders of `waiting`. */
function inFolders(names: readonly string[], waiting: Iterable<string>): string[] {
  const folders = [...waiting].filter(path => path.endsWith('/'));
  return folders.length ? names.filter(name => folders.some(folder => name.startsWith(folder))) : [];
}

/** The `paths` that are there, none of them behind a symbolic link: Git refuses to judge one that is. */
async function present(repositoryPath: string, paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map(async path => {
    const above = path.split('/').slice(0, -1);
    for (let depth = 1; depth <= above.length; depth++) if (!(await lstat(join(repositoryPath, ...above.slice(0, depth))).catch(() => null))?.isDirectory()) return false;
    return lstat(join(repositoryPath, path)).then(() => true, () => false);
  }));
  return paths.filter((_, index) => found[index]);
}

/** Ends the wait of each file that needs none: one ignored again, one added to Git here, and one the version last written
 * has (`own`, its files, when a version was). A folder waits while a file in it does. One that is gone still waits, in
 * case it returns. */
export async function settleWaitingFiles(repositoryPath: string, own?: readonly string[], signal?: AbortSignal): Promise<void> {
  const waiting = await readWaiting(repositoryPath);
  if (!waiting) return;
  const versionFiles = new Set(own ?? waiting.versionFiles), there = await present(repositoryPath, waiting.files);
  const list = async (paths: readonly string[], ...args: string[]) => paths.length
    ? (await runGit(repositoryPath, ['ls-files', '-z', ...args, '--', ...paths.map(path => `:(literal)${path}`)], { raw: true, signal })).stdout.split('\0').filter(Boolean) : [];
  // Only a folder the version has files in is listed file by file: one that waits may be very large.
  const shared: string[] = [], whole: string[] = [];
  for (const path of there) if (path.endsWith('/')) (inFolders([...versionFiles], [path]).length ? shared : whole).push(path);
  const [verdicts, tracked, wholeFiles, sharedFiles] = await Promise.all([
    judge(repositoryPath, there, waiting.files, { signal }), list(there.filter(path => !path.endsWith('/'))),
    list(whole, '--others', '--directory', '--no-empty-directory'), list(shared, '--others'),
  ]);
  const untracked = [...wholeFiles, ...sharedFiles.filter(path => !versionFiles.has(path))];
  const over = new Set([...versionFiles, ...tracked]);
  for (const path of there) if (verdicts.get(path) === 'ignored' || (path.endsWith('/') && !untracked.some(file => file.startsWith(path)))) over.add(path);
  const files = waiting.files.filter(path => !over.has(path));
  if (files.length === waiting.files.length && !own) return;
  await saveWaiting(repositoryPath, files.length ? { files, versionFiles: inFolders([...versionFiles], files) } : null);
}

/**
 * Called before the files of `commits` are written over the checkout's, in that order: what the checkout ignores and one
 * of them does not waits from now on. `done` follows the last one written, and `undo` a write that failed, after which
 * what the checkout still ignores needs no wait. A process stopped between them leaves the files waiting.
 */
export async function holdExposedFiles(repositoryPath: string, commits: readonly string[], signal?: AbortSignal): Promise<{ done(): Promise<void>; undo(): Promise<void> }> {
  const before = await readWaiting(repositoryPath);
  const now = await rulesOnDisk(repositoryPath, signal);
  const files = new Set(before?.files);
  for (const commit of commits) {
    if (rulesOf(await ignoreFilesOf(repositoryPath, commit, signal)) === now) continue;
    for (const path of await exposedBy(repositoryPath, commit, before?.files ?? [], signal)) files.add(path);
  }
  if (!files.size) return { done: async () => {}, undo: async () => {} };
  const names = await Promise.all(commits.map(commit => filesOf(repositoryPath, commit, signal)));
  await saveWaiting(repositoryPath, { files: [...files], versionFiles: [...new Set([...(before?.versionFiles ?? []), ...inFolders(names.flat(), files)])] });
  return { undo: () => settleWaitingFiles(repositoryPath), done: () => settleWaitingFiles(repositoryPath, names.at(-1), signal) };
}

/** What a listing of the untracked files leaves out and still takes: `exclude`, options of `git ls-files --others` that
 * leave the waiting files out, over any rule; `include`, what the versions have inside a folder that waits. */
export async function waitingListing(repositoryPath: string): Promise<{ exclude: string[]; include: string[] }> {
  const waiting = await readWaiting(repositoryPath);
  return { exclude: waiting?.files.map(path => `--exclude=${patternOf(path)}`) ?? [], include: waiting?.versionFiles ?? [] };
}

/** The files waiting that are still there. `named`: the repository's rules name it, so a `git add` of everything here
 * takes it, and with that sends it: only an ignore file could prevent it. */
export async function waitingFiles(repositoryPath: string): Promise<{ path: string; named: boolean }[]> {
  const waiting = (await readWaiting(repositoryPath))?.files ?? [], files = await present(repositoryPath, waiting);
  if (!files.length) return [];
  const verdicts = await judge(repositoryPath, files, waiting);
  return files.map(path => ({ path, named: verdicts.get(path) === 'named' }));
}
