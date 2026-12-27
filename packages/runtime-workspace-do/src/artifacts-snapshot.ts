import { Result, TaggedError } from 'better-result';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime/workspace-controls';
import { z } from 'zod';
import { hasSnapshotConflictMarkers, isCleanSnapshotContent, isSnapshotTextEntry, MACHINE_COPY, readSnapshotText } from './artifacts-merge.js';
import { artifactsPushRefusal, collectBytes, sameGitLfsSnapshot, smallerArtifactsPush, streamBytes } from '@gitspace/protocol-workspace';

export type RuntimeGitCheckpoint = z.infer<typeof RuntimeGitCheckpointSchema>;
export type SnapshotMutation = { path: string; content: Uint8Array | null; mode?: string; oid?: string; type?: 'blob' | 'commit' };
export type WriteSnapshotInput = { repository: string; workspaceId: string; previous: RuntimeGitCheckpoint; mutations: SnapshotMutation[]; /** Edit-history message for the tool change; absent for merges and system snapshots. */ message?: string; signal?: AbortSignal; machine?: RuntimeGitCheckpoint; indexMutations?: SnapshotMutation[]; trackedMutations?: SnapshotMutation[]; conflicts?: string[]; forcePublication?: boolean; /** Called with each step's name as it ends; the caller times the steps. */ mark?: (step: string) => void; /** Told the result just before the checkpoint ref moves to it, so a caller that stops then can still say what it is. */ planned?: (checkpoint: RuntimeGitCheckpoint) => void; /** Commits and trees earlier writes read or published, read here before the repository. */ objects?: SnapshotObjects; /** The result's trees, already in the repository: a machine
 * publication onto an unchanged cloud adopts the machine's trees instead of rebuilding them from mutations. */ adopt?: { worktreeTree: string; indexTree: string; trackedTree: string } };
type SnapshotCommit = Pick<ArtifactsCommitMetadata, 'treeHash' | 'committedAt'>;
const SnapshotTreeSchema = z.array(z.object({ name: z.string(), mode: z.string(), hash: z.string(), type: z.enum(['tree', 'blob', 'symlink', 'gitlink', 'exec']) }));
const SnapshotCommitSchema = z.object({ treeHash: z.string(), committedAt: z.number() });
/** A tree whose stored form is longer than this stays in memory only: a row must fit SQLite's value limit. */
const SNAPSHOT_OBJECT_ROW_LIMIT = 256 * 1024;
/** Stored objects, trees and commits together, are pruned to the newest twice `limit` after this many are added. */
const SNAPSHOT_OBJECT_PRUNE_EVERY = 256;
/** The commits and trees a workspace's snapshot writes read and publish, kept between writes by object id: a Git object
 * never changes, and one write's commits and trees are where the next write starts. Past `limit` of either in memory,
 * the oldest goes. Given a Durable Object's storage, they also outlive the object's sleep: a miss reads the stored
 * copy, and the newest twice `limit` stay stored. */
export class SnapshotObjects {
  private readonly trees = new Map<string, ArtifactsTreeEntry[]>();
  private readonly commits = new Map<string, SnapshotCommit>();
  private added = 0;
  constructor(private readonly stored?: { storage: Pick<DurableObjectStorage, 'sql'>; repository: string }, private readonly limit = 2048) {
    if (!stored) return;
    stored.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_snapshot_objects(repository TEXT NOT NULL, oid TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(repository, oid))');
    this.prune();
  }
  tree(oid: string): ArtifactsTreeEntry[] | undefined { return this.read(this.trees, 'tree', oid, SnapshotTreeSchema); }
  commit(oid: string): SnapshotCommit | undefined { return this.read(this.commits, 'commit', oid, SnapshotCommitSchema); }
  keepTree(oid: string, entries: ArtifactsTreeEntry[]): void { this.keep(this.trees, 'tree', oid, entries); }
  keepCommit(oid: string, commit: SnapshotCommit): void { this.keep(this.commits, 'commit', oid, { treeHash: commit.treeHash, committedAt: commit.committedAt }); }
  private read<T>(map: Map<string, T>, kind: string, oid: string, schema: z.ZodType<T>): T | undefined {
    const kept = map.get(oid);
    if (kept !== undefined || !this.stored) return kept;
    const row = this.stored.storage.sql.exec<{ value: string }>('SELECT value FROM runtime_snapshot_objects WHERE repository=? AND oid=? AND kind=?', this.stored.repository, oid, kind).toArray()[0];
    if (!row) return undefined;
    const value = schema.parse(JSON.parse(row.value));
    this.remember(map, oid, value);
    return value;
  }
  private keep<T>(map: Map<string, T>, kind: string, oid: string, value: T): void {
    const known = map.has(oid);
    this.remember(map, oid, value);
    // An object in memory was stored when it was first kept or read.
    if (!this.stored || known) return;
    const encoded = JSON.stringify(value);
    if (encoded.length > SNAPSHOT_OBJECT_ROW_LIMIT) return;
    this.stored.storage.sql.exec('INSERT OR IGNORE INTO runtime_snapshot_objects(repository,oid,kind,value) VALUES(?,?,?,?)', this.stored.repository, oid, kind, encoded);
    if (++this.added % SNAPSHOT_OBJECT_PRUNE_EVERY === 0) this.prune();
  }
  private remember<T>(map: Map<string, T>, oid: string, value: T): void {
    map.delete(oid);
    map.set(oid, value);
    if (map.size > this.limit) map.delete(map.keys().next().value!);
  }
  private prune(): void {
    this.stored?.storage.sql.exec('DELETE FROM runtime_snapshot_objects WHERE rowid IN (SELECT rowid FROM runtime_snapshot_objects ORDER BY rowid DESC LIMIT -1 OFFSET ?)', this.limit * 2);
  }
}
export interface ArtifactsFetch { (input: string, init?: RequestInit): Promise<Response> }
/** `unarrived`: Artifacts answered that it does not hold the commits of the machine's snapshot. */
export class ArtifactsSnapshotError extends TaggedError('ArtifactsSnapshotError')<{ operation: string; message: string; certainty: 'not-published' | 'unknown'; unarrived?: true }> {}
/** Credentials for Git over HTTPS: Artifacts takes a bearer token; GitHub takes an installation token as Basic
 * `x-access-token:<token>`. Null reads a public remote. */
export type GitHttpAuth = { kind: 'bearer'; token: string } | { kind: 'basic'; username: string; password: string };

/** An origin refused ref discovery; 401/403/404 from a credential-free request mean it needs credentials GitSpace does not hold. */
export class GitDiscoveryError extends Error {
  constructor(readonly status: number) { super(`Git discovery failed (${status})`); }
  get needsCredentials(): boolean { return this.status === 401 || this.status === 403 || this.status === 404; }
}

/** The repository a push goes to refused ref discovery, before anything was sent. Apart from GitDiscoveryError, which is about an origin's credentials. */
export class GitPushDiscoveryError extends Error {
  constructor(readonly status: number) { super(`Git discovery failed (${status})`); }
  get refused(): boolean { return this.status === 401 || this.status === 403 || this.status === 404; }
}

