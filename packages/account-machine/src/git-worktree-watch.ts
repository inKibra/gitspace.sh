import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { GIT_RECORD_LIMIT, gitFolderFile, whenMissing, whenNoFile } from './checkout-files.js';
import { coalesced } from './coalesced.js';
import { checkoutGitCommand, commandSandbox, ContainedFiles, type ContainedWatcher } from '@gitspace/supervisor';
import { hardenedGitEnvironment } from './git-hardening.js';
import { forEachConcurrent } from './release-objects.js';

export type GitWorktreeClock = { schedule(milliseconds: number, action: () => void): () => void };
export const gitWorktreeClock: GitWorktreeClock = {
  schedule(milliseconds, action) { const timer = setTimeout(action, milliseconds); return () => clearTimeout(timer); },
};
export type GitWorktreeEvents = (root: string, changed: (path: string) => Promise<void>, failed: (error: Error) => void) => () => void;
/** One watch over the whole checkout: macOS reports a folder tree as one stream, whatever it holds, and follows no link
 * in it. No workspace can change where the checkout itself is. */
const recursiveWorktreeEvents: GitWorktreeEvents = (root, changed, failed) => {
  const watcher = watch(root, { recursive: true }, (_event, filename) => { void changed(filename?.toString().replaceAll('\\', '/') ?? '').catch(failed); });
  watcher.on('error', failed);
  return () => watcher.close();
};
export function gitWorktreeDelay(clock: GitWorktreeClock, milliseconds: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const abort = () => { cancel(); signal?.removeEventListener('abort', abort); reject(signal?.reason); };
  const cancel = clock.schedule(milliseconds, () => { signal?.removeEventListener('abort', abort); resolve(); });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return promise;
}

async function watchGit(root: string, args: string[], input?: string): Promise<string> {
  const command = await checkoutGitCommand(root, args, hardenedGitEnvironment(Bun.env));
  const child = Bun.spawn(command.argv, {
    cwd: root, env: command.env, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe',
  });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0 && !(code === 1 && (args[0] === 'config' || args[0] === 'check-ignore'))) throw new Error(`git ${args[0]}: ${error.trim()}`);
  return output;
}

/** Under a `.git` folder, the folders of Git's objects, LFS files, logs and refs other than branch heads: many (objects
 *  alone has 256), and nothing written there starts a sync (`GIT_STATE`). */
const GIT_BULK = /(?:^|\/)\.git\/(?:.+\/)?(?:objects|lfs|logs|refs\/(?:remotes|tags|gitspace))$/u;

/**
 * Linux watches each folder on its own (inotify), so one recursive `fs.watch` of a checkout held a watch for every
 * folder in it, `node_modules`, build output and Git's objects included: Desktop held 751,731 of the 1,048,576 its user
 * may, and a checkout whose watch then failed stopped noticing edits (2026-11-02). This watches only the folders where
 * Git sees a change: none Git lists as ignored (`--directory` names a folder only when nothing in it is tracked), and
 * none of Git's bulk folders (`GIT_BULK`). A
 * folder that appears is watched; an ignore file's change (`.gitignore`, `.git/info/exclude`, `.git/config`) asks Git
 * again and lets go of what it now ignores. A folder only a global excludes file stops ignoring is watched from the next
 * look. A folder is watched where it is, never through a link that took its name: names from outside the checkout are
 * nobody's to hear.
 */
