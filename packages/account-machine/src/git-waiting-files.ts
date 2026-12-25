// Files that wait for a person. A checkout ignores some files, which may hold secrets, so nothing sends them. When a
// version made elsewhere stops ignoring one, the next capture would send it without anybody here having chosen to.
// Such a file waits instead: it is recorded in the checkout's Git folder before the version is written, every capture
// leaves it out, and an edit of the ignore rules made in this checkout ends the wait (specs/checkout-sync.qnt,
// FIX_IGNORE). A folder ignored whole waits whole, its path ending in `/`; what a version has in it is still sent.
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { runGit } from './git-command.js';

/** `rules`: every state of the ignore files that a version, not a person, gave the checkout since the files wait.
 * `versionFiles`: what those versions have inside the folders that wait. */
const WaitingSchema = z.object({ files: z.string().array(), rules: z.string().array(), versionFiles: z.string().array() });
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
    const fields = (await runGit(scratch, ['check-ignore', '-z', '--verbose', '--non-matching', '--no-index', '--stdin'], {
      env: { GIT_DIR: gitDirectory, GIT_WORK_TREE: scratch }, input: paths.map(path => `${path}\0`).join(''), raw: true, allowMissingRef: true, signal,
    })).stdout.split('\0');
    const own = new Set(waiting.map(patternOf)), exposed: string[] = [];
    for (let index = 0; index + 3 < fields.length; index += 4) {
      const [source = '', , pattern = '', path = ''] = fields.slice(index, index + 4);
      // Only the wait itself ignores it: `info/exclude` counts after every ignore file.
      if (pattern === '' || pattern.startsWith('!') || (source.endsWith('info/exclude') && own.has(pattern))) exposed.push(path);
    }
    return exposed;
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

/**
 * Called before the files of `commits` are written over the checkout's, in that order: what the checkout ignores and one
 * of them does not waits from now on. `done` follows the last one written, and `undo` a write that failed: it ends the
 * wait only when the ignore files are as they were. A process stopped between them leaves the files waiting.
 */
export async function holdExposedFiles(repositoryPath: string, commits: readonly string[], signal?: AbortSignal): Promise<{ done(): Promise<void>; undo(): Promise<void> }> {
  const before = await readWaiting(repositoryPath);
  const now = await rulesOnDisk(repositoryPath, signal);
  const versions = await Promise.all(commits.map(async commit => ({ commit, rules: rulesOf(await ignoreFilesOf(repositoryPath, commit, signal)) })));
  const files = new Set(before?.files);
  for (const { commit, rules } of versions) if (rules !== now) for (const path of await exposedBy(repositoryPath, commit, before?.files ?? [], signal)) files.add(path);
  if (!files.size) return { done: async () => {}, undo: async () => {} };
  const names = (await Promise.all(commits.map(commit => filesOf(repositoryPath, commit, signal)))).flat();
  await saveWaiting(repositoryPath, {
    files: [...files],
    rules: [...new Set([...(before?.rules ?? [now]), ...versions.map(version => version.rules)])],
    versionFiles: [...new Set([...(before?.versionFiles ?? []), ...inFolders(names, files)])],
  });
  return {
    async undo() { if (await rulesOnDisk(repositoryPath) === now) await saveWaiting(repositoryPath, before); },
    async done() {
      const last = versions.at(-1);
      if (!last) return;
      // What the version has is its own now, and what its rules ignore again needs no wait.
      const own = await filesOf(repositoryPath, last.commit, signal), tracked = new Set(own);
      const left = (last.rules === now ? [...files] : await exposedBy(repositoryPath, last.commit, [...files], signal)).filter(path => files.has(path) && !tracked.has(path));
      await saveWaiting(repositoryPath, left.length ? { files: left, rules: [last.rules], versionFiles: inFolders(own, left) } : null);
    },
  };
}

/** Ends the wait when the ignore files here are not as a version left them: a person or a command changed them. */
export async function releaseWaitingFiles(repositoryPath: string, signal?: AbortSignal): Promise<void> {
  const waiting = await readWaiting(repositoryPath);
  if (waiting && !waiting.rules.includes(await rulesOnDisk(repositoryPath, signal))) await saveWaiting(repositoryPath, null);
}

/** What a listing of the untracked files leaves out and still takes: `exclude`, options of `git ls-files --others` that
 * leave the waiting files out, over any rule; `include`, what the versions have inside a folder that waits. */
export async function waitingListing(repositoryPath: string): Promise<{ exclude: string[]; include: string[] }> {
  const waiting = await readWaiting(repositoryPath);
  return { exclude: waiting?.files.map(path => `--exclude=${patternOf(path)}`) ?? [], include: waiting?.versionFiles ?? [] };
}

/** The files waiting that are still there and that nobody has added to Git. */
export async function waitingFiles(repositoryPath: string): Promise<string[]> {
  const files = (await readWaiting(repositoryPath))?.files ?? [];
  if (!files.length) return [];
  const tracked = new Set((await runGit(repositoryPath, ['ls-files', '-z', '--', ...files.map(path => `:(literal)${path}`)], { raw: true })).stdout.split('\0'));
  const standing = await Promise.all(files.map(path => lstat(join(repositoryPath, path)).then(() => !tracked.has(path), () => false)));
  return files.filter((_, index) => standing[index]);
}