/** A failed Git HTTP response as a message: its status and the start of its body, the server's own reason (Artifacts
 * answers a failed upload-pack with 500 and a text body). */
async function gitHttpFailure(operation: string, response: Response): Promise<string> {
  const reason = await response.text().then(text => text.trim().slice(0, 300), () => '');
  return `${operation} failed (${response.status})${reason ? `: ${reason}` : ''}`;
}

/** Credentials travel only in headers, on every request of a transfer; never in the remote URL, which must be a
 * plain HTTPS repository root. */
function gitRemote(url: string): URL {
  const remote = new URL(url);
  if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Invalid Artifacts Git remote');
  return remote;
}
/** The request headers carrying Git HTTP credentials; none for a public remote. */
export function gitAuthorizationHeaders(auth: GitHttpAuth | null): Record<string, string> {
  if (auth === null) return {};
  if (auth.kind === 'bearer') return { Authorization: `Bearer ${auth.token}` };
  // RFC 7617: the user-pass is UTF-8 octets; btoa encodes one octet per character.
  return { Authorization: `Basic ${btoa(String.fromCharCode(...encoder.encode(`${auth.username}:${auth.password}`)))}` };
}

export function validateSnapshotPath(path: string): void {
  if (!path || path.length > 4096 || path.split('/').length > 128 || path.includes('\\') || path.includes('\0') || path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('Invalid repository-relative path');
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const zero = '0'.repeat(40);
function packet(text: string): Uint8Array {
  const bytes = encoder.encode(text);
  return encoder.encode((bytes.length + 4).toString(16).padStart(4, '0') + text);
}
function packets(bytes: Uint8Array): string[] {
  const result: string[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const prefix = decoder.decode(bytes.subarray(offset, offset + 4));
    if (!/^[0-9a-f]{4}$/u.test(prefix)) throw new Error('Invalid Git packet header');
    const size = Number.parseInt(prefix, 16);
    offset += 4;
    if (size <= 2) continue;
    if (size < 4 || offset + size - 4 > bytes.length) throw new Error('Truncated Git packet');
    result.push(decoder.decode(bytes.subarray(offset, offset + size - 4)));
    offset += size - 4;
  }
  return result;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
/** Race a promise against `signal` so a hung fetch/body read that ignores AbortSignal still unwinds immediately. */
function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted')));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted')));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** Idle-progress watchdog that aborts `controller` if no `touch()` arrives within `idleTimeoutMs`. */
function createIdleWatchdog(controller: AbortController, idleTimeoutMs: number, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };
  const touch = () => {
    clear();
    if (controller.signal.aborted || !(idleTimeoutMs > 0) || !Number.isFinite(idleTimeoutMs)) return;
    timer = setTimeout(() => {
      timer = undefined;
      controller.abort(new Error(`${label} stalled for ${Math.max(1, Math.round(idleTimeoutMs / 1000))} s without progress`));
    }, idleTimeoutMs);
  };
  return { touch, clear };
}

/** Only newly written objects are packed. Existing objects remain on the server. A streamed pack (a transfer from
 * another repository) is sent as it arrives, never held. */