export const linuxWorktreeEvents: GitWorktreeEvents = (root, changed, failed) => {
  const files = new ContainedFiles(root);
  const watchers = new Map<string, ContainedWatcher>();
  let closed = false;
  let ignored = new Set<string>();
  const skipped = (path: string) => GIT_BULK.test(path) || ignored.has(path);
  const fail = (error: unknown) => failed(error instanceof Error ? error : new Error(String(error)));
  const drop = (path: string) => {
    for (const [watched, watcher] of watchers) if (watched === path || watched.startsWith(`${path}/`)) { watcher.close(); watchers.delete(watched); }
  };
  /** Watches `path` and answers the folders in it. */
  const enter = async (path: string): Promise<string[]> => {
    if (closed || skipped(path)) return [];
    if (!watchers.has(path)) {
      // Gone, or a link by now: its parent's event says so.
      const watcher = await files.watch(path, (_event, name) => { if (name) void event(path ? `${path}/${name}` : name); }).catch(whenNoFile);
      if (!watcher) return [];
      if (closed || watchers.has(path)) watcher.close();
      else {
        watcher.on('error', fail);
        watchers.set(path, watcher);
      }
    }
    const entries = await files.list(path).catch(() => null);
    // Gone since: what stands there next is watched anew.
    if (!entries) drop(path);
    return entries?.flatMap(entry => entry.isDirectory() ? [path ? `${path}/${entry.name}` : entry.name] : []) ?? [];
  };
  /** Watches each folder of `level` and each one under it that is not skipped. */
  const walk = async (level: readonly string[]): Promise<void> => {
    while (level.length) {
      const below: string[] = [];
      await forEachConcurrent(level, 16, async folder => { below.push(...await enter(folder)); });
      level = below;
    }
  };
  const look = coalesced(async () => {
    const others = await watchGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
    if (closed) return;
    ignored = new Set(others.split('\0').filter(path => path.endsWith('/')).map(path => path.slice(0, -1)));
    for (const path of [...watchers.keys()]) if (watchers.has(path) && skipped(path)) drop(path);
    await walk(['']);
  });
  /** Names reported since the last look at what stands there: a burst of events for one costs one look. */
  const arrived = new Set<string>();
  const follow = coalesced(async () => {
    const names = [...arrived], folders: string[] = [];
    arrived.clear();
    await forEachConcurrent(names, 16, async name => {
      const stat = await files.lstat(name).catch(() => null);
      if (stat?.isDirectory()) folders.push(name);
      else if (!stat) drop(name);
    });
    await walk(folders);
  });
  const event = async (name: string) => {
    if (closed) return;
    void changed(name).catch(fail);
    try {
      if (name === '.gitignore' || name.endsWith('/.gitignore') || name === '.git/info/exclude' || name === '.git/config') { await look(); return; }
      arrived.add(name);
      await follow();
    } catch (error) { fail(error); }
  };
  void look().catch(fail);
  return () => { closed = true; for (const watcher of watchers.values()) watcher.close(); watchers.clear(); };
};

export const gitWorktreeEvents: GitWorktreeEvents = process.platform === 'linux' ? linuxWorktreeEvents : recursiveWorktreeEvents;

/** Under `.git/`, what a checkpoint records besides the index: where HEAD points and the branch heads (a submodule's
 * too). Everything else there is Git's or GitSpace's own work (objects, LFS temporary files, logs, fetched refs, GitSpace
 * records) and starts no sync; a denylist kept missing new ones, `.git/lfs/tmp` last (2026-11-02). */
const GIT_STATE = /^\.git\/(?:modules\/.+\/)?(?:HEAD|packed-refs|refs\/heads\/.+)(?<!\.lock)$/u;

/** Git is the authority for untracked inclusion, both here and during capture.
 * Cache exact paths only: an ignored directory can still contain tracked files.
 * Metadata polling covers external/global config and excludes files, including
 * replacement or a newly configured path outside the recursive worktree watch.
 */
