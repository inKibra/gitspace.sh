// Files that wait for a person. A checkout ignores some files, which may hold secrets, so nothing sends them. When a
// version made elsewhere stops ignoring one, the next capture would send it without anybody here having chosen to.
// Such a file waits instead: it is recorded in the checkout's Git folder before the version is written, and every
// capture leaves it out. Two things end the wait: someone adds it to Git by name (`git add -f`), which sends it, or the
// ignore rules ignore it again (specs/checkout-sync.qnt, FIX_IGNORE). No other change of the rules here does. A folder
// ignored whole waits whole, its path ending in `/`; what a version has in it is still sent.
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { checkIgnore, runGit } from './git-command.js';

/** `versionFiles`: what the versions written since have inside the folders that wait. */
const WaitingSchema = z.object({ files: z.string().array(), versionFiles: z.string().array() });
type Waiting = z.infer<typeof WaitingSchema>;

const START = '# GitSpace: files waiting for you, since a version of the workspace made elsewhere stopped ignoring them.';
const END = '# GitSpace: end of the waiting files.';

/** Stands in a listed name for a byte that is not UTF-8. Such a path neither opens the file nor names it to Git. */
const UNREADABLE = '\uFFFD';
/** The ignore patterns matching `path` alone. One with an unreadable byte gets a second, whose `?` matches any byte. */
function patternsOf(path: string): string[] {
  const pattern = `/${path.replace(/[\\*?[\]]/gu, '\\$&').replace(/ $/u, '\\ ')}`;
  return path.includes(UNREADABLE) ? [pattern, pattern.replaceAll(UNREADABLE, '?')] : [pattern];
}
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
  const after = named.length ? `${rest}${rest === '' || rest.endsWith('\n') ? '' : '\n'}${[START, ...named.flatMap(patternsOf), END].join('\n')}\n` : rest;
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
  const fields = await checkIgnore(directory, paths, { ...options, args: ['--verbose', '--non-matching', '--no-index'] });
  const own = new Set(waiting.flatMap(patternsOf)), verdicts = new Map<string, 'ignored' | 'named' | 'open'>();
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [source = '', , pattern = '', path = ''] = fields.slice(index, index + 4);
    verdicts.set(path, pattern.startsWith('!') ? 'named' : pattern === '' || (source.endsWith('info/exclude') && own.has(pattern)) ? 'open' : 'ignored');
  }
  return verdicts;
}

/** Runs `read` in a folder holding only the ignore files of `commit`, for Git to judge paths in by that commit's rules. */
async function byRulesOf<T>(repositoryPath: string, commit: string, signal: AbortSignal | undefined, read: (directory: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), 'gitspace-ignore-'));
  try {
    for (const [path, oid] of await ignoreFilesOf(repositoryPath, commit, signal)) {
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), (await runGit(repositoryPath, ['cat-file', 'blob', oid], { raw: true, signal })).stdout);
    }
    return await read(scratch);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Of what the checkout ignores now, and of `waiting`, what the ignore files of `commit` do not ignore. */
async function exposedBy(repositoryPath: string, commit: string, waiting: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const ignored = (await runGit(repositoryPath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { raw: true, signal })).stdout.split('\0').filter(Boolean);
  // Git also lists a folder it does not ignore whose files it all ignores, and then the files.
  const folders = ignored.filter(path => path.endsWith('/'));
  const whole = new Set(await checkIgnore(repositoryPath, folders, { signal }));
  const paths = [...new Set([...waiting, ...ignored.filter(path => !path.endsWith('/') || whole.has(path))])];
  if (!paths.length) return [];
  const gitDirectory = (await runGit(repositoryPath, ['rev-parse', '--absolute-git-dir'], { signal })).stdout;
  return byRulesOf(repositoryPath, commit, signal, async directory => {
    for (const path of paths) if (path.endsWith('/')) await mkdir(join(directory, path), { recursive: true });
    const verdicts = await judge(directory, paths, waiting, { env: { GIT_DIR: gitDirectory, GIT_WORK_TREE: directory }, signal });
    return paths.filter(path => verdicts.get(path) !== 'ignored');
  });
}