export async function publishSnapshotPack(input: { remote: string; auth: GitHttpAuth; ref: string; previous: string | 'replace'; commit: string; pack: Uint8Array | ReadableStream<Uint8Array>; shallow?: readonly string[]; signal?: AbortSignal; onPublicationState?: (certainty: ArtifactsSnapshotError['certainty']) => void; onProgress?: () => void }, request: ArtifactsFetch = fetch): Promise<void> {
  const remote = gitRemote(input.remote);
  const headers = gitAuthorizationHeaders(input.auth);
  const base = remote.href.replace(/\/$/u, '');
  input.onProgress?.();
  const advertised = await raceSignal(request(`${base}/info/refs?service=git-receive-pack`, { headers, signal: input.signal, redirect: 'manual' }), input.signal);
  if (!advertised.ok) throw new GitPushDiscoveryError(advertised.status);
  input.onProgress?.();
  let old = zero;
  let capabilities: string[] = [];
  for (const line of packets(new Uint8Array(await raceSignal(advertised.arrayBuffer(), input.signal)))) {
    if (line.startsWith('#')) continue;
    const [reference = '', caps] = line.trimEnd().split('\0');
    if (caps !== undefined) capabilities = caps.split(' ');
    const [oid, ref] = reference.split(' ');
    if (ref === input.ref && oid && /^[0-9a-f]{40}$/u.test(oid)) old = oid;
  }
  if (old === input.commit) { input.onPublicationState?.('unknown'); return; }
  if (input.previous !== 'replace' && old !== zero && old !== input.previous) throw new Error(`Snapshot conflict: checkpoint ref has advanced (${input.ref} is at ${old}; this write starts from ${input.previous} and publishes ${input.commit})`);
  if (!capabilities.includes('report-status')) throw new Error('Git server does not support report-status');
  const shallow = [...new Set(input.shallow)];
  if (shallow.some(oid => !/^[0-9a-f]{40}$/u.test(oid))) throw new Error('Invalid Git shallow boundary');
  const commands = concatBytes([...shallow.map(oid => packet(`shallow ${oid}\n`)), packet(`${old} ${input.commit} ${input.ref}\0report-status\n`), encoder.encode('0000')]);
  const body = input.pack instanceof Uint8Array
    ? concatBytes([commands, input.pack])
    : input.pack.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        start(controller) { controller.enqueue(commands); input.onProgress?.(); },
        transform(chunk, controller) { input.onProgress?.(); controller.enqueue(chunk); },
      }));
  input.signal?.throwIfAborted();
  input.onPublicationState?.('unknown');
  input.onProgress?.();
  const response = await raceSignal(request(`${base}/git-receive-pack`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-git-receive-pack-request', Accept: 'application/x-git-receive-pack-result' }, body, signal: input.signal, redirect: 'manual' }), input.signal);
  if (!response.ok) throw new Error(await raceSignal(gitHttpFailure('Git push', response), input.signal));
  input.onProgress?.();
  const status = packets(new Uint8Array(await raceSignal(response.arrayBuffer(), input.signal))).map(line => line.trimEnd());
  if (status.some(line => line.startsWith(`ng ${input.ref} `)) && !status.includes(`ok ${input.ref}`)) input.onPublicationState?.('not-published');
  if (!status.includes('unpack ok') || !status.includes(`ok ${input.ref}`)) throw new Error(`Git push rejected: ${status.join('; ')}`);
}

/** A ref update whose commit the repository already holds sends a pack with no objects. */
export async function publishRef(input: { remote: string; auth: GitHttpAuth; ref: string; previous: string | null; commit: string; signal?: AbortSignal }, request: ArtifactsFetch = fetch): Promise<void> {
  const header = new Uint8Array([...encoder.encode('PACK'), 0, 0, 0, 2, 0, 0, 0, 0]);
  const pack = new Uint8Array(header.length + 20);
  pack.set(header); pack.set(new Uint8Array(await crypto.subtle.digest('SHA-1', header)), header.length);
  await publishSnapshotPack({ remote: input.remote, auth: input.auth, ref: input.ref, previous: input.previous ?? zero, commit: input.commit, pack, signal: input.signal ?? AbortSignal.timeout(15_000) }, request);
}

/** Deletes every ref the repository advertises that `keep` rejects, each only from the commit advertised for it, in
 * one push without a pack. With none to delete, only the advertisement is read. */
export async function deleteRefsExcept(input: { remote: string; auth: GitHttpAuth; keep: (ref: string) => boolean }, request: ArtifactsFetch = fetch): Promise<void> {
  const base = gitRemote(input.remote).href.replace(/\/$/u, '');
  const headers = gitAuthorizationHeaders(input.auth);
  const signal = AbortSignal.timeout(15_000);
  const advertised = await request(`${base}/info/refs?service=git-receive-pack`, { headers, signal, redirect: 'manual' });
  if (!advertised.ok) throw new Error(`Git discovery failed (${advertised.status})`);
  if (!advertised.body) throw new Error('Git discovery returned no advertisement');
  const doomed = new Map<string, string>();
  let capabilities: string[] = [];
  for (const line of packets(await collectBytes(streamBytes(advertised.body, signal), 1024 * 1024))) {
    if (line.startsWith('#')) continue;
    const [reference = '', caps] = line.trimEnd().split('\0');
    if (caps !== undefined) capabilities = caps.split(' ');
    const [oid, ref] = reference.split(' ');
    if (oid && ref?.startsWith('refs/') && /^[0-9a-f]{40}$/u.test(oid) && !input.keep(ref)) doomed.set(ref, oid);
  }
  if (!doomed.size) return;
  if (!capabilities.includes('report-status') || !capabilities.includes('delete-refs')) throw new Error('Git server does not support deleting refs');
  const commands = [...doomed].map(([ref, oid], index) => packet(`${oid} ${zero} ${ref}${index ? '' : '\0report-status delete-refs'}\n`));
  const response = await request(`${base}/git-receive-pack`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-git-receive-pack-request', Accept: 'application/x-git-receive-pack-result' }, body: concatBytes([...commands, encoder.encode('0000')]), signal, redirect: 'manual' });
  if (!response.ok) throw new Error(await gitHttpFailure('Git push', response));
  const status = packets(new Uint8Array(await response.arrayBuffer())).map(line => line.trimEnd());
  if (!status.includes('unpack ok') || [...doomed.keys()].some(ref => !status.includes(`ok ${ref}`))) throw new Error(`Git ref deletion rejected: ${status.join('; ')}`);
}

async function readGitDiscovery(remote: URL, headers: Record<string, string>, request: ArtifactsFetch) {
  const signal = AbortSignal.timeout(15_000);
  const advertised = await request(`${remote.href.replace(/\/$/u, '')}/info/refs?service=git-upload-pack`, { headers, signal, redirect: 'manual' });
  if (!advertised.ok) throw new GitDiscoveryError(advertised.status);
  if (!advertised.body) throw new Error('Git discovery returned no advertisement');
  return packets(await collectBytes(streamBytes(advertised.body, signal), 64 * 1024)).filter(line => !line.startsWith('#'));
}

/** Advertised refs, optionally narrowed by protocol v2 ls-refs; peeled tags use `<tag>^{}`. */
export async function readAdvertisedRefs(input: { remote: string; auth: GitHttpAuth | null; refPrefix?: string }, request: ArtifactsFetch = fetch): Promise<Map<string, string>> {
  const remote = gitRemote(input.remote);
  if (input.refPrefix !== undefined && (!input.refPrefix || /[\0\r\n]/u.test(input.refPrefix))) throw new Error('Invalid Git ref prefix');
  const base = remote.href.replace(/\/$/u, '');
  const headers = gitAuthorizationHeaders(input.auth);
  if (input.refPrefix !== undefined) headers['Git-Protocol'] = 'version=2';
  const signal = AbortSignal.timeout(15_000);
  let lines = await readGitDiscovery(remote, headers, request);
  const version2 = lines[0]?.trimEnd() === 'version 2';
  if (version2) {
    if (!lines.some(line => line.trimEnd().split('=')[0] === 'ls-refs')) throw new Error('Git server does not support ls-refs');
    const parts = [packet('command=ls-refs\n'), encoder.encode('0001'), packet('peel\n')];
    if (input.refPrefix !== undefined) parts.push(packet(`ref-prefix ${input.refPrefix}\n`));
    parts.push(encoder.encode('0000'));
    const response = await request(`${base}/git-upload-pack`, {
      method: 'POST', headers: { ...headers, 'Git-Protocol': 'version=2', 'Content-Type': 'application/x-git-upload-pack-request', Accept: 'application/x-git-upload-pack-result' },
      body: concatBytes(parts), signal, redirect: 'manual',
    });
    if (!response.ok) throw new GitDiscoveryError(response.status);
    if (!response.body) throw new Error('Git discovery returned no advertisement');
    lines = packets(await collectBytes(streamBytes(response.body, signal), 64 * 1024));
  }
  // A v0-only origin returns its advertisement directly. It must fit the same bound;
  // neither a refused v2 negotiation nor an oversized response triggers an unbounded retry.
  const refs = new Map<string, string>();
  for (const line of lines) {
    const [oid, ref, ...attributes] = (line.trimEnd().split('\0')[0] ?? '').split(' ');
    if (!oid || !ref || !/^[0-9a-f]{40}$/u.test(oid) || (input.refPrefix !== undefined && !ref.startsWith(input.refPrefix))) continue;
    refs.set(ref, oid);
    if (version2) {
      const peeled = attributes.find(attribute => attribute.startsWith('peeled:'))?.slice('peeled:'.length);
      if (peeled && /^[0-9a-f]{40}$/u.test(peeled)) refs.set(`${ref}^{}`, peeled);
    }
  }
  return refs;
}

const PACK_SIGNATURE = encoder.encode('PACK');

/** A response body read packet by packet as it arrives, buffering only what the next packet needs. */
class PacketReader {
  private buffered: Uint8Array = new Uint8Array(0);
  constructor(private readonly chunks: AsyncGenerator<Uint8Array>) {}

  /** The next `size` bytes without consuming them, or null when the body ends first. */
  async peek(size: number): Promise<Uint8Array | null> {
    while (this.buffered.length < size) {
      const next = await this.chunks.next();
      if (next.done) return null;
      this.buffered = this.buffered.length ? concatBytes([this.buffered, next.value]) : next.value;
    }
    return this.buffered.subarray(0, size);
  }

  /** The next packet's declared length (0 flush, 1 delimiter, 2 response end) and its payload. */
  async packet(): Promise<{ size: number; payload: Uint8Array }> {
    const prefix = await this.peek(4);
    if (prefix === null || !/^[0-9a-f]{4}$/u.test(decoder.decode(prefix))) throw new Error('Git fetch did not return a complete pack');
    const size = Number.parseInt(decoder.decode(prefix), 16);
    if (size === 3) throw new Error('Git fetch did not return a complete pack');
    const end = Math.max(size, 4);
    if (await this.peek(end) === null) throw new Error('Git fetch did not return a complete pack');
    const payload = this.buffered.subarray(4, end);
    this.buffered = this.buffered.subarray(end);
    return { size, payload };
  }

  /** Buffered bytes, then the body's chunks as they arrive; null at its end. A v0 pack is not packetized. */
  async raw(): Promise<Uint8Array | null> {
    if (this.buffered.length) {
      const chunk = this.buffered;
      this.buffered = new Uint8Array(0);
      return chunk;
    }
    const next = await this.chunks.next();
    return next.done ? null : next.value;
  }
}

/** v2 carries shallow-info separately and always sidebands its packfile. We send done,
 * so acknowledgments are omitted; no URI, wanted-ref, or sideband-all section was requested. `declared` are the client's
 * declared shallow commits: a limited-depth fetch may unshallow them. */
async function readVersion2Preamble(reader: PacketReader, boundaries: Set<string>, declared: Set<string>): Promise<void> {
  let section: 'header' | 'shallow-info' = 'header';
  for (;;) {
    const { size, payload } = await reader.packet();
    if (size === 1 && section === 'shallow-info') { section = 'header'; continue; }
    if (size < 5) throw new Error('Incomplete Git v2 fetch response');
    const line = decoder.decode(payload);
    if (section === 'shallow-info') {
      const boundary = /^(shallow|unshallow) ([0-9a-f]{40})\n?$/u.exec(line);
      if (!boundary) throw new Error('Invalid Git shallow-info');
      if (boundary[1] === 'shallow') boundaries.add(boundary[2]!);
      else if (!boundaries.delete(boundary[2]!) && !declared.has(boundary[2]!)) throw new Error('Unexpected Git unshallow boundary');
      continue;
    }
    if (line === 'packfile\n') return;
    if (line !== 'shallow-info\n') throw new Error('Unexpected Git v2 fetch section');
    section = 'shallow-info';
  }
}

/** No side-band or multi_ack: only shallow metadata, its flush, and plain ACK/NAK packets can precede the raw pack. */
async function readVersion0Preamble(reader: PacketReader, boundaries: Set<string>, haves: Set<string>): Promise<void> {
  let acknowledgments = 0;
  for (;;) {
    const next = await reader.peek(4);
    if (next !== null && PACK_SIGNATURE.every((byte, index) => next[index] === byte)) break;
    const { size, payload } = await reader.packet();
    if (size === 0) continue;
    if (size < 8 || size > 55) throw new Error('Git fetch did not return a complete pack');
    const line = decoder.decode(payload);
    const boundary = /^(shallow|unshallow) ([0-9a-f]{40})\n?$/u.exec(line);
    if (boundary) {
      if (boundary[1] === 'shallow') boundaries.add(boundary[2]!);
      else boundaries.delete(boundary[2]!);
    } else if (++acknowledgments > haves.size + 1 || (line !== 'NAK\n' && (!/^ACK [0-9a-f]{40}\n$/u.test(line) || !haves.has(line.slice(4, -1))))) {
      throw new Error('Git fetch did not return a complete pack');
    }
  }
  if (acknowledgments === 0) throw new Error('Git fetch did not return a complete pack');
}

/** The pack bytes alone, demultiplexed from the v2 sideband or passed through from v0, as they arrive. A pack that
 * does not start with its signature or ends before its header fails the stream, and with it any push reading it. */
function packStream(reader: PacketReader, chunks: AsyncGenerator<Uint8Array>, version2: boolean): ReadableStream<Uint8Array> {
  let received = 0;
  const next = async (): Promise<Uint8Array | null> => {
    if (!version2) return reader.raw();
    for (;;) {
      const { size, payload } = await reader.packet();
      if (size === 0) {
        // The flush ends the packfile section; only a response-end packet may follow it.
        if (await reader.peek(1) !== null && ((await reader.packet()).size !== 2 || await reader.peek(1) !== null)) throw new Error('Incomplete Git v2 fetch response');
        return null;
      }
      if (size < 5) throw new Error('Incomplete Git v2 fetch response');
      if (payload[0] === 1) return payload.subarray(1);
      if (payload[0] === 3) throw new Error(`Git fetch failed: ${decoder.decode(payload.subarray(1))}`);
      if (payload[0] !== 2) throw new Error('Invalid Git pack sideband');
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const chunk = await next();
          if (chunk === null) {
            if (received < 12) throw new Error('Git fetch did not return a complete pack');
            controller.close();
            return;
          }
          for (let index = 0; received + index < PACK_SIGNATURE.length && index < chunk.length; index++) {
            if (chunk[index] !== PACK_SIGNATURE[received + index]) throw new Error('Git fetch did not return a complete pack');
          }
          received += chunk.length;
          if (!chunk.length) continue;
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
        void chunks.return(undefined).catch(() => undefined);
        throw error;
      }
    },
    cancel() { void chunks.return(undefined).catch(() => undefined); },
  });
}