export async function watchGitWorktree(options: {
  root: string;
  clock: GitWorktreeClock;
  events: GitWorktreeEvents;
  /** `worktree`: a file in the checkout changed (a person's or tool's edit). `git`: only Git's own metadata or ignore
   * configuration did, which git commands (`git status` refreshing the index) also change. */
  changed(cause: 'worktree' | 'git'): void;
  failed(error: Error): void;
}): Promise<{ close(): void }> {
  const cache = new Map<string, boolean>();
  let generation = 0;
  let closed = false;
  let pollCancel: (() => void) | undefined;
  // The index and this checkout's exclude file stay where they are; the excludes file moves only with configuration, so
  // it is looked up again when `.git/config` changes and once a minute for global configuration, which nothing watches.
  // The 5 s poll then only reads files: it ran three `git` processes per checkout (2026-11-02).
  const [info, index] = await Promise.all([gitFolderFile(options.root, 'info/exclude'), gitFolderFile(options.root, 'index')]);
  /** `own`: the checkout's configuration names it, which its workspace can write. */
  const excludesFile = async (): Promise<{ path: string; own: boolean }> => {
    const configured = await watchGit(options.root, ['config', '--show-scope', '--path', '--get', 'core.excludesFile']);
    if (configured === '') return { path: join(Bun.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore'), own: false };
    const [scope = '', ...path] = configured.replace(/\n$/, '').split('\t');
    return { path: path.join('\t'), own: (scope === 'local' || scope === 'worktree') && commandSandbox()?.holds(options.root) === true };
  };
  let excludes = await excludesFile();
  const checkout = new ContainedFiles(options.root);
  /** The excludes file's content. One a workspace names is read only in its checkout: Git, inside the boundary, reads one
   * it names elsewhere, and its edits are seen with the checkout's next change. */
  const excluded = async (): Promise<string | null> => {
    if (excludes.path === '') return null;
    const path = resolve(options.root, excludes.path);
    return excludes.own ? checkout.readText(path, GIT_RECORD_LIMIT).catch(whenNoFile) : readFile(path, 'utf8').catch(whenMissing);
  };
  const metadata = async () => {
    // Only compared, never judged by: a link says nothing here, and Git alone decides what is ignored.
    const [rules, own, stats] = await Promise.all([excluded(), info.files.readText(info.path, GIT_RECORD_LIMIT).catch(whenNoFile), index.files.lstatAll([index.path])]);
    const stat = stats.get(index.path);
    return JSON.stringify([excludes.path, rules, own, stat && [stat.ino.toString(), stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString()]]);
  };
  let previousMetadata = await metadata();
  const invalidate = () => { generation++; cache.clear(); };
  /** Starts a `git` sync when Git's index or ignore configuration changed since the last look; true when it did. With
   *  `configuration`, the excludes file is looked up again first. */
  const refresh = async (configuration: boolean) => {
    if (configuration) excludes = await excludesFile();
    const next = await metadata();
    if (closed || next === previousMetadata) return false;
    previousMetadata = next;
    invalidate();
    options.changed('git');
    return true;
  };
  let polls = 0;
  const poll = () => {
    pollCancel = options.clock.schedule(5000, () => {
      void refresh(++polls % 12 === 0).catch(error => options.failed(error instanceof Error ? error : new Error(String(error))))
        .finally(() => { if (!closed) poll(); });
    });
  };
  const pending = new Set<string>();
  let processing: Promise<void> | undefined;
  const classify = async () => {
    while (pending.size > 0 && !closed) {
      const paths = [...pending];
      pending.clear();
      const version = generation;
      const unknown = paths.filter(path => !cache.has(path));
      let relevant = paths.some(path => cache.get(path) === false);
      if (unknown.length) {
        const ignored = new Set((await watchGit(options.root, ['check-ignore', '-z', '--stdin'], `${unknown.join('\0')}\0`)).split('\0').filter(Boolean));
        if (closed) return;
        if (version !== generation) { for (const path of paths) pending.add(path); continue; }
        relevant ||= unknown.some(path => !ignored.has(path));
        // Bound memory without changing this batch's inclusion decisions.
        if (cache.size + unknown.length > 4096) cache.clear();
        for (const path of unknown.slice(-4096)) cache.set(path, ignored.has(path));
      }
      if (relevant) options.changed('worktree');
    }
  };
  // What under `.git/` starts syncs, at most once a minute: an editor's `git status` rewrites the index, for one.
  let gitLogged = 0;
  const gitEvent = (name: string) => {
    if (Date.now() - gitLogged < 60_000) return;
    gitLogged = Date.now();
    console.info(JSON.stringify({ event: 'worktree_git_event', root: options.root, name }));
  };
  const stopEvents = options.events(options.root, async name => {
    if (closed) return;
    if (!name || name === '.git' || name === '.git/index' || name === '.git/config' || name === '.git/info/exclude' || name === '.gitignore' || name.endsWith('/.gitignore')) {
      invalidate();
      // Refresh the external ignore baseline now, so subsequent external edits
      // are compared to this config, not to a stale path from watcher startup.
      // macOS reports `.git/index` changed when nothing in it did, for git commands that only read it (capture's own
      // among them, so each capture started the next): only a real change, which `refresh` compares, starts a sync.
      if (await refresh(!name || name === '.git' || name === '.git/config')) gitEvent(name);
      if (!closed && name.endsWith('.gitignore')) options.changed('worktree');
      return;
    }
    if (name.startsWith('.git/')) {
      if (GIT_STATE.test(name)) { gitEvent(name); options.changed('git'); }
      return;
    }
    pending.add(name);
    do {
      if (!processing) {
        // One microtask batches the filenames from a native event burst.
        processing = Promise.resolve().then(classify).finally(() => { processing = undefined; });
      }
      await processing;
    } while (pending.has(name) && !closed);
  }, options.failed);
  poll();
  return { close() { closed = true; pollCancel?.(); stopEvents(); pending.clear(); cache.clear(); } };
}
