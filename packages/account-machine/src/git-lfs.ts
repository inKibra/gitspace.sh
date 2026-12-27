import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createReadStream, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { streamBytes, GitLfsHeldBackSchema, GitLfsObjectSchema, GitLfsRestoredSchema, gitLfsPointer, parseGitLfsPointer, type GitLfsHeldBack, type GitLfsKept, type GitLfsObject, type GitLfsRestored, type GitLfsSnapshot, type GitLfsStore } from '@gitspace/protocol-workspace';
import type { CheckoutRepository, LocalAttachment } from '@gitspace/runtime-machine';
import { anonymousLfsEndpoint, downloadAnonymousObject, downloadQueryObject, hydrationEndpoint, originConfirmation, type GitLfsOriginConfirm } from './git-lfs-origin.js';
import { committedLfsInventory } from './git-lfs-inventory.js';
import { cachedLfsObject, installLfsObject, verifiedLfsSource } from './git-lfs-cache.js';
import { hardenedGitEnvironment } from './git-hardening.js';

/** Read-only access: restores and hydration can neither pin nor upload. */
export type MachineGitLfs = {
  store: Pick<GitLfsStore, 'has' | 'get'>;
  /** How the repository this access was opened for reaches its origin: installation tokens or the account SSH key. */
  originEnvironment(): Promise<Record<string, string>>;
  canonicalOrigin?: string | null;
};
/** Capture access bound to one durable publication identity; its pins hold uploaded and protected objects until released. */
export type MachineGitLfsPublication = Omit<MachineGitLfs, 'store'> & {
  store: GitLfsStore;
  releasePublication?(): Promise<void>;
};
/** Holds a checkout's large files that no commit holds in the cloud until its version has them (`LargeFileUploads`). */
export type MachineGitLfsKeeper = {
  /** Asks for room for these objects, in place of those asked for before. */
  keep(objects: readonly GitLfsObject[]): Promise<GitLfsKept>;
  put(object: GitLfsObject, source: AsyncIterable<Uint8Array>): Promise<void>;
};
/** Reads need only the checkout's repository; protecting or uploading requires an explicit publication identity. Each
 * repository of a checkout reaches its own origin (`target`). `keeper`: absent where uncommitted large files stay on
 * the machine. */
export type MachineGitLfsAccess = {
  read(checkout: LocalAttachment, target: CheckoutRepository): Promise<MachineGitLfs>;
  publish(checkout: LocalAttachment, publicationId: string, target: CheckoutRepository): Promise<MachineGitLfsPublication>;
  keeper?(checkout: LocalAttachment, target: CheckoutRepository): MachineGitLfsKeeper;
};
/** A large file's object that no commit holds and the cloud lacks. `blob`: the Git object with its contents; null when
 * they are in the repository's LFS cache, as `git add` leaves them. */
export type UncommittedLfsObject = GitLfsObject & { blob: string | null };
/** The LFS lists for a snapshot of `captured` whose files, index, HEAD and branch are those of the version `committed`.
 * The cloud takes a snapshot's lists as they are, and two machines on one version can list different things: a shallow
 * checkout lacks the objects of history it does not hold, and only the machine with a held-back file knows of it. Each
 * sending only its own replaced the other's forever. So everything the version lists stays, and this checkout adds what
 * the version lacks; it takes back only a held-back file it reported itself before (`heldBefore`). An object named here
 * and not in this checkout is the version's own entry, which the cloud retains already. */
export function joinedGitLfs(committed: GitLfsSnapshot, captured: GitLfsSnapshot, heldBefore: readonly GitLfsHeldBack[]): GitLfsSnapshot {
  const objects = new Map(committed.objects.map(object => [object.oid, object]));
  for (const object of captured.objects) if (!objects.has(object.oid)) objects.set(object.oid, object);
  const heldBack = new Map(committed.heldBack.map(item => [item.path, item]));
  for (const { path } of heldBefore) if (!captured.heldBack.some(item => item.path === path)) heldBack.delete(path);
  for (const item of captured.heldBack) {
    // Two machines may hold the same path back for different reasons; only a reason that changed here is news.
    const before = heldBefore.find(({ path }) => path === item.path);
    if (!heldBack.has(item.path) || (before && before.kind !== item.kind)) heldBack.set(item.path, item);
  }
  return { objects: [...objects.values()], heldBack: [...heldBack.values()] };
}
/** The held-back files this checkout last reported (`joinedGitLfs`); `held` replaces them. */
export async function gitLfsHeldHere(root: string, held?: readonly GitLfsHeldBack[]): Promise<readonly GitLfsHeldBack[]> {
  const list = resolve(root, text(await git(root, ['rev-parse', '--git-path', 'gitspace-lfs-held-back.json'])).trim());
  if (held) {
    if (held.length) await writeFile(list, JSON.stringify(held));
    else await rm(list, { force: true });
    return held;
  }
  try { return GitLfsHeldBackSchema.array().parse(JSON.parse(await readFile(list, 'utf8'))); }
  catch (error) {
    // One a stopped process left half written says nothing.
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return [];
    throw error;
  }
}
/** The files held back here that somebody else changed meanwhile: a version was installed around them. In the next
 * version they would replace the other's, so they stay here until a commit holds them or they are the version's again.
 * `paths` replaces them. */
