// Low-IOPS checkout & workspace temp folder garbage collection for GitSpace machines:
//   1. `killPathsProcesses`: Linux /proc scan (cwd + cmdline) -> SIGTERM -> grace -> SIGKILL.
//   2. `moveToTrash`: atomic rename() into a trash folder of GitSpace's own (<1 ms, zero unlink IOPS on hot path).
//   3. `trickleRemoveTree` / `createTrashReaper`: bottom-up batched unlink with pause + loadavg gate so
//      deleting a 150k-file `node_modules` never starves active workspace turns.
import { lstat, mkdir, readdir, readFile, readlink, rename, statfs } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { isOwnFolder } from '@gitspace/runtime-machine';
import { ContainedFiles } from '@gitspace/supervisor';
import { whenMissing, whenNoFile } from './checkout-files.js';

/** The names `moveToTrash` gives: only these are ever deleted from a trash folder. */
const TRASHED = /^\d{13}-[A-Za-z0-9._-]{1,64}-[0-9a-f]{8}$/u;

export interface DiskCheckoutCandidate {
  projectId: string;
  workspaceId: string;
  rootPath: string;
}

/** Discover `<spacesRoot>/<projectId>/<workspaceId>` directories on disk (catches checkouts orphaned from the journal). */
export async function discoverDiskCheckouts(spacesRoot: string): Promise<DiskCheckoutCandidate[]> {
  const found: DiskCheckoutCandidate[] = [];
  const projects = await readdir(spacesRoot, { withFileTypes: true }).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory() || project.name.startsWith('.')) continue;
    const projectDir = join(spacesRoot, project.name);
    const workspaces = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const workspace of workspaces) {
      if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue;
      found.push({
        projectId: project.name,
        workspaceId: workspace.name,
        rootPath: join(projectDir, workspace.name),
      });
    }
  }
  return found;
}

const matchesAnyRoot = (value: string, roots: readonly string[]): boolean =>
  roots.some((root) => value === root || value.startsWith(`${root}/`));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Find and terminate processes whose cwd or cmdline references any of `roots` (Linux `/proc` scan).
 * Skips `process.pid` and `process.ppid`. Sends SIGTERM, waits up to `graceMs`, then SIGKILLs survivors.
 */
export async function killPathsProcesses(
  roots: readonly string[],
  options?: { graceMs?: number; platform?: NodeJS.Platform; procRoot?: string; signal?: AbortSignal },
): Promise<number[]> {
  const normalized = roots.map((r) => r.replace(/\/+$/u, '')).filter(Boolean);
  if (!normalized.length) return [];
  if ((options?.platform ?? process.platform) !== 'linux') return [];
  const procRoot = options?.procRoot ?? '/proc';
  const graceMs = options?.graceMs ?? 2_000;
  const entries = await readdir(procRoot).catch(() => []);
  const targets: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) continue;
    const dir = join(procRoot, entry);
    const cwd = await readlink(join(dir, 'cwd')).catch(() => '');
    let matched = cwd !== '' && matchesAnyRoot(cwd.replace(/ \(deleted\)$/u, ''), normalized);
    if (!matched) {
      const cmdline = await readFile(join(dir, 'cmdline'), 'utf8').catch(() => '');
      if (cmdline) {
        const args = cmdline.split('\0');
        matched = args.some((arg) => normalized.some((root) => arg === root || arg.includes(`${root}/`)));
      }
    }
    if (matched) targets.push(pid);
  }
  if (!targets.length) return [];
  for (const pid of targets) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone or EPERM */ }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && !options?.signal?.aborted) {
    if (targets.every((pid) => !isAlive(pid))) return targets;
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const pid of targets) {
    if (!isAlive(pid)) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone or EPERM */ }
  }
  return targets;
}

/**
 * Atomically move `source` into the first of `trashRoots` on its own volume, as `<timestamp>-<label>-<rand>`.
 * Returns the moved path, `null` when `source` did not exist, or `'cross-device'` when none is on its volume.
 */
export async function moveToTrash(source: string, trashRoots: readonly string[], label: string): Promise<string | 'cross-device' | null> {
  try {
    await lstat(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const safe = label.replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 64) || 'item';
  for (const trashRoot of trashRoots) {
    await mkdir(trashRoot, { recursive: true, mode: 0o700 });
    const dest = join(trashRoot, `${Date.now()}-${safe}-${crypto.randomUUID().slice(0, 8)}`);
    try {
      await rename(source, dest);
      return dest;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code !== 'EXDEV') throw error;
    }
  }
  return 'cross-device';
}

async function diskUsedRatio(path: string): Promise<number> {
  try {
    const fs = await statfs(path);
    if (!fs.blocks) return 0;
    return 1 - fs.bavail / fs.blocks;
  } catch {
    return 0;
  }
}