/** What a copy tells the source the destination holds: `haves`, and the `boundaries` below which it may hold nothing.
 * `disjoint`: the destination's history continues below the window, and the source holds none of where it does. */
export type CopyNegotiation = { haves: readonly string[]; boundaries: readonly string[]; disjoint: boolean };
/** Destination commits a copy reads to negotiate, newest first (capped at Artifacts' 1000-entry log page). */
export const NEGOTIATION_WINDOW = 1000;
const NEGOTIATION_HAVES = 64;

/** Pick up to `NEGOTIATION_HAVES` commits spanning the full window: the newest 16 consecutively, then exponentially
 * strided commits across the rest (always including the window's tail) so PRs branched hundreds of commits back still
 * hit a common have instead of forcing a full-history pack. */
function selectNegotiationHaves(window: readonly { hash: string }[]): string[] {
  if (window.length <= NEGOTIATION_HAVES) return window.map(entry => entry.hash);
  const indices = new Set<number>();
  for (let i = 0; i < 16; i++) indices.add(i);
  indices.add(window.length - 1);
  const remaining = NEGOTIATION_HAVES - indices.size;
  const span = window.length - 1 - 16;
  for (let step = 1; step <= remaining; step++) {
    const idx = 16 + Math.floor((span * (step * step)) / (remaining * remaining));
    indices.add(Math.min(idx, window.length - 1));
  }
  return [...indices].sort((a, b) => a - b).map(i => window[i]!.hash);
}

/** What a copy tells the source from the destination's newest commits (`log` order, at most `NEGOTIATION_WINDOW`): up to
 * `NEGOTIATION_HAVES` commits spanning the window are haves, and each commit whose parent is outside the window is a
 * boundary. That is where the destination's history stops (a machine seed's base, a shallow copy's cut; Artifacts
 * advertises none), or the window's edge, which costs at most objects the destination already holds. Without boundaries
 * a source omits every object older history holds (SIMPLIFICATION 55). Declaring each have a boundary instead made
 * GitHub ignore the haves unless one was in the copied commit's history, so a switch to a diverged branch sent its
 * whole history (139). A boundary is declared only where `sourceHolds` one of its parents outside the window: below a
 * commit the source holds no parent of, it has no history to omit objects from. Artifacts drops a have declared shallow
 * from a request that deepens, which a copy falls back to (`transferCommit`): measured 2026-11-28 on an 870 MB
 * monorepo, a destination holding only the source's shallow root got 173 MB with the root declared and 39 MB without. */