export async function gitLfsDiverged(root: string, paths?: readonly string[]): Promise<readonly string[]> {
  const list = resolve(root, text(await git(root, ['rev-parse', '--git-path', 'gitspace-lfs-diverged.json'])).trim());
  if (paths) {
    if (paths.length) await writeFile(list, JSON.stringify(paths));
    else await rm(list, { force: true });
    return paths;
  }
  try { return z.string().array().parse(JSON.parse(await readFile(list, 'utf8'))); }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return [];
    throw error;
  }
}
/** Notes which of `paths`, held back here, the version `ref` has differently than `previous`, this checkout's last. */
export async function noteDivergedGitLfs(root: string, previous: string, ref: string, paths: readonly string[], signal?: AbortSignal): Promise<void> {
  if (!paths.length) return;
  const [before, after] = [await tree(root, previous, signal), await tree(root, ref, signal)];
  const known = await gitLfsDiverged(root), fresh = paths.filter(path => !known.includes(path) && before.get(path)?.oid !== after.get(path)?.oid);
  if (fresh.length) await gitLfsDiverged(root, [...known, ...fresh]);
}
/** Runs git in `root`; `signal` aborting kills it and rejects with the signal's reason. */
async function git(root: string, args: string[], env: Record<string, string> = {}, input?: string | Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const child = Bun.spawn(['git', ...args], { cwd: root, env: hardenedGitEnvironment({ ...Bun.env, ...env }), stdin: input === undefined ? 'ignore' : typeof input === 'string' ? new Blob([input]) : input, stdout: 'pipe', stderr: 'pipe' });
  const kill = () => child.kill();
  signal?.addEventListener('abort', kill, { once: true });
  const output = Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text()]);
  let code: number;
  try { code = await child.exited; }
  finally { signal?.removeEventListener('abort', kill); }
  if (signal?.aborted) {
    // A transport git started can hold its pipes open after it was killed.
    void output.catch(() => undefined);
    throw signal.reason;
  }
  const [bytes, error] = await output;
  if (code !== 0) throw new Error(`Git LFS ${args[0]}: ${error.trim()}`);
  return bytes;
}
/** An LFS object that could not be hydrated from cache, R2, or origin and was left as its pointer file. */
export type GitLfsMissing = { oid: string; size: number; path: string | null; error: string };

const STDERR_LOG_CHARACTERS = 512;
const STDERR_CAPTURE_BYTES = 4_096;

/** Redacts credentials and bounds git-lfs stderr for safe logging. */
export function sanitizeGitLfsStderr(raw: string): string {
  const redacted = raw
    .replace(/(authorization\s*:\s*)(?:[a-z0-9._-]+\s+)?\S+/giu, '$1[redacted]')
    .replace(/\b(basic|bearer|remoteauth|token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, '$1 [redacted]')
    .replace(/([?&][a-z0-9_-]*(?:token|auth|sig|signature|key|secret|password|credential)=)[^&\s]+/giu, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/giu, '$1[redacted]@')
    .replace(/\s+/gu, ' ')
    .trim();
  return redacted.length > STDERR_LOG_CHARACTERS ? `${redacted.slice(0, STDERR_LOG_CHARACTERS - 1)}…` : redacted;
}

async function readBoundedText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total < STDERR_CAPTURE_BYTES) {
        const take = value.subarray(0, STDERR_CAPTURE_BYTES - total);
        chunks.push(take);
        total += take.byteLength;
      }
    }
  } catch { /* Ignore stream read errors on abort/kill. */ }
  finally { reader.releaseLock(); }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