export interface TrickleOptions {
  /** Entries unlinked per pause slice (default 100). */
  batchSize?: number;
  /** Milliseconds to yield between batches (default 50). */
  pauseMs?: number;
  /** Back off when 1-min loadavg exceeds `cpus * loadRatio` unless disk >= emergencyDiskRatio (default 0.5). */
  loadRatio?: number;
  /** Milliseconds to sleep when load-gated (default 5000). */
  loadBackoffMs?: number;
  /** Bypass load gating when filesystem usage reaches this fraction (default 0.85). */
  emergencyDiskRatio?: number;
  /** Injectable loadavg reader (for tests). */
  readLoad1m?: () => number;
  /** Injectable cpu count (for tests). */
  cpuCount?: number;
  signal?: AbortSignal;
}

/**
 * Remove a directory tree bottom-up in small batches so unlinking huge `node_modules` trees
 * does not spike disk IOPS or stall active workspace commands. A process of the workspace may have outlived it
 * and still change what is in the tree: no link that takes a folder's place is followed.
 */
export async function trickleRemoveTree(target: string, options: TrickleOptions = {}): Promise<number> {
  const batchSize = Math.max(1, options.batchSize ?? 100);
  const pauseMs = Math.max(0, options.pauseMs ?? 50);
  const loadRatio = options.loadRatio ?? 0.5;
  const loadBackoffMs = Math.max(0, options.loadBackoffMs ?? 5_000);
  const emergencyDiskRatio = options.emergencyDiskRatio ?? 0.85;
  const readLoad1m = options.readLoad1m ?? (() => loadavg()[0] ?? 0);
  const coreCount = Math.max(1, options.cpuCount ?? cpus().length);
  const signal = options.signal;

  const sleep = (ms: number) => ms <= 0 ? Promise.resolve() : new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => { clearTimeout(timer); resolve(); };
      if (signal.aborted) { clearTimeout(timer); resolve(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  let ops = 0;
  let removed = 0;

  const pace = async () => {
    if (signal?.aborted) return;
    ops += 1;
    if (ops % batchSize !== 0) return;
    if (pauseMs > 0) await sleep(pauseMs);
    // Load gate: if the machine is busy and disk isn't in emergency territory, yield until quieter.
    while (!signal?.aborted && loadBackoffMs > 0 && readLoad1m() > coreCount * loadRatio) {
      if (await diskUsedRatio(target) >= emergencyDiskRatio) break;
      await sleep(loadBackoffMs);
    }
  };

  // Iterative post-order traversal (avoids deep recursion and holds only names in memory).
  const files = new ContainedFiles(dirname(target));
  const top = await files.lstat(target).catch(whenMissing);
  if (!top) return 0;
  const stack: Array<{ path: string; step: 'file' | 'folder' | 'emptied' }> = [{ path: target, step: top.isDirectory() ? 'folder' : 'file' }];
  while (stack.length > 0 && !signal?.aborted) {
    const frame = stack.pop()!;
    if (frame.step === 'folder') {
      // What is in a folder its tool made read-only can't be deleted until it is writable.
      const info = await files.lstat(frame.path).catch(() => null);
      if (info && (info.mode & 0o700) !== 0o700) await files.chmod(frame.path, 0o700).catch(() => undefined);
      const entries = await files.list(frame.path).catch(() => []);
      stack.push({ path: frame.path, step: 'emptied' });
      for (const entry of entries) stack.push({ path: join(frame.path, entry.name), step: entry.isDirectory() ? 'folder' : 'file' });
      continue;
    }
    if (frame.step === 'file') await files.remove(frame.path).catch(whenNoFile);
    // Something is left where the folder could not be listed or changed meanwhile: it goes in one piece.
    else await files.removeFolder(frame.path).catch(() => files.remove(frame.path)).catch(() => undefined);
    removed += 1;
    await pace();
  }
  return removed;
}

/**
 * Coalesced low-priority background reaper that drains one or more trash folders using `trickleRemoveTree`, never
 * blocking callers and stopping cleanly on abort. It deletes only what `moveToTrash` put there, and nothing in a folder
 * that is not this user's.
 */
export function createTrashReaper(trashRoots: readonly string[], options: Omit<TrickleOptions, 'signal'> & { signal?: AbortSignal } = {}) {
  let running: Promise<void> | null = null;
  let pending = false;

  const drain = async () => {
    do {
      pending = false;
      for (const trashRoot of trashRoots) {
        if (options.signal?.aborted) return;
        const entries = await isOwnFolder(trashRoot) ? await readdir(trashRoot).catch(() => []) : [];
        for (const entry of entries) {
          if (options.signal?.aborted) return;
          if (!TRASHED.test(entry)) continue;
          const target = join(trashRoot, entry);
          await trickleRemoveTree(target, options).catch((error: unknown) => {
            console.warn('[runtime-retire]', `trash drain failed for ${target}:`, error instanceof Error ? error.message : String(error));
          });
        }
      }
    } while (pending && !options.signal?.aborted);
  };

  return {
    kick() {
      if (options.signal?.aborted) return;
      if (running) { pending = true; return; }
      running = drain().finally(() => { running = null; });
    },
    idle: () => running ?? Promise.resolve(),
  };
}