export async function copyNegotiation(window: readonly { hash: string; parents: readonly string[] }[], sourceHolds: (commit: string) => Promise<boolean>): Promise<CopyNegotiation> {
  const listed = new Set(window.map(entry => entry.hash));
  const edges = (await Promise.all(window.map(async entry => {
    const outside = entry.parents.filter(parent => !listed.has(parent));
    return outside.length ? [{ hash: entry.hash, held: (await Promise.all(outside.map(sourceHolds))).some(Boolean) }] : [];
  }))).flat();
  const boundaries = edges.filter(edge => edge.held).map(edge => edge.hash);
  return { haves: selectNegotiationHaves(window), boundaries, disjoint: edges.length > 0 && boundaries.length === 0 };
}

/** A source's upload-pack refused a pack request. `limitable`: it answered 5xx to a request carrying haves without a
 * depth, which Artifacts does when the history walk the request needs is too long (`transferCommit`). */
class GitFetchError extends Error {
  constructor(message: string, readonly limitable: boolean) { super(message); }
}

type CommitPack = { shallow: string[]; limited: boolean; pack: ReadableStream<Uint8Array> };

/** Requests the reachable graph of `commit` without thin packs, with the destination's `negotiation`. A source that
 * cannot take shallow lines gets no haves: without the boundaries it would omit objects only older history holds. With
 * no haves, or with `limit`, history is limited to `depth` commits from `commit` when the source takes shallow lines
 * (`limited`); GitHub ignores every have in a request that deepens, so one with haves deepens only with `limit`. The
 * source reports where it cut, and its shallow boundaries precede its pack, so they are known before the first pack
 * byte is forwarded. */
async function openCommitPack(input: { remote: string; auth: GitHttpAuth | null; commit: string; negotiation: CopyNegotiation; depth: number; limit: boolean; signal: AbortSignal; idleTimeoutMs?: number; onProgress?: () => void }, request: ArtifactsFetch): Promise<CommitPack> {
  const remote = gitRemote(input.remote);
  if (!/^[0-9a-f]{40}$/u.test(input.commit)) throw new Error('Invalid Git commit');
  const { haves: offered, boundaries: stops } = input.negotiation;
  if (offered.length > NEGOTIATION_HAVES || stops.length > NEGOTIATION_WINDOW || [...offered, ...stops].some(oid => !/^[0-9a-f]{40}$/u.test(oid))) throw new Error('Invalid Git negotiation commits');
  if (!Number.isSafeInteger(input.depth) || input.depth < 1) throw new Error('Invalid Git history depth');
  input.onProgress?.();
  const discovery = await raceSignal(readGitDiscovery(remote, { ...gitAuthorizationHeaders(input.auth), 'Git-Protocol': 'version=2' }, request), input.signal);
  input.onProgress?.();
  const version2 = discovery[0]?.trimEnd() === 'version 2';
  const boundaries = new Set<string>();
  let shallowCapable: boolean;
  if (version2) {
    const capability = discovery.find(line => line.trimEnd().split('=')[0] === 'fetch');
    if (!capability) throw new Error('Git server does not support fetch');
    shallowCapable = (capability.trimEnd().split('=')[1]?.split(' ') ?? []).includes('shallow');
  } else {
    shallowCapable = (discovery[0]?.trimEnd().split('\0')[1]?.split(' ') ?? []).includes('shallow');
    // A v0-only origin must fit the existing discovery bound; never retry unbounded.
    for (const line of discovery) {
      const boundary = /^shallow ([0-9a-f]{40})\n?$/u.exec(line);
      if (boundary) boundaries.add(boundary[1]!);
    }
  }
  const haves = new Set(shallowCapable ? offered : []);
  const declared = new Set(haves.size ? stops : []);
  const limited = shallowCapable && (haves.size === 0 || input.limit);
  const shallow = [...declared].map(oid => packet(`shallow ${oid}\n`));
  const deepen = limited ? [packet(`deepen ${input.depth}\n`)] : [];
  const parts = version2
    ? [packet('command=fetch\n'), encoder.encode('0001'), packet('no-progress\n'), packet(`want ${input.commit}\n`), ...shallow, ...deepen, ...[...haves].map(oid => packet(`have ${oid}\n`)), packet('done\n'), encoder.encode('0000')]
    : [packet(`want ${input.commit}${shallowCapable ? ' shallow' : ''}\n`), ...shallow, ...deepen, encoder.encode('0000'), ...[...haves].map(oid => packet(`have ${oid}\n`)), packet('done\n')];
  const response = await raceSignal(request(`${remote.href.replace(/\/$/u, '')}/git-upload-pack`, {
    method: 'POST', headers: { ...gitAuthorizationHeaders(input.auth), ...(version2 ? { 'Git-Protocol': 'version=2' } : {}), 'Content-Type': 'application/x-git-upload-pack-request', Accept: 'application/x-git-upload-pack-result' },
    body: concatBytes(parts), signal: input.signal, redirect: 'manual',
  }), input.signal);
  if (!response.ok) throw new GitFetchError(await raceSignal(gitHttpFailure('Git fetch', response), input.signal), response.status >= 500 && shallowCapable && !limited);
  if (!response.body) throw new Error('Git fetch returned no pack');
  input.onProgress?.();
  const chunks = streamBytes(response.body, input.signal, { idleTimeoutMs: input.idleTimeoutMs, onChunk: input.onProgress });
  const reader = new PacketReader(chunks);
  try {
    if (version2) await readVersion2Preamble(reader, boundaries, declared);
    else await readVersion0Preamble(reader, boundaries, haves);
  } catch (error) {
    void chunks.return(undefined).catch(() => undefined);
    throw error;
  }
  input.onProgress?.();
  return { shallow: [...boundaries], limited, pack: packStream(reader, chunks, version2) };
}

/** Shared wall-time budget across all retry attempts of one streamed transfer: strictly below the 15-minute DO alarm
 * ceiling so a slow or retrying transfer cannot wedge the project operation queue. */
export const TRANSFER_TIMEOUT_MS = 8 * 60_000;
/** Maximum silence without network progress or pack bytes before aborting a stalled transfer attempt. */
export const TRANSFER_IDLE_TIMEOUT_MS = 180_000;
/** History a cloud copy into a destination holding none of it carries, in commits from the copied commit: Artifacts
 * holds recent history only, checkouts read depth 1, and older history stays on the origin. A copy onto history the
 * destination holds sends what it lacks instead, however deep (GitHub ignores haves in a limited request), unless the
 * source cannot walk that far. */
export const ARTIFACTS_COPY_DEPTH = 64;

/** Copies the graph of `commit` into a destination ref, streaming the source's upload-pack response straight into the
 * destination's receive-pack request: no pack is held in memory, so a history larger than a Worker's memory still
 * transfers. The ref moves only from `previous` (null: absent). The source sends what the destination's `negotiation`
 * says it lacks; with nothing to negotiate, at most `ARTIFACTS_COPY_DEPTH` commits, and a copy Artifacts refuses as too
 * large is sent with less, as `smallerArtifactsPush` steps it, down to `commit` alone. A source that answers the
 * negotiation with 5xx is asked again with the same negotiation, limited the same way: Artifacts walks the whole history
 * a request with haves and no depth needs, and fails one it cannot finish with a bare 500 after 12–35 s (2026-11-28: an
 * update base whose new tip merges thousands of commits the destination lacks). A `disjoint` negotiation is limited
 * from the first request: the source cannot walk to any history below the destination's window, so the exact request
 * would walk the source's whole history to fail the same way. Source shallow
 * boundaries travel with the pack so a copy never invents complete ancestry, except one the destination already `held`:
 * declaring it would cut the destination's own history there. No credentials follow redirects, and an interrupted
 * download fails the push (receive-pack verifies the pack before moving the ref), so it has no destination-side effect. */