async function* gitPayload(root: string, args: string[], env: Record<string, string> = {}, input?: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  signal?.throwIfAborted();
  const child = Bun.spawn(['git', ...args], { cwd: root, env: hardenedGitEnvironment({ ...Bun.env, ...env }), stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
  const kill = () => child.kill();
  signal?.addEventListener('abort', kill, { once: true });
  const stderr = readBoundedText(child.stderr);
  try {
    yield* streamBytes(child.stdout);
    signal?.throwIfAborted();
    if (await child.exited !== 0) {
      const detail = sanitizeGitLfsStderr(await stderr);
      throw new Error(`Git LFS ${args[0]} failed${detail ? `: ${detail}` : ''}`);
    }
  } finally {
    signal?.removeEventListener('abort', kill);
    if (child.exitCode === null) child.kill();
    await child.exited;
    void stderr.catch(() => undefined);
  }
}
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export const GIT_LFS_SETUP = 'Install Git LFS (https://git-lfs.com: `sudo apt install git-lfs`, `brew install git-lfs`, or the release binary) and run `git lfs install` once, then run setup again.';
let gitLfsReady: Promise<void> | undefined;
/** GitSpace requires Git LFS set up the standard way on every machine: the `git-lfs` binary, and its filter configured by
 * `git lfs install`, so plain git sees an LFS file's content as its pointer. Only success is remembered: installing it
 * while the machine runs is picked up by the next setup. */
export function requireGitLfs(): Promise<void> {
  gitLfsReady ??= (async () => {
    const version = Bun.spawn(['git', 'lfs', 'version'], { stdout: 'ignore', stderr: 'ignore' });
    if (await version.exited !== 0) throw new Error(`Git LFS is not installed on this machine. ${GIT_LFS_SETUP}`);
    const filter = Bun.spawn(['git', 'config', '--get', 'filter.lfs.process'], { stdout: 'pipe', stderr: 'ignore' });
    const [code, configured] = await Promise.all([filter.exited, new Response(filter.stdout).text()]);
    if (code !== 0 || !configured.trim()) throw new Error(`Git LFS is installed but not set up on this machine (\`git lfs install\` has not been run). ${GIT_LFS_SETUP}`);
  })().catch(error => { gitLfsReady = undefined; throw error; });
  return gitLfsReady;
}
/** The LFS object of the contents of each Git blob read, by repository and blob: a large one is read once. */
const contentsRead = new Map<string, GitLfsObject>();
const CONTENTS_KNOWN = 10_000;
async function contentsObject(root: string, blob: string, signal?: AbortSignal): Promise<GitLfsObject> {
  const key = `${root}\n${blob}`, known = contentsRead.get(key);
  if (known) return known;
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of gitPayload(root, ['cat-file', 'blob', blob], {}, undefined, signal)) { size += chunk.byteLength; hash.update(chunk); }
  const object = GitLfsObjectSchema.parse({ oid: hash.digest('hex'), size });
  if (contentsRead.size >= CONTENTS_KNOWN) contentsRead.clear();
  contentsRead.set(key, object);
  return object;
}
/** The contents of a large file no commit holds, from the repository's LFS cache, where they are put first. */
export async function uncommittedLfsSource(root: string, object: UncommittedLfsObject, signal?: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
  const path = await cachePath(root, object, signal);
  if (!await cachedLfsObject(path, object)) {
    if (object.blob === null) throw new Error(`Missing Git LFS object ${object.oid}`);
    await installLfsObject(path, object, gitPayload(root, ['cat-file', 'blob', object.blob], {}, undefined, signal), signal);
  }
  return verifiedLfsSource(object, createReadStream(path), signal);
}
async function cachePath(root: string, object: GitLfsObject, signal?: AbortSignal): Promise<string> {
  const configured = text(await git(root, ['rev-parse', '--git-path', 'lfs/objects'], {}, undefined, signal)).trim();
  return resolve(root, configured, object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
}
async function cached(root: string, object: GitLfsObject, signal?: AbortSignal): Promise<string | null> {
  const path = await cachePath(root, object, signal);
  return await cachedLfsObject(path, object) ? path : null;
}
type Entry = { mode: string; oid: string };
async function tree(root: string, ref: string, signal?: AbortSignal): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  for (const record of text(await git(root, ['ls-tree', '-r', '-z', ref], {}, undefined, signal)).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t'); const [mode, kind, oid] = record.slice(0, tab).split(' ');
    if (mode && oid && kind === 'blob') entries.set(record.slice(tab + 1), { mode, oid });
  }
  return entries;
}
/** The blobs `pointersIn` has read, by id: the pointer each holds, or null for one that holds none. An id names its
 * contents, in every repository, so what was read stays true. Git doesn't compare the two when it reads, and what is
 * kept here answers for other projects' repositories: only contents that match their id are kept. At most BLOBS_KNOWN of
 * them; then it starts over. */
const blobsRead = new Map<string, GitLfsObject | null>();
const BLOBS_KNOWN = 200_000;
/** The LFS pointers among the repository's `objects`, by the blob that holds each. Every one of them must be there; of
 * the blobs small enough to be a pointer, those not read before are read in one `cat-file --batch`: a git process per
 * blob took 23 minutes on the first scan of a large monorepo's history (2026-11-28), and most of a minute for each
 * cloud version installed over its 10,000 files (2026-12-26). */
async function pointersIn(root: string, objects: readonly string[], signal?: AbortSignal): Promise<Map<string, GitLfsObject>> {
  const result = new Map<string, GitLfsObject>();
  if (!objects.length) return result;
  const metadata = text(await git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {}, `${objects.join('\n')}\n`, signal));
  const unread: string[] = [];
  for (const line of metadata.trim().split('\n')) {
    const [oid, kind, size] = line.split(' ');
    if (kind === 'missing') throw new Error(`Git LFS cat-file: ${oid} is missing`);
    if (!oid || kind !== 'blob' || Number(size) > 1024) continue;
    const known = blobsRead.get(oid);
    if (known) result.set(oid, known);
    else if (known === undefined) unread.push(oid);
  }
  if (!unread.length) return result;
  // More at once than are kept, such as the first scan of a long history, leaves the others known.
  const keep = unread.length <= BLOBS_KNOWN;
  if (keep && blobsRead.size + unread.length > BLOBS_KNOWN) blobsRead.clear();
  // `--batch` answers each object as `<oid> <type> <size>\n<content>\n`.
  const contents = await git(root, ['cat-file', '--batch'], {}, `${unread.join('\n')}\n`, signal);
  const decoder = new TextDecoder();
  for (let at = 0; at < contents.length;) {
    const end = contents.indexOf(10, at);
    if (end < 0) break;
    const [blob = '', , length] = decoder.decode(contents.subarray(at, end)).split(' '), size = Number(length);
    if (!Number.isInteger(size)) { at = end + 1; continue; }
    const content = contents.subarray(end + 1, end + 1 + size);
    const pointer = parseGitLfsPointer(content) ?? null;
    if (pointer) result.set(blob, pointer);
    if (keep && createHash(blob.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`).update(content).digest('hex') === blob) blobsRead.set(blob, pointer);
    at = end + 1 + size + 1;
  }
  return result;
}
/** All reachable LFS pointers, by the object each names, including payloads deleted from the current tree. */
export async function readGitLfsPointers(root: string, revisions: string[], signal?: AbortSignal): Promise<Map<string, GitLfsObject>> {
  if (!revisions.length) return new Map();
  const objects = text(await git(root, ['rev-list', '--objects', '--no-object-names', ...revisions], {}, undefined, signal)).trim();
  const pointers = await pointersIn(root, objects ? objects.split('\n') : [], signal);
  return new Map([...pointers.values()].map(pointer => [pointer.oid, pointer]));
}
/** The files of a tree that are LFS pointers, in the tree's order. A link is none, whatever its target reads like. */
async function pointerFiles(root: string, entries: ReadonlyArray<readonly [string, Entry]>, signal?: AbortSignal): Promise<Array<{ path: string; entry: Entry; object: GitLfsObject }>> {
  const files = entries.filter(([, entry]) => entry.mode !== '120000');
  const pointers = await pointersIn(root, files.map(([, entry]) => entry.oid), signal);
  return files.flatMap(([path, entry]) => { const object = pointers.get(entry.oid); return object ? [{ path, entry, object }] : []; });
}

/** `committed` is the snapshot this capture follows. An object it already placed keeps that place: objects are
 * content-addressed and do not move, and asking again costs an origin grant, a GitHub token and a store check on every
 * capture. Only objects it does not list are confirmed at the origin or stored. `version` is the version the capture
 * follows: a large file it has that HEAD lacks, or has differently, is known by its pointer there. */
export async function captureGitLfs(root: string, head: string | null, authorityIndex: string, access?: MachineGitLfsPublication, committed?: GitLfsSnapshot, signal?: AbortSignal, version?: { worktreeTree: string; headCommit: string | null }) {
  const run = (at: string, args: string[], env?: Record<string, string>, input?: string | Uint8Array) => git(at, args, env, input, signal);
  const snapshot: GitLfsSnapshot = { objects: [], heldBack: [] };
  const headEntries = head ? await tree(root, head, signal) : new Map<string, Entry>();
  const history = await committedLfsInventory(root, head, run, (at, revisions) => readGitLfsPointers(at, revisions, signal));
  const placed = new Map((committed?.objects ?? []).map(object => [object.oid, object]));
  const unplaced = [...history.values()].filter(object => placed.get(object.oid)?.size !== object.size);
  // Set up on first use: only an object nobody placed yet costs an origin grant and a GitHub token.
  let confirmation: Promise<GitLfsOriginConfirm> | undefined;
  const confirm = async (objects: readonly GitLfsObject[]) => {
    confirmation ??= (async () => originConfirmation(root, head, run, access?.canonicalOrigin === null ? {} : await access?.originEnvironment() ?? {}, access))();
    return (await confirmation)(objects);
  };
  const origin = new Map((unplaced.length ? await confirm(unplaced) : []).map(object => [object.oid, object]));
  const unconfirmed = unplaced.filter(object => !origin.has(object.oid));
  const protectedObjects = unconfirmed.length && access?.store.protect ? new Map((await access.store.protect(unconfirmed)).map(object => [object.oid, object.size])) : undefined;
  for (const object of history.values()) {
    const prior = placed.get(object.oid);
    const confirmed = origin.get(object.oid);
    // A commit holds what none did when it was placed.
    if (prior && prior.size === object.size) snapshot.objects.push(prior.source === 'r2' ? { oid: prior.oid, size: prior.size, source: 'r2' } : prior);
    else if (confirmed) snapshot.objects.push({ ...confirmed, source: 'origin' });
    else if (protectedObjects ? protectedObjects.get(object.oid) === object.size : await access?.store.has(object)) snapshot.objects.push({ ...object, source: 'r2' });
    else {
      const path = await cached(root, object, signal);
      if (!path) {
        console.warn(JSON.stringify({ event: 'git_lfs_committed_object_missing', oid: object.oid, size: object.size }));
        continue;
      }
      if (!access) throw new Error(`Git LFS store required for committed object ${object.oid}`);
      await access.store.put(object, verifiedLfsSource(object, createReadStream(path), signal));
      snapshot.objects.push({ ...object, source: 'r2' });
    }
  }
  const available = new Map(snapshot.objects.map(object => [object.oid, object]));
  const held = new Map<string, GitLfsSnapshot['heldBack'][number]>();
  const authorityGit = join(dirname(authorityIndex), 'attributes.git');
  await run(root, ['init', '--bare', authorityGit]);
  const objectDirectory = resolve(root, text(await run(root, ['rev-parse', '--git-path', 'objects'])).trim());
  const authorityEnv = { GIT_INDEX_FILE: authorityIndex, GIT_DIR: authorityGit, GIT_OBJECT_DIRECTORY: objectDirectory, GIT_WORK_TREE: root, GIT_ATTR_NOSYSTEM: '1' };
  await run(root, head ? ['read-tree', head] : ['read-tree', '--empty'], authorityEnv);
  let versionEntries: ReadonlyMap<string, Entry> | undefined;
  const uncommitted = new Map<string, UncommittedLfsObject>();
  const stored = new Set<string>(), asked = new Set<string>();
  const diverged = new Set(await gitLfsDiverged(root)), still = new Set<string>();
  /** Lists the object of a file no commit holds, when the version has it or the store does (`stored`). */
  const inCloud = (object: GitLfsObject): boolean => {
    if (available.has(object.oid)) return true;
    const prior = placed.get(object.oid);
    if (prior?.size !== object.size && !stored.has(object.oid)) return false;
    const listed: GitLfsSnapshot['objects'][number] = prior?.source === 'origin' ? prior : { oid: object.oid, size: object.size, source: 'r2', uncommitted: true };
    available.set(object.oid, listed);
    snapshot.objects.push(listed);
    return true;
  };
  return {
    snapshot,
    /** The objects of the files held back (`heldBack`), once every index was sanitized. */
    uncommitted: () => [...uncommitted.values()],
    async sanitize(index: string, kind: 'staged' | 'modified' | 'added'): Promise<void> {
      const env = { GIT_INDEX_FILE: index };
      const current = await tree(root, text(await run(root, ['write-tree'], env)).trim(), signal);
      const paths = [...new Set([...current.keys(), ...headEntries.keys()])];
      const attrs = paths.length ? text(await run(root, ['-c', 'core.attributesFile=/dev/null', 'check-attr', '--cached', '-z', '--stdin', 'filter'], authorityEnv, `${paths.join('\0')}\0`)).split('\0') : [];
      const tracked = new Set<string>();
      for (let i = 0; i + 2 < attrs.length; i += 3) if (attrs[i + 2] === 'lfs' && attrs[i]) tracked.add(attrs[i]!);
      const changed = paths.flatMap(path => {
        const entry = current.get(path), inHead = headEntries.get(path);
        return entry && entry.oid !== inHead?.oid ? [{ path, entry, inHead }] : [];
      });
      if (changed.length) versionEntries ??= version ? await tree(root, version.worktreeTree, signal) : new Map<string, Entry>();
      const files = changed.map(({ path, entry, inHead }) => {
        const inVersion = kind === 'staged' ? undefined : versionEntries?.get(path);
        // What stood here before: the version's file, unless HEAD has moved on since.
        const before = (version?.headCommit === head ? [inVersion, inHead] : [inHead, inVersion]).filter(item => item !== undefined);
        return { path, entry, before, asInVersion: entry.oid === inVersion?.oid };
      });
      const pointerIn = await pointersIn(root, [...new Set(files.flatMap(({ entry, before, asInVersion }) => [entry.oid, ...asInVersion ? [] : before.map(item => item.oid)]))], signal);
      const large: Array<{ path: string; entry: Entry; before: Entry[]; asInVersion: boolean; pointer: GitLfsObject | null; object: GitLfsObject }> = [];
      for (const { path, entry, before, asInVersion } of files) {
        const pointer = pointerIn.get(entry.oid) ?? null;
        if (asInVersion) {
          if (pointer) large.push({ path, entry, before, asInVersion, pointer, object: pointer });
          continue;
        }
        if (!tracked.has(path) && !before.some(item => pointerIn.has(item.oid))) {
          // A working attribute edit may already have run a clean filter in the real index.
          // Recover that ordinary staged content without granting the edited attributes authority.
          if (kind === 'staged' && pointer && text(await run(root, ['check-attr', '-z', 'filter', '--', path])).split('\0')[2] === 'lfs') {
            const cachedPath = await cached(root, pointer, signal);
            if (!cachedPath) throw new Error(`Cannot recover ordinary staged content for ${path}: missing local Git LFS object ${pointer.oid}`);
            const oid = text(await run(root, ['hash-object', '-w', '--no-filters', cachedPath])).trim();
            await run(root, ['update-index', '--add', '--cacheinfo', `${entry.mode},${oid},${path}`], env);
          }
          continue;
        }
        large.push({ path, entry, before, asInVersion, pointer, object: pointer ?? await contentsObject(root, entry.oid, signal) });
      }
      const unknown = new Map(large.filter(({ object }) => !available.has(object.oid) && placed.get(object.oid)?.size !== object.size && !asked.has(object.oid)).map(({ object }) => [object.oid, object]));
      for (const object of access ? unknown.values() : []) asked.add(object.oid);
      if (access?.store.protect) { if (unknown.size) for (const object of await access.store.protect([...unknown.values()])) stored.add(object.oid); }
      else if (access) for (const object of unknown.values()) if (await access.store.has(object)) stored.add(object.oid);
      for (const { path, entry, before, asInVersion, pointer, object } of large) {
        if (asInVersion) { inCloud(object); continue; }
        const same = pointer ? undefined : before.find(item => { const known = pointerIn.get(item.oid); return known?.oid === object.oid && known.size === object.size; });
        const apart = !same && diverged.has(path);
        if (apart && kind !== 'staged') still.add(path);
        let replacement = same;
        if (same) inCloud(object);
        else if (!apart && inCloud(object)) replacement = pointer ? entry : { mode: entry.mode, oid: text(await run(root, ['hash-object', '-w', '--stdin'], {}, gitLfsPointer(object))).trim() };
        if (!replacement && !apart && pointer && kind !== 'staged') {
          const confirmed = (await confirm([pointer]))[0];
          if (confirmed) {
            const listed = { ...confirmed, source: 'origin' } satisfies GitLfsSnapshot['objects'][number];
            available.set(pointer.oid, listed);
            snapshot.objects.push(listed);
            replacement = entry;
          }
        }
        if (!replacement) {
          if (!held.has(path)) held.set(path, { path, kind: kind === 'staged' ? 'staged' : before.length ? 'modified' : 'added' });
          if (!apart) uncommitted.set(object.oid, { ...object, blob: pointer ? null : entry.oid });
          const [original] = before;
          if (original && pointerIn.has(original.oid)) replacement = original;
        }
        if (replacement) await run(root, ['update-index', '--add', '--cacheinfo', `${replacement.mode},${replacement.oid},${path}`], env);
        else await run(root, ['update-index', '--force-remove', '--', path], env);
      }
      if (kind === 'added' && still.size !== diverged.size) await gitLfsDiverged(root, [...still]);
      snapshot.heldBack = [...held.values()].sort((a, b) => a.path.localeCompare(b.path));
      snapshot.objects.sort((a, b) => a.oid.localeCompare(b.oid));
    },
  };
}

/** Maps each LFS object OID in `refs[0]`'s tree to a repository path (built lazily only when hydration fails). */
async function pointerPaths(root: string, ref: string | undefined, signal?: AbortSignal): Promise<Map<string, string>> {
  const byOid = new Map<string, string>();
  if (!ref) return byOid;
  for (const { path, object } of await pointerFiles(root, [...await tree(root, ref, signal)], signal)) if (!byOid.has(object.oid)) byOid.set(object.oid, path);
  return byOid;
}

/** Resolve every required object before changing HEAD, index or worktree. `signal` aborting kills the git processes
 * this runs and stops a download. Objects that cannot be fetched from cache, R2, authenticated origin, or anonymous
 * HTTPS origin are logged and returned so the checkout can continue with their pointer files intact. */
export async function hydrateGitLfs(root: string, refs: string[], snapshot: GitLfsSnapshot | undefined, access?: MachineGitLfs, signal?: AbortSignal): Promise<GitLfsMissing[]> {
  const run = (at: string, args: string[], env?: Record<string, string>, input?: string | Uint8Array) => git(at, args, env, input, signal);
  const required = await readGitLfsPointers(root, refs, signal);
  for (const object of snapshot?.objects ?? []) required.set(object.oid, object);
  const sources = new Map(snapshot?.objects.map(object => [object.oid, object]));
  const missing: GitLfsMissing[] = [];
  let pathsByOid: Map<string, string> | undefined;
  let defaultAnonymousEndpoint: string | null | undefined;
  for (const object of required.values()) {
    if (await cached(root, object, signal)) continue;
    const stored = await access?.store.get(object);
    if (stored) {
      await installLfsObject(await cachePath(root, object, signal), object, stored, signal); continue;
    }
    const routing = await mkdtemp(join(tmpdir(), 'gitspace-lfs-routing-'));
    const ref = refs[0];
    const source = sources.get(object.oid);
    const location = source?.source === 'origin' ? source.location : undefined;
    let authError: unknown = null;
    try {
      const config = ref ? (await tree(root, ref, signal)).get('.lfsconfig') : undefined;
      if (config) await writeFile(join(routing, '.lfsconfig'), await run(root, ['cat-file', 'blob', config.oid]));
      const gitDirectory = text(await run(root, ['rev-parse', '--absolute-git-dir'])).trim();
      const environment = await access?.originEnvironment() ?? {};
      const endpoint = location ? await hydrationEndpoint(root, ref, location.endpoint, run, environment) : undefined;
      const route = location ? ['-c', `remote.origin.url=${location.origin}`, ...endpoint ? ['-c', `lfs.url=${endpoint}`] : []] : [];
      const sourceBytes = endpoint && new URL(endpoint).search
        ? await downloadQueryObject(root, endpoint, object, run, environment)
        : gitPayload(root, [...route, '-c', `lfs.storage=${join(routing, 'lfs')}`, '-c', 'remote.lfsdefault=origin', '-c', 'lfs.fetchinclude=', '-c', 'lfs.fetchexclude=', 'lfs', 'smudge'], {
          ...environment, GIT_DIR: gitDirectory, GIT_WORK_TREE: routing,
          GIT_LFS_SKIP_SMUDGE: '0', GIT_LFS_SKIP_DOWNLOAD_ERRORS: '0',
        }, gitLfsPointer(object), signal);
      const path = await cachePath(root, object, signal);
      await installLfsObject(path, object, sourceBytes, signal);
    }
    catch (error) {
      if (signal?.aborted) throw signal.reason;
      authError = error;
    }
    finally { await rm(routing, { recursive: true, force: true }); }
    if (authError === null && await cached(root, object, signal)) continue;

    // Authenticated origin failed: try once more anonymously over HTTPS for public https/SSH-GitHub origins.
    let finalError: unknown = authError ?? new Error(`Missing Git LFS object ${object.oid} after origin hydration`);
    const fallbackEndpoint = location?.origin
      ? await anonymousLfsEndpoint(root, ref, location.origin, run)
      : defaultAnonymousEndpoint !== undefined
        ? defaultAnonymousEndpoint
        : (defaultAnonymousEndpoint = await anonymousLfsEndpoint(root, ref, access?.canonicalOrigin ?? undefined, run));
    if (fallbackEndpoint) {
      try {
        const anonymousBytes = await downloadAnonymousObject(fallbackEndpoint, object, signal);
        const path = await cachePath(root, object, signal);
        await installLfsObject(path, object, anonymousBytes, signal);
        if (await cached(root, object, signal)) continue;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        finalError = error;
      }
    }

    pathsByOid ??= await pointerPaths(root, ref, signal).catch(() => new Map<string, string>());
    const objectPath = pathsByOid.get(object.oid) ?? null;
    const detail = sanitizeGitLfsStderr(finalError instanceof Error ? finalError.message : String(finalError));
    console.warn(JSON.stringify({ event: 'git_lfs_object_missing', oid: object.oid, path: objectPath, error: detail }));
    missing.push({ oid: object.oid, size: object.size, path: objectPath, error: detail });
  }
  return missing;
}

export async function restoredGitLfsPaths(root: string, worktreeCommit: string, snapshot: GitLfsSnapshot | undefined, signal?: AbortSignal, leftAsPointers: readonly string[] = []): Promise<GitLfsRestored[]> {
  const entries = await tree(root, worktreeCommit, signal);
  const byPath = new Map<string, GitLfsRestored>();
  for (const item of snapshot?.heldBack ?? []) {
    byPath.set(item.path, { path: item.path, outcome: entries.has(item.path) ? 'committed' : 'omitted' });
  }
  for (const path of leftAsPointers) {
    byPath.set(path, { path, outcome: 'pointer' });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Whether the file at `path` is the pointer of `object` itself. */
async function holdsPointer(root: string, path: string, object: GitLfsObject): Promise<boolean> {
  const file = resolve(root, path);
  const entry = await lstat(file).catch(() => null);
  if (!entry?.isFile() || entry.size > 1024) return false;
  const pointer = parseGitLfsPointer(await readFile(file));
  return pointer?.oid === object.oid && pointer.size === object.size;
}

async function standingFile(root: string, path: string): Promise<Stats | null> {
  return lstat(resolve(root, path)).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  });
}

/** Whether the file at `path` is what a version has there as `entry`: that blob, or the payload of the LFS object it points to. */
async function standsAs(root: string, path: string, entry: Entry, object: GitLfsObject | undefined, signal?: AbortSignal): Promise<boolean> {
  const standing = await standingFile(root, path);
  if (!standing?.isFile()) return false;
  if (object && standing.size === object.size) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(resolve(root, path), { signal })) hash.update(chunk);
    if (hash.digest('hex') === object.oid) return true;
  }
  if (object && standing.size > 1024) return false;
  return text(await git(root, ['hash-object', '--no-filters', '--', path], {}, undefined, signal)).trim() === entry.oid;
}

/** Which of `paths`, held back by some machine, this checkout holds back itself: something stands there that is not what
 * the version `ref`, its last, has. The others it takes from a new version like any file: left out, they stand in Git
 * here as deleted or changed back, and the next snapshot would do that to everybody. */
export async function gitLfsHeldOf(root: string, ref: string, paths: readonly string[], signal?: AbortSignal): Promise<string[]> {
  if (!paths.length) return [];
  const entries = [...await tree(root, ref, signal)].filter(([path]) => paths.includes(path));
  const version = new Map(entries), objects = new Map((await pointerFiles(root, entries, signal)).map(({ path, object }) => [path, object]));
  const held: string[] = [];
  for (const path of paths) {
    const entry = version.get(path);
    if (await standingFile(root, path) && !(entry && await standsAs(root, path, entry, objects.get(path), signal))) held.push(path);
  }
  return held;
}

/** Puts in place the large files of the version `ref`, this checkout's last, that never stood here: an install of a
 * release before rc.145 left out each file any machine had held back. Git's index names such a file with no size or time,
 * which it has of every file it once found as named. A missing one, or one still as an earlier version had it, takes the
 * version's contents; anything else there is a change made here. Returns their paths. */
export async function restoreLeftOutGitLfs(root: string, ref: string, signal?: AbortSignal): Promise<string[]> {
  // `:<old mode> <mode> <index blob> <zeros> <status>`, then the path: every file whose size or time is not the index's.
  const fields = text(await git(root, ['diff-files', '--raw', '--no-abbrev', '--no-renames', '-z'], {}, undefined, signal)).split('\0');
  const differing = new Map<string, string>();
  for (let at = 0; at + 1 < fields.length; at += 2) differing.set(fields[at + 1] ?? '', fields[at]?.split(' ')[2] ?? '');
  if (!differing.size) return [];
  const files = await pointerFiles(root, [...await tree(root, ref, signal)].filter(([path, entry]) => differing.get(path) === entry.oid), signal);
  if (!files.length) return [];
  const listed = text(await git(root, ['--literal-pathspecs', 'ls-files', '--debug', '-z', '--', ...files.map(file => file.path)], {}, undefined, signal));
  // Each path, then lines of what the index knows of it.
  const unseen = new Set([...listed.matchAll(/([^\0]+)\0((?: {2}[^\n]*\n)+)/gu)].filter(([, , known = '']) => /^ {2}mtime: 0:0$/mu.test(known) && /^ {2}size: 0\t/mu.test(known)).map(([, path]) => path));
  const written: { path: string; oid: string }[] = [];
  for (const { path, entry, object } of files) {
    if (!unseen.has(path)) continue;
    if (await standingFile(root, path)) {
      if (await standsAs(root, path, entry, object, signal)) continue;
      const raw = text(await git(root, ['--literal-pathspecs', 'log', '--format=', '--raw', '--no-abbrev', '--no-renames', '-m', '-z', ref, '--', path], {}, undefined, signal)).split('\0');
      const blobs = [...new Set(raw.flatMap(field => field.startsWith(':') ? field.split(' ').slice(2, 4) : []))].filter(oid => oid !== entry.oid && !/^0+$/u.test(oid));
      const known = await pointersIn(root, blobs, signal);
      let earlier = false;
      for (const oid of blobs) if (await standsAs(root, path, { ...entry, oid }, known.get(oid), signal)) { earlier = true; break; }
      if (!earlier) continue;
    }
    const file = resolve(root, path), payload = await cached(root, object, signal);
    await mkdir(dirname(file), { recursive: true });
    // Without its contents here it stands as its pointer, which the next install fills in (`checkoutGitLfs`).
    await writeFile(file, payload ? createReadStream(payload) : await git(root, ['cat-file', 'blob', entry.oid], {}, undefined, signal), { mode: entry.mode === '100755' ? 0o755 : 0o644 });
    written.push({ path, oid: entry.oid });
  }
  await refreshIndexStat(root, written, signal);
  if (written.length) console.info(JSON.stringify({ event: 'git_lfs_left_out_restored', files: written.map(file => file.path) }));
  return written.map(file => file.path);
}

/** A local-only tree for patch preimages; hydrated payloads are never checkpoint parents. `standing`: the tree describes
 * the files now on disk, so one left as its pointer is that pointer, whether or not its payload has arrived since. */
export async function gitLfsWorktreeTree(root: string, ref: string, otherRef: string, protectedPaths: readonly string[], standing: boolean, signal?: AbortSignal): Promise<string> {
  const run = (at: string, args: string[], env?: Record<string, string>) => git(at, args, env, undefined, signal);
  const entries = await tree(root, ref, signal);
  const other = await tree(root, otherRef, signal);
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-lfs-delta-'));
  const env = { GIT_INDEX_FILE: join(temporary, 'index') };
  try {
    await run(root, ['read-tree', ref], env);
    const differing = [...entries].filter(([path, entry]) => !protectedPaths.includes(path) && other.get(path)?.oid !== entry.oid);
    for (const { path, entry, object } of await pointerFiles(root, differing, signal)) {
      const payload = await cached(root, object, signal);
      if (!payload || (standing && await holdsPointer(root, path, object))) continue;
      const oid = text(await run(root, ['hash-object', '-w', '--no-filters', '--', payload])).trim();
      await run(root, ['update-index', '--add', '--cacheinfo', entry.mode, oid, path], env);
    }
    return text(await run(root, ['write-tree'], env)).trim();
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** Replaces committed LFS pointers in the worktree with their cached payloads. Paths whose objects are missing stay
 * their pointer files: they are returned, and listed (`gitLfsPointerFiles`) until a later call replaces them. */
export async function checkoutGitLfs(root: string, ref: string, protectedPaths?: readonly string[], signal?: AbortSignal): Promise<string[]> {
  await requireGitLfs();
  const written: Array<{ path: string; oid: string }> = [];
  const leftAsPointers: string[] = [];
  for (const { path, entry, object } of await pointerFiles(root, [...await tree(root, ref, signal)].filter(([path]) => !protectedPaths?.includes(path)), signal)) {
    if (protectedPaths) {
      const current = parseGitLfsPointer(await readFile(resolve(root, path)));
      // Cache synchronization must not replace hydrated or concurrently edited
      // local content. Only the exact newly installed pointer is hydrated.
      if (!current || current.oid !== object.oid || current.size !== object.size) continue;
    }
    const cachedPath = await cached(root, object, signal);
    if (!cachedPath) {
      leftAsPointers.push(path);
      continue;
    }
    await writeFile(resolve(root, path), createReadStream(cachedPath));
    written.push({ path, oid: entry.oid });
  }
  await refreshIndexStat(root, written, signal);
  return gitLfsPointerFiles(root, leftAsPointers);
}

/** The files of the checkout that hold their LFS pointer because its object could not be downloaded; `left` replaces the
 * list. */
export async function gitLfsPointerFiles(root: string, left?: string[]): Promise<string[]> {
  const list = resolve(root, text(await git(root, ['rev-parse', '--git-path', 'gitspace-lfs-pointers.json'])).trim());
  if (left) {
    if (left.length) await writeFile(list, JSON.stringify(left));
    else await rm(list, { force: true });
    return left;
  }
  try { return z.string().array().parse(JSON.parse(await readFile(list, 'utf8'))); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Writing an LFS payload over its pointer leaves the index's stat for the pointer, and git reports a file whose size
 * differs from that stat as modified without reading it. Re-adding each path through the LFS filter stores the same
 * pointer blob with the new stat. Only paths whose index entry is that pointer are touched: a staged change stays. */
async function refreshIndexStat(root: string, written: readonly { path: string; oid: string }[], signal?: AbortSignal): Promise<void> {
  if (!written.length) return;
  const indexed = new Map<string, string>();
  const listing = text(await git(root, ['ls-files', '-s', '-z', '--', ...written.map(file => file.path)], {}, undefined, signal));
  for (const record of listing.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [, oid, stage] = record.slice(0, tab).split(' ');
    if (oid && stage === '0') indexed.set(record.slice(tab + 1), oid);
  }
  const paths = written.filter(file => indexed.get(file.path) === file.oid).map(file => file.path);
  if (paths.length) await git(root, ['update-index', '-q', '-z', '--stdin'], {}, paths.join('\0') + '\0', signal);
}

/** Lets Git's index know the size and time of the large files an install wrote, those of `ref` that `previous` has not:
 * a file it knows, and only then misses, was deleted here (`restoreLeftOutGitLfs`). One changed since stays unknown. */
export async function noteInstalledGitLfs(root: string, previous: string, ref: string, protectedPaths: readonly string[], signal?: AbortSignal): Promise<void> {
  const before = await tree(root, previous, signal);
  const files = await pointerFiles(root, [...await tree(root, ref, signal)].filter(([path, entry]) => before.get(path)?.oid !== entry.oid && !protectedPaths.includes(path)), signal);
  if (!files.length) return;
  const indexed = new Set(text(await git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', ...files.map(file => file.path)], {}, undefined, signal)).split('\0'));
  const paths = files.filter(file => indexed.has(file.path)).map(file => `${file.path}\0`).join('');
  if (paths) await git(root, ['--literal-pathspecs', 'add', '--refresh', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul'], {}, paths, signal);
}

export async function gitLfsRestoreReceipt(root: string, action: 'read' | 'clear' | GitLfsRestored[]): Promise<GitLfsRestored[] | undefined> {
  const path = resolve(root, text(await git(root, ['rev-parse', '--git-path', 'gitspace-lfs-restored.json'])).trim());
  if (action === 'clear') { await rm(path, { force: true }); return; }
  if (action !== 'read') { await writeFile(path, JSON.stringify(action)); return action; }
  try { return GitLfsRestoredSchema.array().parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}
