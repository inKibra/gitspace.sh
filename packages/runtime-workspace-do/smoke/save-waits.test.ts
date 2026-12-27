import { expect, setSystemTime, spyOn, test } from 'bun:test';
import { ArtifactsCodeStore } from '../src/artifacts.js';
import type { RuntimeGitCheckpoint } from '../src/artifacts-snapshot.js';

/** How often a save waits for Artifacts, one wait after another. Calls under way together are answered together, so a
 * group is one wait however many calls it has. What must be safe before something else is in an earlier group. */

const oid = (name: string): string => new Bun.CryptoHasher('sha1').update(name).digest('hex');
const packet = (line: string): string => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;
const CHECKPOINT = 'refs/gitspace/spaces/work/checkpoints';
/** Turns of the event loop without a new call after which those asked so far are answered. */
const QUIET_TURNS = 25;

/** Artifacts holding the version `cloud` and a machine's snapshot of it with `notes/1.txt` changed, among `folders` others. */
class Artifacts {
  readonly waits: string[][] = [];
  readonly refs = new Map<string, string>();
  readonly commits = new Map<string, { treeHash: string; committedAt: number }>();
  readonly cloud: RuntimeGitCheckpoint;
  readonly machine: RuntimeGitCheckpoint;
  readonly code: ArtifactsCodeStore;
  private readonly trees = new Map<string, ArtifactsTreeEntry[]>();
  private asked: { name: string; answer: () => void }[] = [];
  private turns = 0;
  private tokens = 0;
  /** The token Artifacts takes: the last one it gave, until a test ends it. */
  valid = 'none';
  endsWhileSending = false;
  /** The commits asked for. */
  readonly read: string[] = [];