export async function transferCommit(
  input: {
    source: { remote: string; auth: GitHttpAuth | null };
    destination: { remote: string; auth: GitHttpAuth };
    ref: string;
    previous: string | null | 'replace';
    commit: string;
    negotiation: CopyNegotiation;
    held: (commit: string) => Promise<boolean>;
    idleTimeoutMs?: number;
    totalTimeoutMs?: number;
  },
  request: ArtifactsFetch = fetch,
): Promise<void> {
  const totalTimeoutMs = input.totalTimeoutMs ?? TRANSFER_TIMEOUT_MS;
  const idleTimeoutMs = input.idleTimeoutMs ?? TRANSFER_IDLE_TIMEOUT_MS;
  const totalSignal = AbortSignal.timeout(totalTimeoutMs);
  let limit = input.negotiation.disjoint;
  for (let depth = ARTIFACTS_COPY_DEPTH; ;) {
    totalSignal.throwIfAborted();
    const attemptController = new AbortController();
    const onTotalAbort = () => attemptController.abort(totalSignal.reason);
    totalSignal.addEventListener('abort', onTotalAbort, { once: true });
    const watchdog = createIdleWatchdog(attemptController, idleTimeoutMs, 'Git transfer');
    let opened: CommitPack | null = null;
    try {
      watchdog.touch();
      try {
        opened = await openCommitPack(
          { ...input.source, commit: input.commit, negotiation: input.negotiation, depth, limit, signal: attemptController.signal, idleTimeoutMs, onProgress: watchdog.touch },
          request,
        );
      } catch (error) {
        if (!(error instanceof GitFetchError) || !error.limitable || totalSignal.aborted) throw error;
        limit = true;
        continue;
      }
      const shallow: string[] = [];
      for (const boundary of opened.shallow) {
        watchdog.touch();
        if (!await raceSignal(input.held(boundary), attemptController.signal)) shallow.push(boundary);
      }
      try {
        await publishSnapshotPack(
          { ...input.destination, ref: input.ref, previous: input.previous ?? zero, commit: input.commit, pack: opened.pack, shallow, signal: attemptController.signal, onProgress: watchdog.touch },
          request,
        );
        return;
      } catch (error) {
        if (totalSignal.aborted || artifactsPushRefusal(error instanceof Error ? error.message : String(error)) !== 'too-large') throw error;
        const next = opened.limited ? smallerArtifactsPush(depth) : null;
        if (next === null) throw error;
        depth = next;
      }
    } finally {
      watchdog.clear();
      totalSignal.removeEventListener('abort', onTotalAbort);
      attemptController.abort();
      // Fire-and-forget cancellation: a stalled reader must never deadlock cleanup or token revocation.
      if (opened !== null) void opened.pack.cancel().catch(() => undefined);
    }
  }
}

/** isomorphic-git over a new in-memory memfs volume. Both load on first use, not with the worker: evaluating them took
 * about 15 ms of its startup, and Cloudflare rejects a Worker whose startup takes over 1 s of CPU, so they are imported
 * here, dynamically. */
async function memoryGit() {
  const [{ default: git }, { Volume, createFsFromVolume }] = await Promise.all([import('isomorphic-git'), import('memfs')]);
  return { git, fs: createFsFromVolume(new Volume()) };
}

/** Deterministic root objects make interrupted initialization safely replayable. */
export async function initializeArtifactsRepository(repo: Pick<ArtifactsRepo, 'info' | 'createToken' | 'revokeToken'>, input: { branch: string; workspaceId?: string }, request: ArtifactsFetch = fetch) {
  const { git, fs } = await memoryGit();
  const dir = '/initial';
  await git.init({ fs, dir, defaultBranch: input.branch });
  const tree = await git.writeTree({ fs, dir, tree: [] });
  const identity = { name: 'GitSpace', email: 'checkpoint@gitspace.invalid', timestamp: 0, timezoneOffset: 0 };
  const unborn = input.workspaceId !== undefined;
  const indexCommit = await git.writeCommit({ fs, dir, commit: { tree, parent: [], author: identity, committer: identity, message: unborn ? 'GitSpace unborn index snapshot\n' : 'Initialize project\n' } });
  const trackedWorktreeCommit = unborn ? await git.writeCommit({ fs, dir, commit: { tree, parent: [indexCommit], author: identity, committer: identity, message: 'GitSpace unborn tracked worktree snapshot\n' } }) : indexCommit;
  const worktreeCommit = unborn ? await git.writeCommit({ fs, dir, commit: { tree, parent: [trackedWorktreeCommit], author: identity, committer: identity, message: 'GitSpace unborn worktree snapshot\n' } }) : indexCommit;
  const checkpointRef = unborn ? `refs/gitspace/spaces/${input.workspaceId}/checkpoints` : `refs/heads/${input.branch}`;
  const packed = await git.packObjects({ fs, dir, oids: [...new Set([tree, indexCommit, trackedWorktreeCommit, worktreeCommit])] });
  if (!packed.packfile) throw new Error('Git pack writer returned no pack');
  const info = await repo.info();
  const token = await repo.createToken('write', 60);
  try { await publishSnapshotPack({ remote: info.remote, auth: { kind: 'bearer', token: token.plaintext }, ref: checkpointRef, previous: zero, commit: worktreeCommit, pack: packed.packfile }, request); }
  finally { await repo.revokeToken(token.id); }
  return { indexCommit, trackedWorktreeCommit, worktreeCommit, tree };
}

/** Where a repository is pushed to, and a token that may. */
export type WriteLease = { remote: string; token: string };