/** Which of `paths` the `.gitignore` files in `directory` ignore. A person's settings (`info/exclude`,
 * `core.excludesFile`) are not asked: they say what one computer keeps to itself, not what the workspace no longer
 * shares. Git would ask them for a folder before it reads the `.gitignore` for a file in it, so it judges with an empty
 * Git folder, which has none; only whether names differ by case is this repository's. */
async function ignoredByRepository(repositoryPath: string, directory: string, paths: readonly string[], signal?: AbortSignal): Promise<string[]> {
  if (!paths.length) return [];
  const ignoreCase = (await runGit(repositoryPath, ['config', '--type=bool', '--get', 'core.ignoreCase'], { allowMissingRef: true, signal })).stdout || 'false';
  const empty = await mkdtemp(join(tmpdir(), 'gitspace-rules-'));
  try {
    await Promise.all(['objects', 'refs'].map(name => mkdir(join(empty, name))));
    await writeFile(join(empty, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(empty, 'config'), `[core]\n\tbare = false\n\texcludesFile = /dev/null\n\tignoreCase = ${ignoreCase}\n`);
    return (await checkIgnore(directory, paths, { args: ['--no-index'], env: { GIT_DIR: empty, GIT_WORK_TREE: directory }, signal })).filter(Boolean);
  } finally { await rm(empty, { recursive: true, force: true }); }
}

/** Of `missing`, which a version has and a capture did not find among what this checkout sends, what nobody deleted: it
 * is still here, and only a setting of this computer hides it. What the repository's own `.gitignore` ignores leaves the
 * version, as something no longer shared. */
export async function hiddenHere(repositoryPath: string, missing: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const here = await present(repositoryPath, missing);
  const left = new Set(await ignoredByRepository(repositoryPath, repositoryPath, here, signal));
  return here.filter(path => !left.has(path));
}

/** The version a checkout holds before an install. */
interface Held { worktreeCommit: string; indexTree: string }
/** How far back the version that took a file out is looked for. */
const VERSIONS_SEARCHED = 1000;

/** Of `gone`, which the version `commit` no longer has, what stays on this disk because nobody deleted it. `ignored`: the
 * version's own `.gitignore` ignores it. `dropped`: a version since `held` stopped sharing it that way, though the last
 * one no longer ignores it. A file standing where the version has something else does not stay. */
export async function staysOnDisk(repositoryPath: string, commit: string, gone: readonly string[], options: { held?: Held; signal?: AbortSignal } = {}): Promise<{ ignored: string[]; dropped: string[] }> {
  const { held, signal } = options, here = await present(repositoryPath, gone);
  if (!here.length) return { ignored: [], dropped: [] };
  const ignored = new Set(await byRulesOf(repositoryPath, commit, signal, directory => ignoredByRepository(repositoryPath, directory, here, signal)));
  const rest = here.filter(path => !ignored.has(path)), dropped = held && rest.length ? await droppedSince(repositoryPath, held, commit, rest, signal) : [];
  if (!ignored.size && !dropped.length) return { ignored: [], dropped };
  const names = new Set(await filesOf(repositoryPath, commit, signal)), folders = new Set<string>();
  for (const name of names) for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) folders.add(name.slice(0, slash));
  const free = (path: string) => {
    if (folders.has(path)) return false;
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) if (names.has(path.slice(0, slash))) return false;
    return true;
  };
  return { ignored: [...ignored].filter(free), dropped: dropped.filter(free) };
}

/** Of `gone`, what left the versions between `held` and `commit` without being deleted: the first version without it, or
 * the snapshot that version was made of, ignored it. A version's first parent is the version before it and, of three or
 * more, its last the snapshot. The commit of a base-branch update has no versions in its history, so nothing there says
 * how a file left: one `held` had in Git's index was the base branch's to delete, any other stays. */