  constructor(private readonly folders = 3) {
    this.cloud = this.version('cloud', 'one', CHECKPOINT);
    this.machine = this.version('machine', 'two', 'refs/gitspace/spaces/machine/snapshot');
    this.refs.set(CHECKPOINT, this.cloud.worktreeCommit);
    const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
    const info: ArtifactsRepoInfo = { id: 'work', name: 'work', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/work' };
    const repo: ArtifactsRepo = {
      ...info,
      readCommit: hash => this.ask('commit', () => {
        this.read.push(hash);
        const found = this.commits.get(hash), person = { name: 'Maya', email: 'maya@example.invalid' };
        return found ? { hash, treeHash: found.treeHash, parents: [], message: '', author: person, committer: person, authoredAt: found.committedAt, committedAt: found.committedAt } : null;
      }),
      readTree: hash => this.ask('folder', () => this.trees.get(hash) ?? null),
      readBlob: () => this.ask('file', () => new Blob(['two\n'])),
      info: () => this.ask('address', () => info),
      createToken: () => this.ask('token', () => { this.valid = `token ${++this.tokens}`; return { id: this.valid, plaintext: this.valid, scope: 'write', expiresAt: '' }; }),
      revokeToken: () => this.ask('revoke', () => true),
      log: unsupported, listTokens: unsupported, readFile: unsupported, fork: unsupported,
      // A handle closes in this process; Artifacts is not asked.
      [Symbol.dispose]() {},
    };
    this.code = new ArtifactsCodeStore({ get: () => this.ask('open', () => repo), create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  }

  /** A version or snapshot whose `notes/1.txt` holds `notes`, not committed by anybody, with commits of its own. */
  version(name: string, notes: string, checkpointRef: string): RuntimeGitCheckpoint {
    const commit = (part: string, of: string) => { this.commits.set(oid(part), { treeHash: of, committedAt: 1_700_000_000 }); return oid(part); };
    const committed = this.tree('one'), files = this.tree(notes);
    return {
      checkpointRef, branch: 'main', headCommit: commit('head', committed), indexTree: committed, worktreeTree: files,
      indexCommit: commit(`${name} index`, committed), trackedWorktreeCommit: commit(`${name} tracked`, files), worktreeCommit: commit(`${name} worktree`, files),
    };
  }
  private tree(notes: string): string {
    const folder = (name: string, content: string): ArtifactsTreeEntry => {
      this.trees.set(oid(`folder ${content}`), [{ name: 'a.txt', hash: oid(content), mode: '100644', type: 'blob' }]);
      return { name, hash: oid(`folder ${content}`), mode: '040000', type: 'tree' };
    };
    this.trees.set(oid(`root ${notes}`), [...Array.from({ length: this.folders }, (_, at) => folder(`f${at}`, `${at}`)), folder('notes', notes)]);
    return oid(`root ${notes}`);
  }
  private ask<T>(name: string, work: () => T): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.asked.push({ name, answer: () => { try { resolve(work()); } catch (error) { reject(error); } } });
    this.turns = 0;
    if (this.asked.length === 1) setImmediate(() => this.turn());
    return promise;
  }
  private turn(): void {
    if (++this.turns < QUIET_TURNS) { setImmediate(() => this.turn()); return; }
    const group = this.asked;
    this.asked = [];
    this.waits.push([...new Set(group.map(call => call.name))].sort());
    for (const call of group) call.answer();
  }
  private async push(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
    const refused = () => new Headers(init?.headers).get('authorization') === `Bearer ${this.valid}` ? null : new Response('', { status: 401 });
    if (String(input).includes('/info/refs')) return this.ask('write: state', () => refused() ?? new Response(`${packet('# service=git-receive-pack\n')}0000${packet(`${this.refs.get(CHECKPOINT)} ${CHECKPOINT}\0report-status delete-refs\n`)}0000`));
    const [, to = '', ref = ''] = new TextDecoder().decode(await new Response(init?.body).arrayBuffer()).slice(4).split('\0')[0]?.split(' ') ?? [];
    return this.ask('write: send', () => {
      if (this.endsWhileSending) this.valid = 'none';
      const refusal = refused();
      if (refusal) return refusal;
      this.refs.set(ref, to);
      return new Response(`${packet('unpack ok\n')}${packet(`ok ${CHECKPOINT}\n`)}0000`);
    });
  }

  /** Saves the machine's snapshot `machine` after the version `previous` as the workspace does, noting the waits. */
  async save(previous = this.cloud, machine = this.machine) {
    const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((...call: Parameters<typeof fetch>) => this.push(...call), { preconnect: fetch.preconnect }));
    this.waits.length = 0;
    try { return await this.code.mergeSnapshot({ repository: 'work', workspaceId: 'work', previous, base: previous, machine }); }
    finally { request.mockRestore(); }
  }
}

test('a save of one changed file waits for Artifacts this often, however many folders the workspace has', async () => {
  for (const folders of [3, 300]) {
    const artifacts = new Artifacts(folders), saved = await artifacts.save();
    if (saved.isErr()) throw saved.error;
    expect(artifacts.refs.get(CHECKPOINT)).toBe(saved.value.worktreeCommit);
    expect(artifacts.waits).toEqual([
      ['open'],
      // Whether the snapshot arrived, what the merge reads first, the version before, and the token to write with.
      ['address', 'commit', 'folder', 'token'], ['folder'], ['file'],
      ['write: state'], ['write: send'],
    ]);
    // The next save has the token already. The folders of the last commit are no longer those of the version before, so
    // finding out what is uncommitted reads one level more.
    const next = await artifacts.save(saved.value, artifacts.version('later', 'three', 'refs/gitspace/spaces/machine/snapshot'));
    if (next.isErr()) throw next.error;
    expect(artifacts.waits).toEqual([['open'], ['commit', 'folder'], ['folder'], ['folder'], ['file'], ['write: state'], ['write: send']]);
    // The version it is written after was kept when it was written.
    expect(artifacts.read).not.toContain(saved.value.worktreeCommit);

    // One with little time left is not used for another.
    setSystemTime(new Date(Date.now() + 14 * 60_000));
    try { await artifacts.save(next.value, artifacts.version('last', 'four', 'refs/gitspace/spaces/machine/snapshot')); }
    finally { setSystemTime(); }
    expect(artifacts.waits[1]).toEqual(['address', 'commit', 'folder', 'token']);
  }
});

test('a save after a version that Artifacts no longer has as its newest is refused, though the workspace kept that version', async () => {
  const artifacts = new Artifacts(), first = await artifacts.save();
  if (first.isErr()) throw first.error;
  const elsewhere = oid('moved by somebody else');
  artifacts.refs.set(CHECKPOINT, elsewhere);
  const saved = await artifacts.save(first.value, artifacts.version('later', 'three', 'refs/gitspace/spaces/machine/snapshot'));
  expect(saved.isErr() && saved.error.message).toContain(`Snapshot conflict: checkpoint ref has advanced (${CHECKPOINT} is at ${elsewhere}; this write starts from ${first.value.worktreeCommit}`);
  expect(artifacts.waits.flat()).not.toContain('write: send');
  expect(artifacts.refs.get(CHECKPOINT)).toBe(elsewhere);
});

test('a write token that ended is replaced before anything is sent, and nothing is sent twice', async () => {
  const artifacts = new Artifacts(), first = await artifacts.save();
  if (first.isErr()) throw first.error;
  artifacts.valid = 'none';
  const second = await artifacts.save(first.value, artifacts.version('later', 'three', 'refs/gitspace/spaces/machine/snapshot'));
  if (second.isErr()) throw second.error;
  expect(artifacts.waits.slice(-4)).toEqual([['write: state'], ['address', 'token'], ['write: state'], ['write: send']]);
  expect(artifacts.refs.get(CHECKPOINT)).toBe(second.value.worktreeCommit);

  // Refused once the version was on its way: whether it arrived is unknown, so it is not sent again.
  artifacts.endsWhileSending = true;
  const third = await artifacts.save(second.value, artifacts.version('last', 'four', 'refs/gitspace/spaces/machine/snapshot'));
  expect(third.isErr() && third.error.certainty).toBe('unknown');
  expect(artifacts.waits.flat().filter(call => call.startsWith('write') || call === 'token')).toEqual(['write: state', 'write: send']);
});

test('nothing is written of a snapshot any of whose commits did not arrive', async () => {
  for (const missing of ['headCommit', 'indexCommit', 'trackedWorktreeCommit', 'worktreeCommit'] as const) {
    const artifacts = new Artifacts(), commit = artifacts.machine[missing];
    artifacts.commits.delete(commit ?? '');
    const saved = await artifacts.save();
    expect(saved.isErr() && { certainty: saved.error.certainty, message: saved.error.message }).toEqual({ certainty: 'not-published', message: 'Error: Checkpoint commit was not published' });
    expect(artifacts.waits.flat().filter(call => call.startsWith('write'))).toEqual([]);
    expect(artifacts.refs.get(CHECKPOINT)).toBe(artifacts.cloud.worktreeCommit);
  }
});