/** With `lease`, the write borrows a token that serves several; `renew` asks for another than the one it gave. Without, it takes a token of its own and revokes it. */
export async function writeArtifactsSnapshot(repo: Pick<ArtifactsRepo, 'readCommit' | 'readTree' | 'readBlob' | 'info' | 'createToken' | 'revokeToken'>, input: WriteSnapshotInput & { lease?: (renew?: 'renew') => Promise<WriteLease> }, request: ArtifactsFetch = fetch): Promise<Result<RuntimeGitCheckpoint, ArtifactsSnapshotError>> {
  let certainty: ArtifactsSnapshotError['certainty'] = 'not-published';
  return Result.tryPromise({ try: async () => {
    input.signal?.throwIfAborted();
    const previous = RuntimeGitCheckpointSchema.parse(input.previous);
    if (!/^[A-Za-z0-9_-]+$/u.test(input.workspaceId)) throw new Error('Invalid workspace ID');
    const mutations = input.mutations;
    for (const layer of [mutations, input.indexMutations ?? [], input.trackedMutations ?? []]) {
      // Native reconciliation derives object references from a repository, not an interactive edit batch.
      if (layer.length > (input.machine ? 200_000 : 256)) throw new Error('Snapshot mutation budget exceeded');
      let bytes = 0;
      const paths = new Map<string, SnapshotMutation>();
      for (const mutation of layer) {
        validateSnapshotPath(mutation.path);
        if (mutation.content && mutation.content.byteLength > 32_000_000) throw new Error(`Artifacts cannot store ${JSON.stringify(mutation.path)} as a ${mutation.content.byteLength}-byte Git blob (limit: 32000000 bytes). No snapshot was published. Use Git LFS explicitly on a machine before committing this file; GitSpace does not convert files or rewrite history automatically.`);
        bytes += mutation.content?.byteLength ?? 0;
        if (paths.has(mutation.path)) throw new Error('Duplicate snapshot mutation');
        paths.set(mutation.path, mutation);
      }
      if (bytes > 32 * 1024 * 1024) throw new Error('Snapshot mutation budget exceeded');
      for (const mutation of layer) {
        const parts = mutation.path.split('/');
        for (let count = 1; count < parts.length; count++) {
          const ancestor = paths.get(parts.slice(0, count).join('/'));
          if (ancestor && (ancestor.content !== null || ancestor.oid) && (mutation.content !== null || mutation.oid)) throw new Error('Overlapping snapshot mutations');
        }
      }
    }
    const readCommit = async (oid: string) => {
      const cached = input.objects?.commit(oid);
      if (cached) return cached;
      const commit = await repo.readCommit(oid);
      if (commit) input.objects?.keepCommit(oid, commit);
      return commit;
    };
    const parent = await readCommit(previous.worktreeCommit);
    input.mark?.('readParent');
    if (!parent || parent.treeHash !== previous.worktreeTree) throw new Error('Previous snapshot is missing or inconsistent');
    const { git, fs } = await memoryGit();
    const dir = '/snapshot';
    await git.init({ fs, dir });
    const oids = new Set<string>();
    const trees = new Map<string, ArtifactsTreeEntry[]>();
    // The trees this write makes, kept for later writes once the publication lands.
    const written = new Map<string, ArtifactsTreeEntry[]>();
    let hydratedEntries = 0;
    const markerConflicts = new Set(input.conflicts ?? previous.conflicts ?? []);
    const rescanConflicts = input.machine !== undefined && (input.forcePublication === true || input.conflicts === undefined);
    const loadTree = async (oid: string): Promise<ArtifactsTreeEntry[]> => {
      const cached = trees.get(oid);
      if (cached) return cached;
      input.signal?.throwIfAborted();
      if (!input.machine && trees.size >= 256) throw new Error('Snapshot tree hydration budget exceeded');
      const entries = input.objects?.tree(oid) ?? await repo.readTree(oid);
      if (!entries) throw new Error(`Missing tree ${oid}`);
      hydratedEntries += entries.length;
      if (hydratedEntries > 200_000) throw new Error('Snapshot tree entry budget exceeded');
      trees.set(oid, entries);
      // A merge can read thousands; only a tool's write, which edits a few folders again and again, keeps them.
      if (!input.machine) input.objects?.keepTree(oid, entries);
      return entries;
    };
    /** Whether a file of this snapshot, one written here or one the repository holds, has conflict markers. */
    const marked = async (hash: string, type: 'blob' | 'commit', mode: string): Promise<boolean> => {
      if (!isSnapshotTextEntry({ type, mode })) return false;
      input.signal?.throwIfAborted();
      const blob = oids.has(hash)
        ? new Blob([Uint8Array.from((await git.readBlob({ fs, dir, oid: hash })).blob)])
        : await repo.readBlob(hash);
      if (!blob) throw new Error(`Missing snapshot blob ${hash}`);
      const content = await readSnapshotText(blob);
      return content !== null && hasSnapshotConflictMarkers(content);
    };
    const editTree = async (oid: string | undefined, edits: SnapshotMutation[], tracked: boolean, prefix = ''): Promise<string> => {
      const entries = new Map((oid ? await loadTree(oid) : []).map(entry => [entry.name, { mode: entry.mode, path: entry.name, oid: entry.hash, type: entry.type === 'tree' ? 'tree' as const : entry.type === 'gitlink' ? 'commit' as const : 'blob' as const }]));
      const groups = new Map<string, SnapshotMutation[]>();
      for (const edit of edits) {
        const name = edit.path.split('/')[0]!;
        const group = groups.get(name) ?? []; group.push(edit); groups.set(name, group);
      }
      for (const [name, group] of groups) {
        const existing = entries.get(name);
        const direct = group.find(edit => edit.path === name);
        if (direct) {
          const path = prefix + direct.path;
          if (!input.machine && !direct.oid && path !== 'HEAD') {
            if (direct.content !== null && isSnapshotTextEntry({ type: direct.type ?? 'blob', mode: direct.mode ?? existing?.mode ?? '100644' }) && !isCleanSnapshotContent(direct.content)) markerConflicts.add(path);
            else markerConflicts.delete(path);
          }
          if (direct.content === null && !direct.oid) {
            entries.delete(name);
            const descendants = group.filter(edit => edit !== direct);
            if (descendants.length) {
              const child = await editTree(undefined, descendants.map(edit => ({ ...edit, path: edit.path.slice(name.length + 1) })), tracked, `${prefix}${name}/`);
              if (child !== '4b825dc642cb6eb9a060e54bf8d69288fbee4904') entries.set(name, { mode: '40000', path: name, oid: child, type: 'tree' });
            }
            continue;
          }
          if (tracked && !existing) continue;
          if (existing?.type === 'tree' && !group.some(edit => edit !== direct && edit.content === null && !edit.oid)) throw new Error('Cannot replace a directory with file content');
          const blob = direct.oid ?? await git.writeBlob({ fs, dir, blob: direct.content! });
          if (!direct.oid) oids.add(blob);
          entries.set(name, { mode: direct.mode ?? existing?.mode ?? '100644', path: name, oid: blob, type: direct.type ?? 'blob' });
        } else {
          if (existing && existing.type !== 'tree') throw new Error('Cannot traverse a file, symlink, or gitlink');
          if (tracked && !existing) continue;
          const child = await editTree(existing?.oid, group.map(edit => ({ ...edit, path: edit.path.slice(name.length + 1) })), tracked, `${prefix}${name}/`);
          const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
          if (child === empty) entries.delete(name);
          else entries.set(name, { mode: '40000', path: name, oid: child, type: 'tree' });
        }
      }
      // Deleting the last copy of the machine's version keeps the cloud's: the conflict is settled, unless the file
      // itself holds markers.
      if (!input.machine && !tracked) for (const edit of edits) {
        const name = edit.content === null && !edit.oid ? MACHINE_COPY.exec(edit.path)?.[1] : undefined;
        if (name === undefined || name.includes('/') || prefix + name === 'HEAD' || !markerConflicts.has(prefix + name)) continue;
        if ([...entries.keys()].some(other => MACHINE_COPY.exec(other)?.[1] === name)) continue;
        const kept = entries.get(name);
        if (!kept || kept.type === 'tree' || !await marked(kept.oid, kept.type, kept.mode)) markerConflicts.delete(prefix + name);
      }
      const tree = await git.writeTree({ fs, dir, tree: [...entries.values()] });
      if (tree !== oid) oids.add(tree);
      const listed = [...entries.values()].map((entry): ArtifactsTreeEntry => ({ name: entry.path, hash: entry.oid, mode: entry.mode, type: entry.type === 'tree' ? 'tree' : entry.type === 'commit' ? 'gitlink' : entry.mode === '120000' ? 'symlink' : entry.mode === '100755' ? 'exec' : 'blob' }));
      written.set(tree, listed);
      if (rescanConflicts) trees.set(tree, listed);
      return tree;
    };
    const worktreeTree = input.adopt?.worktreeTree ?? await editTree(previous.worktreeTree, mutations, false);
    input.mark?.('worktreeTree');
    // Initial/recovery publications and missing inventories require the merged
    // worktree itself, not seeded conflict flags, to establish current markers.
    if (rescanConflicts) {
      markerConflicts.clear();
      if (input.conflicts?.includes('HEAD')) markerConflicts.add('HEAD');
      const scan = async (tree: string, prefix: string, ancestors: Set<string>): Promise<void> => {
        if (ancestors.has(tree) || ancestors.size > 128) throw new Error('Invalid snapshot tree depth');
        ancestors.add(tree);
        try {
          for (const entry of await loadTree(tree)) {
            const path = prefix + entry.name;
            if (entry.type === 'tree') { await scan(entry.hash, `${path}/`, ancestors); continue; }
            if (path !== 'HEAD' && await marked(entry.hash, entry.type === 'gitlink' ? 'commit' : 'blob', entry.mode)) markerConflicts.add(path);
          }
        } finally { ancestors.delete(tree); }
      };
      await scan(worktreeTree, '', new Set());
    }
    const conflicts = [...markerConflicts].sort();
    const conflictsChanged = JSON.stringify(conflicts ?? []) !== JSON.stringify(previous.conflicts ?? []);
    if (worktreeTree === previous.worktreeTree && !input.machine && !input.forcePublication && !conflictsChanged) return previous;
    const trackedParent = await readCommit(previous.trackedWorktreeCommit);
    if (!trackedParent) throw new Error('Previous tracked snapshot is missing');
    const trackedTree = input.adopt?.trackedTree ?? await editTree(trackedParent.treeHash, input.trackedMutations ?? mutations, input.trackedMutations === undefined);
    input.mark?.('trackedTree');
    const identity = { name: 'GitSpace Checkpoint', email: 'checkpoint@gitspace.invalid', timestamp: parent.committedAt + 1, timezoneOffset: 0 };
    // A tool change is authored by the agent; GitSpace stays the committer of every checkpoint.
    const author = input.message === undefined ? identity : { ...identity, name: 'GitSpace Agent', email: 'agent@gitspace.invalid' };
    const indexTree = input.adopt?.indexTree ?? (input.indexMutations ? await editTree(previous.indexTree, input.indexMutations, false) : previous.indexTree);
    if (!input.forcePublication && input.machine && worktreeTree === previous.worktreeTree && trackedTree === trackedParent.treeHash && indexTree === previous.indexTree && input.machine.headCommit === previous.headCommit && input.machine.branch === previous.branch && sameGitLfsSnapshot(input.machine.lfs, previous.lfs) && !conflictsChanged) return previous;
    const indexCommit = input.machine && indexTree === input.machine.indexTree ? input.machine.indexCommit : indexTree === previous.indexTree ? previous.indexCommit : await git.writeCommit({ fs, dir, commit: { tree: indexTree, parent: [previous.indexCommit, ...(input.machine ? [input.machine.indexCommit] : [])], author: identity, committer: identity, message: 'GitSpace merged index snapshot\n' } });
    if (indexCommit !== previous.indexCommit && indexCommit !== input.machine?.indexCommit) oids.add(indexCommit);
    const trackedWorktreeCommit = await git.writeCommit({ fs, dir, commit: { tree: trackedTree, parent: [previous.trackedWorktreeCommit], author, committer: identity, message: input.message ?? 'GitSpace cloud tracked worktree snapshot\n' } });
    oids.add(trackedWorktreeCommit);
    const worktreeCommit = await git.writeCommit({ fs, dir, commit: { tree: worktreeTree, parent: [...new Set([previous.worktreeCommit, trackedWorktreeCommit, indexCommit, ...(input.machine ? [input.machine.worktreeCommit] : [])])], author, committer: identity, message: input.message ?? 'GitSpace cloud worktree snapshot\n' } });
    oids.add(worktreeCommit);
    const { packfile: pack } = await git.packObjects({ fs, dir, oids: [...oids] });
    input.mark?.('pack');
    if (!pack) throw new Error('Git pack writer returned no pack');
    // A migrated workspace keeps its separate runtime ref: the immutable legacy
    // checkpoints/<generation> refs prohibit creating their parent as a Git ref.
    // First-machine imports still promote a machine ref to the cloud-owned ref.
    const workspaceRefs = [`refs/gitspace/spaces/${input.workspaceId}/checkpoints`, `refs/gitspace/spaces/${input.workspaceId}/runtime/checkpoints`];
    const checkpointRef = workspaceRefs.includes(previous.checkpointRef) ? previous.checkpointRef : workspaceRefs[0]!;
    const result = RuntimeGitCheckpointSchema.parse({ ...(input.machine ?? previous), checkpointRef, indexCommit, indexTree, trackedWorktreeCommit, worktreeCommit, worktreeTree, conflicts });
    input.planned?.(result);
    const send = ({ remote, token }: WriteLease) => publishSnapshotPack({ remote, auth: { kind: 'bearer', token }, ref: checkpointRef, previous: previous.worktreeCommit, commit: worktreeCommit, pack, signal: input.signal, onPublicationState: state => { certainty = state; } }, request);
    if (input.lease) {
      const lease = await input.lease();
      input.mark?.('token');
      try { await send(lease); }
      catch (error) {
        // The token ended early or the repository was made anew. Nothing was sent yet, so a second try cannot write twice.
        if (!(error instanceof GitPushDiscoveryError) || !error.refused) throw error;
        await send(await input.lease('renew'));
      }
      input.mark?.('receivePack');
    } else {
      const [info, token] = await Promise.all([repo.info(), repo.createToken('write', 60)]);
      input.mark?.('token');
      try { await send({ remote: info.remote, token: token.plaintext }); input.mark?.('receivePack'); }
      finally { await repo.revokeToken(token.id); input.mark?.('revoke'); }
    }
    if (input.objects) {
      if (!input.machine) for (const [oid, entries] of written) input.objects.keepTree(oid, entries);
      input.objects.keepCommit(trackedWorktreeCommit, { treeHash: trackedTree, committedAt: identity.timestamp });
      input.objects.keepCommit(worktreeCommit, { treeHash: worktreeTree, committedAt: identity.timestamp });
    }
    return result;
  }, catch: error => new ArtifactsSnapshotError({ operation: 'writeSnapshot', certainty, message: error instanceof Error ? error.message : String(error) }) });
}