async function droppedSince(repositoryPath: string, held: Held, commit: string, gone: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const versions = new Map<string, string[]>(), left = new Set(gone), dropped: string[] = [];
  for (const line of (await runGit(repositoryPath, ['rev-list', '--first-parent', '--parents', `--max-count=${VERSIONS_SEARCHED}`, commit, '--not', held.worktreeCommit], { signal })).stdout.split('\n')) {
    const [version, ...parents] = line.split(' ');
    if (version && parents.length) versions.set(version, parents);
  }
  const input = [...versions].map(([version, [before]]) => `${version} ${before}\n`).join('');
  const changes = input ? (await runGit(repositoryPath, ['diff-tree', '--stdin', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=D'], { input, raw: true, signal })).stdout.split('\0') : [];
  const takenBy = new Map<string, string[]>();
  let version = '';
  for (const field of changes) {
    if (versions.has(field)) version = field;
    // Newest first: the last version to take a file out is the one that did.
    else if (left.delete(field)) takenBy.set(version, [...takenBy.get(version) ?? [], field]);
  }
  for (const [taker, paths] of takenBy) {
    const parents = versions.get(taker) ?? [], ignored = new Set<string>();
    for (const rules of [taker, ...parents.length > 2 ? parents.slice(-1) : []]) {
      for (const path of await byRulesOf(repositoryPath, rules, signal, directory => ignoredByRepository(repositoryPath, directory, paths, signal))) ignored.add(path);
    }
    dropped.push(...ignored);
  }
  if (left.size) {
    const tracked = new Set(await filesOf(repositoryPath, held.indexTree, signal));
    dropped.push(...[...left].filter(path => !tracked.has(path)));
  }
  return dropped;
}

async function filesOf(repositoryPath: string, commit: string, signal?: AbortSignal): Promise<string[]> {
  return (await runGit(repositoryPath, ['ls-tree', '-r', '-z', '--name-only', commit], { raw: true, signal })).stdout.split('\0').filter(Boolean);
}
/** Whether `name` is one of `waiting` or in one of its folders. */
function isWaiting(name: string, waiting: ReadonlySet<string>): boolean {
  for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
    if (waiting.has(name.slice(0, slash)) || waiting.has(name.slice(0, slash + 1))) return true;
  }
  return waiting.has(name);
}
/** The `names` inside the folders of `waiting`. */
function inFolders(names: readonly string[], waiting: Iterable<string>): string[] {
  const folders = new Set([...waiting].filter(path => path.endsWith('/')));
  return folders.size ? names.filter(name => isWaiting(name, folders)) : [];
}

/** The `paths` that are there, none of them behind a symbolic link: Git refuses to judge one that is. A path that is
 * `UNREADABLE` in a part is there while the folder above that part lists the same name. */
async function present(repositoryPath: string, paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map(async path => {
    const parts = path.split('/').filter(Boolean);
    for (const [depth, part] of parts.entries()) {
      const above = join(repositoryPath, ...parts.slice(0, depth)), standing = await lstat(join(above, part)).catch(() => null);
      if (!standing) return part.includes(UNREADABLE) && (await readdir(above).catch((): string[] => [])).includes(part);
      if (depth < parts.length - 1 && !standing.isDirectory()) return false;
    }
    return true;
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
  const list = async (...args: string[]) => (await runGit(repositoryPath, ['ls-files', '-z', ...args], { raw: true, signal })).stdout.split('\0').filter(Boolean);
  /** What Git does not track in `folders`, asked in parts that fit a command line. */
  const untrackedIn = async (folders: readonly string[], ...args: string[]) => {
    const untracked: string[] = [];
    for (let start = 0; start < folders.length; start += 200) {
      const named = folders.slice(start, start + 200).map(path => path.includes(UNREADABLE) ? `:(glob)${patternsOf(path)[1]?.slice(1)}**` : `:(literal)${path}`);
      untracked.push(...await list('--others', ...args, '--', ...named));
    }
    return untracked;
  };
  // Only a folder the version has files in is listed file by file: one that waits may be very large.
  const inVersion = [...versionFiles], shared: string[] = [], whole: string[] = [], alone: string[] = [];
  for (const path of there) (path.endsWith('/') ? inFolders(inVersion, [path]).length ? shared : whole : alone).push(path);
  const [verdicts, tracked, wholeFiles, sharedFiles] = await Promise.all([
    judge(repositoryPath, there, waiting.files, { signal }), alone.length ? list() : [],
    untrackedIn(whole, '--directory', '--no-empty-directory'), untrackedIn(shared),
  ]);
  // Each folder with something in it that is not in Git, a listed folder counting as in itself.
  const holding = new Set<string>();
  for (const file of [...wholeFiles, ...sharedFiles.filter(path => !versionFiles.has(path))]) {
    for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) holding.add(file.slice(0, slash + 1));
  }
  const over = new Set([...versionFiles, ...tracked]);
  for (const path of there) if (verdicts.get(path) === 'ignored' || (path.endsWith('/') && !holding.has(path))) over.add(path);
  const files = waiting.files.filter(path => !over.has(path));
  if (files.length === waiting.files.length && !own) return;
  await saveWaiting(repositoryPath, files.length ? { files, versionFiles: inFolders([...versionFiles], files) } : null);
}

/**
 * Called before the files of `commits` are written over the checkout's, in that order: what the checkout ignores and one
 * of them does not waits from now on, and so does `also`. `done` follows the last one written, and `undo` a write that
 * failed, after which what the checkout still ignores needs no wait. A process stopped between them leaves the files
 * waiting.
 */
export async function holdExposedFiles(repositoryPath: string, commits: readonly string[], signal?: AbortSignal, also: readonly string[] = []): Promise<{ done(): Promise<void>; undo(): Promise<void> }> {
  const before = await readWaiting(repositoryPath);
  const now = await rulesOnDisk(repositoryPath, signal);
  const exposed = new Set([...before?.files ?? [], ...also]);
  for (const commit of commits) {
    if (rulesOf(await ignoreFilesOf(repositoryPath, commit, signal)) === now) continue;
    for (const path of await exposedBy(repositoryPath, commit, before?.files ?? [], signal)) exposed.add(path);
  }
  if (!exposed.size) return { done: async () => {}, undo: async () => {} };
  // A folder that waits whole is one entry: a rule like `logs/*` has Git list the folder and each file in it.
  const folders = new Set([...exposed].filter(path => path.endsWith('/')));
  const files = [...exposed].filter(path => !isWaiting(path.replace(/\/$/u, ''), folders));
  const names = await Promise.all(commits.map(commit => filesOf(repositoryPath, commit, signal)));
  await saveWaiting(repositoryPath, { files, versionFiles: [...new Set([...(before?.versionFiles ?? []), ...inFolders(names.flat(), files)])] });
  const undo = async () => {
    const waiting = await readWaiting(repositoryPath), waited = new Set(before?.files), extra = new Set(also.filter(path => !waited.has(path)));
    if (waiting && extra.size) {
      const rest = waiting.files.filter(path => !extra.has(path));
      await saveWaiting(repositoryPath, rest.length ? { ...waiting, files: rest } : null);
    }
    await settleWaitingFiles(repositoryPath);
  };
  return { undo, done: () => settleWaitingFiles(repositoryPath, names.at(-1), signal) };
}

/** How many characters of patterns a command line is given: it has a limit, and Git answers the same without them. */
const EXCLUDED_ON_COMMAND_LINE = 100_000;

/** What a listing of the untracked files leaves out and still takes. `holds` says whether a listed path waits. `exclude`,
 * options of `git ls-files --others`, keeps Git from reading waiting folders for nothing; it may name only some.
 * `include`: what the versions have inside a folder that waits. */
export async function waitingListing(repositoryPath: string): Promise<{ exclude: string[]; holds(listed: string): boolean; include: string[] }> {
  const waiting = await readWaiting(repositoryPath), files = new Set(waiting?.files), exclude: string[] = [];
  let length = 0;
  for (const path of [...files].toSorted((left, right) => Number(right.endsWith('/')) - Number(left.endsWith('/')))) {
    for (const pattern of patternsOf(path)) exclude.push(`--exclude=${pattern}`);
    length += path.length;
    if (length > EXCLUDED_ON_COMMAND_LINE) break;
  }
  return { exclude, holds: listed => isWaiting(listed, files), include: waiting?.versionFiles ?? [] };
}

/** The files waiting that are still there. `named`: the repository's rules name it, so a `git add` of everything here
 * takes it, and with that sends it: only an ignore file could prevent it. */
export async function waitingFiles(repositoryPath: string): Promise<{ path: string; named: boolean }[]> {
  const waiting = (await readWaiting(repositoryPath))?.files ?? [], files = await present(repositoryPath, waiting);
  if (!files.length) return [];
  const verdicts = await judge(repositoryPath, files, waiting);
  return files.map(path => ({ path, named: verdicts.get(path) === 'named' }));
}

/** A waiting path as a person reads it: on one line, saying so when its name is not text. */
export function waitingName(path: string): string {
  const line = path.replace(/\p{Cc}/gu, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return path.includes(UNREADABLE) ? `${line} (its name can't be shown whole: it is not UTF-8)` : line;
}
