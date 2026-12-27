import { test, expect, jest, spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import git from 'isomorphic-git';
import fs from 'node:fs';
import { copyNegotiation, NEGOTIATION_WINDOW, readAdvertisedRefs, SnapshotObjects, transferCommit, writeArtifactsSnapshot, type ArtifactsFetch, type GitHttpAuth, type RuntimeGitCheckpoint } from '../src/artifacts-snapshot.js';
import { ArtifactsCodeStore, artifactsWorkspaceRepository, projectCode } from '../src/artifacts.js';
import { MARKER_SCAN_PATHS, planSnapshotMerge } from '../src/artifacts-merge.js';
import type { SaveSteps } from '../src/save-times.js';
import { artifactsPushRefusal, artifactsPushSize, GitLfsSnapshotSchema, streamBytes } from '@gitspace/protocol-workspace';

const text = new TextEncoder();
const author = { name: 'Fixture', email: 'fixture@example.invalid', timestamp: 1, timezoneOffset: 0 };
async function fixture(defaultBranch = 'main') {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-snapshot-'));
  await git.init({ fs, dir, defaultBranch });
  const write = async (value: Uint8Array) => git.writeBlob({ fs, dir, blob: value });
  const lfs = text.encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 999\n`);
  const nested = await git.writeTree({ fs, dir, tree: [{ mode: '100644', path: 'untouched', oid: await write(text.encode('large remote subtree')), type: 'blob' }] });
  const tree = await git.writeTree({ fs, dir, tree: [
    { mode: '100755', path: 'script', oid: await write(text.encode('before')), type: 'blob' },
    { mode: '100644', path: 'asset', oid: await write(lfs), type: 'blob' },
    { mode: '120000', path: 'link', oid: await write(text.encode('script')), type: 'blob' },
    { mode: '040000', path: 'nested', oid: nested, type: 'tree' },
  ] });
  const commit = await git.writeCommit({ fs, dir, commit: { tree, parent: [], author, committer: author, message: 'base\n' } });
  await git.writeRef({ fs, dir, ref: `refs/heads/${defaultBranch}`, value: commit });
  const previous: RuntimeGitCheckpoint = { checkpointRef: 'refs/gitspace/spaces/workspace/checkpoints', headCommit: commit, branch: defaultBranch, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: tree, worktreeTree: tree };
  await git.writeRef({ fs, dir, ref: previous.checkpointRef, value: commit });
  const fetched: string[] = [];
  let minted = 0; let revoked = 0;
  const repo = {
    async readBlob(oid: string): Promise<Blob> {
      return new Blob([Uint8Array.from((await git.readBlob({ fs, dir, oid })).blob)]);
    },
    async readCommit(oid: string): Promise<ArtifactsCommitMetadata> {
      const value = (await git.readCommit({ fs, dir, oid })).commit;
      return { hash: oid, treeHash: value.tree, parents: value.parent, message: value.message, author: value.author, committer: value.committer, authoredAt: value.author.timestamp, committedAt: value.committer.timestamp };
    },
    async readTree(oid: string): Promise<ArtifactsTreeEntry[]> {
      fetched.push(oid);
      return (await git.readTree({ fs, dir, oid })).tree.map(entry => ({ name: entry.path, hash: entry.oid, mode: entry.mode, type: entry.type === 'tree' ? 'tree' : entry.type === 'commit' ? 'gitlink' : entry.mode === '120000' ? 'symlink' : entry.mode === '100755' ? 'exec' : 'blob' }));
    },
    async info(): Promise<ArtifactsRepoInfo> { return { id: 'fixture', name: 'fixture', description: null, defaultBranch, createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://fixture.invalid/repo.git' }; },
    async createToken(): Promise<ArtifactsCreateTokenResult> { minted++; return { id: 'lease', plaintext: 'secret', scope: 'write', expiresAt: '' }; },
    async revokeToken() { revoked++; return true; },
    async log(options?: Parameters<ArtifactsRepo['log']>[0]): Promise<ArtifactsCommitMetadata[]> {
      const ref = options?.ref;
      const commitId = ref !== undefined && /^[0-9a-f]{40}$/u.test(ref);
      if (ref !== undefined && !commitId && (ref === 'HEAD' || ref.startsWith('refs/') || !(await git.listBranches({ fs, dir })).includes(ref))) return [];
      try {
        const oid = await git.resolveRef({ fs, dir, ref: ref === undefined ? 'HEAD' : commitId ? ref : `refs/heads/${ref}` });
        return [await repo.readCommit(oid)];
      } catch (error) {
        if (error instanceof git.Errors.NotFoundError) return [];
        throw error;
      }
    },
  };
  const request: ArtifactsFetch = async (input, init) => {
    const url = String(input);
    const advertise = url.includes('/info/refs');
    const child = Bun.spawn(['git', '-c', 'core.bare=true', 'receive-pack', '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), dir], { stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe' });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const stderr = await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error(stderr);
    return new Response(bytes);
  };
  return { dir, tree, nested, lfs, previous, fetched, repo, request, credentials: () => ({ minted, revoked }), close: () => rm(dir, { recursive: true, force: true }) };
}

test('bounded snapshot push preserves HEAD/index, executable/symlink/LFS bytes and binary data; retry is idempotent', async () => {
  const f = await fixture();
  try {
    const binary = new Uint8Array([0, 255, 128, 10]);
    const input = { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations: [{ path: 'script', content: binary }, { path: 'new/file', content: binary }] };
    // Told what it makes before anything can move the ref.
    const planned: { checkpoint: RuntimeGitCheckpoint; minted: number }[] = [];
    const result = await writeArtifactsSnapshot(f.repo, { ...input, planned: value => { planned.push({ checkpoint: value, minted: f.credentials().minted }); } }, f.request);
    if (result.isErr()) throw result.error;
    const checkpoint = result.value;
    expect(planned).toEqual([{ checkpoint, minted: 0 }]);
    expect(checkpoint.headCommit).toBe(f.previous.headCommit);
    expect(checkpoint.indexCommit).toBe(f.previous.indexCommit);
    expect(checkpoint.indexTree).toBe(f.previous.indexTree);
    expect(checkpoint.branch).toBe('main');
    expect((await git.readCommit({ fs, dir: f.dir, oid: checkpoint.worktreeCommit })).commit.parent[0]).toBe(f.previous.worktreeCommit);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef })).toBe(checkpoint.worktreeCommit);
    expect(f.previous.headCommit).toBe(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' }));
    expect(f.fetched).not.toContain(f.nested);
    expect(new Set(f.fetched).size).toBe(1);
    const files = (await git.readTree({ fs, dir: f.dir, oid: checkpoint.worktreeTree })).tree;
    expect(files.find(entry => entry.path === 'script')?.mode).toBe('100755');
    expect(files.find(entry => entry.path === 'link')?.mode).toBe('120000');
    expect((await git.readBlob({ fs, dir: f.dir, oid: checkpoint.worktreeCommit, filepath: 'script' })).blob).toEqual(binary);
    expect((await git.readBlob({ fs, dir: f.dir, oid: checkpoint.worktreeCommit, filepath: 'asset' })).blob).toEqual(f.lfs);
    const again = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (again.isErr()) throw again.error;
    expect(again.value).toEqual(checkpoint);
    expect(f.credentials()).toEqual({ minted: 2, revoked: 2 });
    const conflict = await writeArtifactsSnapshot(f.repo, { ...input, mutations: [{ path: 'script', content: text.encode('other writer') }] }, f.request);
    expect(conflict.isErr()).toBe(true);
    expect(f.credentials()).toEqual({ minted: 3, revoked: 3 });
    const deleted = await writeArtifactsSnapshot(f.repo, { ...input, previous: checkpoint, mutations: [{ path: 'script', content: null }, { path: 'new/file', content: null }] }, f.request);
    if (deleted.isErr()) throw deleted.error;
    const afterDelete = (await git.readTree({ fs, dir: f.dir, oid: deleted.value.worktreeTree })).tree;
    expect(afterDelete.some(entry => entry.path === 'script' || entry.path === 'new')).toBe(false);
  } finally { await f.close(); }
});

test('a write starting from the objects earlier writes read and published makes the same snapshot without reading them', async () => {
  const plain = await fixture();
  const cached = await fixture();
  try {
    const objects = new SnapshotObjects();
    const twoWrites = async (f: typeof plain, withObjects?: SnapshotObjects) => {
      const first = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations: [{ path: 'new/dir/file', content: text.encode('first') }], objects: withObjects }, f.request);
      if (first.isErr()) throw first.error;
      const fetchedBefore = f.fetched.length;
      const second = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: first.value, mutations: [{ path: 'new/dir/file', content: text.encode('second') }, { path: 'nested/added', content: text.encode('added') }], objects: withObjects }, f.request);
      if (second.isErr()) throw second.error;
      return { checkpoint: second.value, treesRead: f.fetched.slice(fetchedBefore) };
    };
    const expected = await twoWrites(plain);
    const actual = await twoWrites(cached, objects);
    expect(actual.checkpoint).toEqual(expected.checkpoint);
    expect((await git.readBlob({ fs, dir: cached.dir, oid: actual.checkpoint.worktreeCommit, filepath: 'new/dir/file' })).blob).toEqual(text.encode('second'));
    // Only `nested`, which the first write never loaded, is read; the root and `new/dir` come from the first write.
    expect(expected.treesRead.length).toBeGreaterThan(1);
    expect(actual.treesRead).toEqual([cached.nested]);
  } finally { await plain.close(); await cached.close(); }
});

test('invalid paths and symlink traversal fail before credentials; transport failure revokes token', async () => {
  const f = await fixture();
  try {
    for (const path of ['../outside', '/absolute', 'a/../x', '.git/config', 'link/child']) {
      const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations: [{ path, content: text.encode('x') }] }, f.request);
      expect(result.isErr()).toBe(true);
      if (result.isErr()) expect(result.error.certainty).toBe('not-published');
    }
    expect(f.credentials()).toEqual({ minted: 0, revoked: 0 });
    const failure = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations: [{ path: 'script', content: text.encode('changed') }] }, async () => new Response('unavailable', { status: 503 }));
    expect(failure.isErr()).toBe(true);
    if (failure.isErr()) expect(failure.error.certainty).toBe('not-published');
    expect(f.credentials()).toEqual({ minted: 1, revoked: 1 });
    const uncertain = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations: [{ path: 'script', content: text.encode('changed') }] }, async (input, init) => {
      if (init?.method === 'POST') throw new Error('Connection lost after sending request');
      return f.request(input, init);
    });
    expect(uncertain.isErr()).toBe(true);
    if (uncertain.isErr()) expect(uncertain.error.certainty).toBe('unknown');
    expect(f.credentials()).toEqual({ minted: 2, revoked: 2 });
  } finally { await f.close(); }
});

test('oversized mutation batches fail before any credential or ref effect', async () => {
  const f = await fixture();
  try {
    const mutations = Array.from({ length: 257 }, (_, index) => ({ path: `new-${index}`, content: new Uint8Array() }));
    const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, mutations }, f.request);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.certainty).toBe('not-published');
    expect(await git.resolveRef({ fs, dir: f.dir, ref: f.previous.checkpointRef })).toBe(f.previous.worktreeCommit);
    expect(f.credentials()).toEqual({ minted: 0, revoked: 0 });
  } finally { await f.close(); }
});

test.each(['mutations', 'indexMutations', 'trackedMutations'] as const)('rejects a blob above the decimal storage limit in %s without changing the checkpoint', async layer => {
  const f = await fixture();
  try {
    const result = await writeArtifactsSnapshot(f.repo, {
      repository: 'fixture', workspaceId: 'workspace', previous: f.previous,
      mutations: [], [layer]: [{ path: 'large.bin', content: new Uint8Array(32_000_001) }],
    }, f.request);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.certainty).toBe('not-published');
    expect(f.credentials()).toEqual({ minted: 0, revoked: 0 });
    expect(await git.resolveRef({ fs, dir: f.dir, ref: f.previous.checkpointRef })).toBe(f.previous.worktreeCommit);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' })).toBe(f.previous.headCommit!);
  } finally { await f.close(); }
});

test('publishes a blob exactly at the decimal storage limit without truncating its bytes', async () => {
  const f = await fixture();
  try {
    const content = new Uint8Array(32_000_000);
    content[0] = 7; content[content.length - 1] = 19;
    const result = await writeArtifactsSnapshot(f.repo, {
      repository: 'fixture', workspaceId: 'workspace', previous: f.previous,
      mutations: [{ path: 'boundary.bin', content }],
    }, f.request);
    if (result.isErr()) throw result.error;
    const restored = (await git.readBlob({ fs, dir: f.dir, oid: result.value.worktreeCommit, filepath: 'boundary.bin' })).blob;
    expect(new Bun.CryptoHasher('sha256').update(restored).digest('hex')).toBe(new Bun.CryptoHasher('sha256').update(content).digest('hex'));
    expect(await git.resolveRef({ fs, dir: f.dir, ref: result.value.checkpointRef })).toBe(result.value.worktreeCommit);
    expect(result.value.indexCommit).toBe(f.previous.indexCommit);
  } finally { await f.close(); }
});

for (const interrupted of [false, true]) test(`scratch initialization publishes a real initial commit on its default branch${interrupted ? ' after an interrupted push' : ''}`, async () => {
  const f = await fixture();
  let metadata: ArtifactsRepoInfo | null = null;
  let fail = interrupted;
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (fail) throw new Error('offline push interruption');
    return f.request(String(input), init);
  }, { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = {
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported,
    info: async () => { if (!metadata) throw new Error('Repository absent'); return metadata; },
  };
  const binding: Artifacts = {
    get: async () => repo, import: unsupported, delete: unsupported,
    list: async () => ({ repos: metadata ? [metadata] : [], total: metadata ? 1 : 0 }),
    create: async (name, options) => {
      if (metadata) throw new Error('Already exists');
      metadata = { ...await f.repo.info(), name, description: options?.description ?? null, defaultBranch: options?.setDefaultBranch ?? 'main' };
      return { id: metadata.id, name, description: metadata.description, remote: metadata.remote, token: 'initial', defaultBranch: metadata.defaultBranch };
    },
  };
  try {
    await rm(join(f.dir, '.git'), { recursive: true, force: true });
    await git.init({ fs, dir: f.dir, defaultBranch: 'main' });
    const code = new ArtifactsCodeStore(binding);
    if (interrupted) {
      await expect(code.ensureEmptyProject(projectCode('scratch'), 'main')).rejects.toThrow('offline push interruption');
      expect(await git.listBranches({ fs, dir: f.dir })).toEqual([]);
      fail = false;
    }
    await code.ensureEmptyProject(projectCode('scratch'), 'main');
    const head = await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' });
    const commit = (await git.readCommit({ fs, dir: f.dir, oid: head })).commit;
    expect(commit.parent).toEqual([]);
    expect((await git.readTree({ fs, dir: f.dir, oid: commit.tree })).tree).toEqual([]);
    await code.ensureEmptyProject(projectCode('scratch'), 'main');
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' })).toBe(head);
    const advanced = await git.writeCommit({ fs, dir: f.dir, commit: { tree: commit.tree, parent: [head], author, committer: author, message: 'user history\n' } });
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/heads/main', value: advanced, force: true });
    await code.ensureEmptyProject(projectCode('scratch'), 'main');
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' })).toBe(advanced);
    await git.deleteRef({ fs, dir: f.dir, ref: 'refs/heads/main' });
    metadata = { ...await repo.info(), description: null };
    await code.ensureEmptyProject(projectCode('scratch'), 'main');
    expect(await git.listBranches({ fs, dir: f.dir })).toEqual([]);
  } finally { request.mockRestore(); await f.close(); }
});

test('unborn cloud checkpoints publish complete root graphs without creating a branch and preserve no-op ancestry', async () => {
  const f = await fixture();
  try {
    await rm(join(f.dir, '.git'), { recursive: true, force: true });
    await git.init({ fs, dir: f.dir, defaultBranch: 'trunk' });
    const tree = await git.writeTree({ fs, dir: f.dir, tree: [] });
    const indexCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [], author, committer: author, message: 'index\n' } });
    const trackedWorktreeCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [indexCommit], author, committer: author, message: 'tracked\n' } });
    const worktreeCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [trackedWorktreeCommit], author, committer: author, message: 'worktree\n' } });
    const initial = { tree, indexCommit, trackedWorktreeCommit, worktreeCommit };
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/gitspace/spaces/workspace/checkpoints', value: worktreeCommit });
    const previous: RuntimeGitCheckpoint = { checkpointRef: 'refs/gitspace/spaces/workspace/checkpoints', headCommit: null, branch: 'trunk', indexCommit: initial.indexCommit, trackedWorktreeCommit: initial.trackedWorktreeCommit, worktreeCommit: initial.worktreeCommit, indexTree: initial.tree, worktreeTree: initial.tree };
    expect(await git.listBranches({ fs, dir: f.dir })).toEqual([]);
    expect((await git.readCommit({ fs, dir: f.dir, oid: initial.indexCommit })).commit.parent).toEqual([]);
    expect((await git.readCommit({ fs, dir: f.dir, oid: initial.trackedWorktreeCommit })).commit.parent).toContain(initial.indexCommit);
    const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous, mutations: [{ path: 'cloud.txt', content: text.encode('before attachment') }] }, f.request);
    if (result.isErr()) throw result.error;
    const checkpoint = result.value;
    expect(checkpoint.headCommit).toBeNull();
    expect(checkpoint.branch).toBe('trunk');
    expect(checkpoint.indexTree).toBe(initial.tree);
    expect((await git.readTree({ fs, dir: f.dir, oid: (await git.readCommit({ fs, dir: f.dir, oid: checkpoint.trackedWorktreeCommit })).commit.tree })).tree).toEqual([]);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: checkpoint.worktreeCommit, filepath: 'cloud.txt' })).blob)).toBe('before attachment');
    expect(await git.listBranches({ fs, dir: f.dir })).toEqual([]);
    const noop = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: checkpoint, mutations: [{ path: 'cloud.txt', content: text.encode('before attachment') }] }, f.request);
    if (noop.isErr()) throw noop.error;
    expect(noop.value).toEqual(checkpoint);
    const integrity = Bun.spawn(['git', '-C', f.dir, 'fsck', '--full'], { stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(integrity.stderr).text();
    expect(await integrity.exited, output).toBe(0);
  } finally { await f.close(); }
});

for (const empty of [false, true]) test(`initial checkpoint distinguishes ${empty ? 'genuinely empty imported repository' : 'missing workspace branch from committed source'}`, async () => {
  const f = await fixture();
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => f.request(String(input), init), { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = {
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported,
  };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  try {
    if (empty) {
      await rm(join(f.dir, '.git'), { recursive: true, force: true });
      await git.init({ fs, dir: f.dir, defaultBranch: 'main' });
    }
    const checkpoint = await code.initialCheckpoint('fixture', 'new-workspace', 'feature');
    if (!empty) {
      expect(checkpoint).toBeNull();
      expect(f.previous.headCommit).toBe(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' }));
      expect(f.credentials()).toEqual({ minted: 0, revoked: 0 });
    } else {
      expect(checkpoint).not.toBeNull();
      if (!checkpoint) throw new Error('Empty imported repository requires an unborn checkpoint');
      expect(checkpoint.headCommit).toBeNull();
      expect(checkpoint.branch).toBe('feature');
      expect(await git.resolveRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef })).toBe(checkpoint.worktreeCommit);
      expect((await git.readCommit({ fs, dir: f.dir, oid: checkpoint.indexCommit })).commit.parent).toEqual([]);
      expect((await git.readTree({ fs, dir: f.dir, oid: checkpoint.indexTree })).tree).toEqual([]);
      const written = await code.writeSnapshot({ repository: 'fixture', workspaceId: 'new-workspace', previous: checkpoint, mutations: [{ path: 'cloud.txt', content: text.encode('before machine') }] });
      if (written.isErr()) throw written.error;
      expect(written.value.headCommit).toBeNull();
      expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: written.value.worktreeCommit, filepath: 'cloud.txt' })).blob)).toBe('before machine');
      expect(await git.listBranches({ fs, dir: f.dir })).toEqual([]);
    }
  } finally { request.mockRestore(); await f.close(); }
});

test('a tool\'s write and a machine\'s snapshot ask Artifacts for nothing outside their clock, and name each step', async () => {
  const f = await fixture();
  let timed = 0;
  const asked: string[] = [], untimed: string[] = [];
  const ask = (what: string) => { asked.push(what); if (!timed) untimed.push(what); };
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => { ask('push'); return f.request(String(input), init); }, { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = {
    ...f.repo, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported,
    readCommit: oid => { ask('readCommit'); return f.repo.readCommit(oid); },
    readTree: oid => { ask('readTree'); return f.repo.readTree(oid); },
    info: () => { ask('info'); return f.repo.info(); },
    createToken: () => { ask('createToken'); return f.repo.createToken(); },
    revokeToken: () => { ask('revokeToken'); return f.repo.revokeToken(); },
    [Symbol.dispose]() { ask('dispose'); },
  };
  const code = new ArtifactsCodeStore({ get: async () => { ask('open'); return repo; }, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  const steps: string[] = [];
  const save: SaveSteps = {
    mark: step => { steps.push(step); },
    waiting: async call => { timed++; try { return await call(); } finally { timed--; } },
  };
  try {
    const written = await code.writeSnapshot({ repository: 'fixture', workspaceId: 'new-workspace', previous: f.previous, mutations: [{ path: 'cloud.txt', content: text.encode('bread') }], ...save });
    if (written.isErr()) throw written.error;
    expect(steps).toEqual(['open', 'readParent', 'worktreeTree', 'trackedTree', 'pack', 'token', 'receivePack', 'dispose']);
    steps.length = 0;
    const merged = await code.mergeSnapshot({ repository: 'fixture', workspaceId: 'new-workspace', previous: written.value, base: written.value, machine: f.previous, ...save });
    if (merged.isErr()) throw merged.error;
    expect(steps).toEqual(['open', 'plan', 'readParent', 'worktreeTree', 'trackedTree', 'pack', 'token', 'receivePack', 'dispose']);
    expect(new Set(asked)).toEqual(new Set(['open', 'readCommit', 'readTree', 'info', 'createToken', 'push', 'dispose']));
    expect(untimed).toEqual([]);
  } finally { request.mockRestore(); await f.close(); }
});

test('committed sources resolve observed branch and HEAD forms without treating populated history as unborn', async () => {
  const f = await fixture();
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => f.request(String(input), init), { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = {
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported,
  };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  try {
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/heads/feature/nested', value: f.previous.worktreeCommit });
    expect(await code.resolveRef('fixture', 'refs/heads/main')).toBe(f.previous.headCommit);
    expect(await code.resolveRef('fixture', 'feature/nested')).toBe(f.previous.headCommit);
    expect(await code.resolveRef('fixture', 'HEAD')).toBe(f.previous.headCommit);
    expect(await code.resolveRef('fixture', f.previous.worktreeCommit)).toBe(f.previous.worktreeCommit);
    expect(await code.resolveRef('fixture', 'refs/heads/missing')).toBeNull();
    expect((await code.log('fixture', f.previous.worktreeCommit))[0]?.hash).toBe(f.previous.worktreeCommit);
    const checkpoint = await code.initialCheckpoint('fixture', 'workspace', 'main');
    expect(checkpoint?.headCommit).toBe(f.previous.headCommit);
    expect(checkpoint?.worktreeTree).toBe(f.previous.worktreeTree);
    for (const ref of [f.previous.checkpointRef, 'refs/tags/v1', 'refs/remotes/origin/main', 'HEAD~1', 'main..other', 'refs/heads/', 'main.lock']) {
      await expect(code.resolveRef('fixture', ref)).rejects.toThrow();
    }
  } finally { request.mockRestore(); await f.close(); }
});

test('a branch read that Artifacts fails once is retried, and one that keeps failing names the ref', async () => {
  const f = await fixture();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const head = { hash: f.previous.headCommit!, treeHash: f.previous.worktreeTree, message: 'head', author, committer: author, parents: [], authoredAt: 1, committedAt: 1 };
  let failures = 1;
  const repo: ArtifactsRepo = {
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported,
    log: async () => {
      if (failures-- > 0) throw new Error('An internal error occurred.');
      return [head];
    },
  };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  // Retry waits run on fake timers; each step lets the failed attempt settle before time moves on.
  const elapse = async (milliseconds: number) => {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      jest.advanceTimersByTime(50);
    }
  };
  jest.useFakeTimers();
  try {
    const resolved = code.resolveRef('fixture', 'refs/heads/main');
    await elapse(300);
    expect(await resolved).toBe(f.previous.headCommit);
    failures = 10;
    const failing = code.resolveRef('fixture', 'main').then(() => null, (error: unknown) => error);
    // Four waits: 250, 500, 1000 and 2000 ms.
    await elapse(4_000);
    const error = await failing;
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : '').toBe('resolveRef fixture main: An internal error occurred.');
  } finally { jest.useRealTimers(); await f.close(); }
});

test('opening a repository, which Artifacts fails as it fails reads, is retried, and one that keeps failing says so', async () => {
  const f = await fixture();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const head = { hash: f.previous.headCommit!, treeHash: f.previous.worktreeTree, message: 'head', author, committer: author, parents: [], authoredAt: 1, committedAt: 1 };
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported, log: async () => [head] };
  let failures = 1;
  const code = new ArtifactsCodeStore({
    get: async () => {
      if (failures-- > 0) throw new Error('An internal error occurred.');
      return repo;
    },
    create: unsupported, import: unsupported, delete: unsupported, list: unsupported,
  });
  // Retry waits run on fake timers; each step lets the failed attempt settle before time moves on.
  const elapse = async (milliseconds: number) => {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      jest.advanceTimersByTime(50);
    }
  };
  jest.useFakeTimers();
  try {
    const resolved = code.resolveRef('fixture', 'refs/heads/main');
    await elapse(300);
    expect(await resolved).toBe(f.previous.headCommit);
    failures = 10;
    const failing = code.resolveRef('fixture', 'main').then(() => null, (error: unknown) => error);
    await elapse(4_000);
    const error = await failing;
    expect(error instanceof Error ? error.message : error).toBe('open fixture: An internal error occurred.');
  } finally { jest.useRealTimers(); await f.close(); }
});

test('committed fork initialization publishes a fetchable canonical ref without rewinding later checkpoints', async () => {
  const f = await fixture();
  const cache = await mkdtemp(join(tmpdir(), 'initial-checkpoint-cache-'));
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => f.request(String(input), init), { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  const nativeGit = async (...args: string[]) => {
    const child = Bun.spawn(['git', '-C', cache, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(child.stdout).text();
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
    return output.trimEnd();
  };
  try {
    // Like a fork, the source has committed objects and another workspace's ref,
    // but has never published the new workspace's canonical checkpoint.
    const checkpoint = await code.initialCheckpoint('fixture', 'new-workspace', 'main');
    if (!checkpoint) throw new Error('Committed source requires a checkpoint');
    expect(checkpoint.headCommit).toBe(f.previous.headCommit);
    expect(await code.initialCheckpoint('fixture', 'new-workspace', 'main')).toEqual(checkpoint);
    await nativeGit('init');
    await nativeGit('fetch', '--no-write-fetch-head', f.dir, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    expect(await nativeGit('rev-parse', checkpoint.checkpointRef)).toBe(checkpoint.worktreeCommit);
    expect(await nativeGit('show', `${checkpoint.checkpointRef}:script`)).toBe('before');

    const changed = await code.writeSnapshot({ repository: 'fixture', workspaceId: 'new-workspace', previous: checkpoint, mutations: [{ path: 'script', content: text.encode('after') }] });
    if (changed.isErr()) throw changed.error;
    await nativeGit('fetch', '--no-write-fetch-head', f.dir, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    expect(await nativeGit('rev-parse', checkpoint.checkpointRef)).toBe(changed.value.worktreeCommit);
    expect(await nativeGit('show', `${checkpoint.checkpointRef}:script`)).toBe('after');
    await expect(code.initialCheckpoint('fixture', 'new-workspace', 'main')).rejects.toThrow();
    expect(await git.resolveRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef })).toBe(changed.value.worktreeCommit);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/main' })).toBe(checkpoint.worktreeCommit);
    // Every token is revoked but the one the workspace's saves share, which ends by itself.
    expect(f.credentials().revoked).toBe(f.credentials().minted - 1);
  } finally { request.mockRestore(); await rm(cache, { recursive: true, force: true }); await f.close(); }
});

test('repository operations support proxy handles without disposal and release workerd handles on failure', async () => {
  const f = await fixture();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  let disposed = 0;
  const repo: ArtifactsRepo = {
    ...f.repo, [Symbol.dispose]() { disposed++; }, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported, log: unsupported,
  };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  try {
    await expect(code.readFile('fixture', f.previous.worktreeCommit, 'script')).rejects.toThrow('Unexpected repository operation');
    expect(disposed).toBe(1);
    Reflect.deleteProperty(repo, Symbol.dispose);
    expect((await code.readCommit('fixture', f.previous.worktreeCommit))?.treeHash).toBe(f.previous.worktreeTree);
  } finally { await f.close(); }
});

test('a listing survives transient Artifacts read failures with at most 16 reads in flight', async () => {
  const f = await fixture();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  try {
    const leaf = await git.writeBlob({ fs, dir: f.dir, blob: text.encode('leaf\n') });
    const directories = await Promise.all(Array.from({ length: 20 }, (_, index) => git.writeTree({ fs, dir: f.dir, tree: [{ path: `file-${index}`, mode: '100644', type: 'blob', oid: leaf }] })));
    const tree = await git.writeTree({ fs, dir: f.dir, tree: directories.map((oid, index) => ({ path: `dir-${String(index).padStart(2, '0')}`, mode: '040000', type: 'tree' as const, oid })) });
    const failed = new Set<string>();
    let inFlight = 0, peak = 0;
    const repo: ArtifactsRepo = {
      ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported,
      async readTree(oid: string) {
        inFlight++; peak = Math.max(peak, inFlight);
        try {
          // Every directory's first read fails the way Artifacts occasionally does.
          if (!failed.has(oid)) { failed.add(oid); throw new Error('ArtifactsError: An internal error occurred.'); }
          return await f.repo.readTree(oid);
        } finally { inFlight--; }
      },
    };
    const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
    const paths = await code.listSnapshotPaths('fixture', tree);
    expect(paths).toHaveLength(20);
    expect(paths[0]).toBe('dir-00/file-0');
    expect(peak).toBeLessThanOrEqual(16);
  } finally { await f.close(); }
});

test('scratch recovery never seeds a missing branch when actual default HEAD has history', async () => {
  const f = await fixture('trunk');
  const metadata = { ...await f.repo.info(), name: 'project-scratch', description: 'GitSpace scratch project scratch (main)' };
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => f.request(String(input), init), { preconnect: fetch.preconnect }));
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, info: async () => metadata, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported };
  const code = new ArtifactsCodeStore({ get: async () => repo, list: async () => ({ repos: [metadata], total: 1 }), create: unsupported, import: unsupported, delete: unsupported });
  try {
    await code.ensureEmptyProject(projectCode('scratch'), 'main');
    expect(await git.listBranches({ fs, dir: f.dir })).toEqual(['trunk']);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'HEAD' })).toBe(f.previous.worktreeCommit);
    expect(f.credentials()).toEqual({ minted: 0, revoked: 0 });
  } finally { request.mockRestore(); await f.close(); }
});

test('binding fake resolves omitted refs through actual HEAD without accepting full ref syntax', async () => {
  const f = await fixture('trunk');
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported };
  const code = new ArtifactsCodeStore({ get: async () => repo, list: unsupported, create: unsupported, import: unsupported, delete: unsupported });
  try {
    expect(await git.listBranches({ fs, dir: f.dir })).toEqual(['trunk']);
    expect((await repo.log({ limit: 1 }))[0]?.hash).toBe(f.previous.worktreeCommit);
    expect((await repo.log({ ref: 'trunk' }))[0]?.hash).toBe(f.previous.worktreeCommit);
    expect((await repo.log({ ref: f.previous.worktreeCommit }))[0]?.hash).toBe(f.previous.worktreeCommit);
    for (const ref of ['HEAD', 'main', 'refs/heads/trunk', 'heads/trunk', f.previous.checkpointRef]) expect(await repo.log({ ref })).toEqual([]);
    expect(await code.resolveRef('fixture', 'HEAD')).toBe(f.previous.headCommit);
    expect(await code.initialCheckpoint('fixture', 'missing-workspace', 'missing')).toBeNull();
  } finally { await f.close(); }
});

test('initialCheckpoint self-heals a missing branch ref on a populated fork from checkpointRef or fallbackCommit', async () => {
  const f = await fixture('trunk');
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => f.request(String(input), init), { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readBlob: unsupported, readFile: unsupported, fork: unsupported };
  const code = new ArtifactsCodeStore({ get: async () => repo, list: unsupported, create: unsupported, import: unsupported, delete: unsupported });
  try {
    const tip = f.previous.worktreeCommit;
    // 1. Populated fork missing refs/heads/pr-298, but holding its own checkpoint ref -> self-heals branch ref.
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/gitspace/spaces/ws-298/checkpoints', value: tip, force: true });
    const fromCheckpoint = await code.initialCheckpoint('fixture', 'ws-298', 'pr-298', null, { recoverFromCheckpointRef: true });
    expect(fromCheckpoint).toMatchObject({ branch: 'pr-298', headCommit: tip, worktreeCommit: tip });
    expect(await code.resolveRef('fixture', 'refs/heads/pr-298')).toBe(tip);

    // 2. Populated fork missing both refs/heads/pr-299 and checkpoint ref, with fallbackCommit present -> self-heals both.
    const fromFallback = await code.initialCheckpoint('fixture', 'ws-299', 'pr-299', null, { recoverFromCheckpointRef: true, fallbackCommit: tip });
    expect(fromFallback).toMatchObject({ branch: 'pr-299', headCommit: tip, worktreeCommit: tip });
    expect(await code.resolveRef('fixture', 'refs/heads/pr-299')).toBe(tip);
    expect(await code.resolveAdvertisedRef('fixture', 'refs/gitspace/spaces/ws-299/checkpoints')).toBe(tip);
  } finally { request.mockRestore(); await f.close(); }
});

test('machine deltas merge onto cloud files and index with clean text merges, explicit conflicts and deterministic retry', async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const snapshot = async (files: Record<string, string>, staged: Record<string, string> = files): Promise<RuntimeGitCheckpoint> => {
      const tree = async (entries: Record<string, string>) => git.writeTree({ fs, dir: f.dir, tree: await Promise.all(Object.entries(entries).map(async ([path, value]) => ({ path, mode: '100644', type: 'blob' as const, oid: await git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) }) }))) });
      const worktreeTree = await tree(files), indexTree = await tree(staged);
      const commit = async (tree: string, message: string) => git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message } });
      const indexCommit = await commit(indexTree, 'index\n'), worktreeCommit = await commit(worktreeTree, 'worktree\n');
      return { ...f.previous, worktreeTree, indexTree, indexCommit, worktreeCommit, trackedWorktreeCommit: worktreeCommit };
    };
    const baseFiles = { shared: 'one\ntwo\nthree\n', cloud: 'old cloud\n', machine: 'old machine\n' };
    const base = await snapshot(baseFiles);
    const cloud = await snapshot({ ...baseFiles, shared: 'ONE\ntwo\nthree\n', cloud: 'cloud edit\n' }, { ...baseFiles, cloud: 'cloud staged\n' });
    const machine = await snapshot({ ...baseFiles, shared: 'one\ntwo\nTHREE\n', machine: 'machine edit\n' }, { ...baseFiles, machine: 'machine staged\n' });
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: cloud.worktreeCommit, force: true });
    const plan = await planSnapshotMerge(reader, base, cloud, machine);
    const input = { repository: 'fixture', workspaceId: 'workspace', previous: cloud, ...plan };
    const merged = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (merged.isErr()) throw merged.error;
    const read = async (commit: string, path: string) => new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: commit, filepath: path })).blob);
    expect(await read(merged.value.worktreeCommit, 'shared')).toBe('ONE\ntwo\nTHREE\n');
    expect(await read(merged.value.worktreeCommit, 'cloud')).toBe('cloud edit\n');
    expect(await read(merged.value.worktreeCommit, 'machine')).toBe('machine edit\n');
    expect(await read(merged.value.indexCommit, 'cloud')).toBe('cloud staged\n');
    expect(await read(merged.value.indexCommit, 'machine')).toBe('machine staged\n');
    expect(merged.value.headCommit).toBe(base.headCommit);
    expect(merged.value.conflicts).toEqual([]);
    const retry = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (retry.isErr()) throw retry.error;
    expect(retry.value).toEqual(merged.value);
    const conflictMachine = await snapshot({ ...baseFiles, shared: 'DIFFERENT\ntwo\nthree\n' });
    const conflictPlan = await planSnapshotMerge(reader, base, merged.value, conflictMachine);
    const conflict = await writeArtifactsSnapshot(f.repo, { ...input, previous: merged.value, ...conflictPlan }, f.request);
    if (conflict.isErr()) throw conflict.error;
    expect(conflict.value.conflicts).toContain('shared');
    const conflictText = await read(conflict.value.worktreeCommit, 'shared');
    expect(conflictText).toContain('<<<<<<< cloud\nONE');
    expect(conflictText).toContain('=======\nDIFFERENT');
    const noopPlan = await planSnapshotMerge(reader, conflict.value, conflict.value, conflict.value);
    const noop = await writeArtifactsSnapshot(f.repo, { ...input, previous: conflict.value, ...noopPlan }, f.request);
    if (noop.isErr()) throw noop.error;
    expect(noop.value).toEqual(conflict.value);
    const pointer = (oid: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${oid.repeat(64)}\nsize 10\n`;
    const lfsBase = await snapshot({ asset: pointer('a') }), lfsCloud = await snapshot({ asset: pointer('b') }), lfsMachine = await snapshot({ asset: pointer('c') });
    const lfsPlan = await planSnapshotMerge(reader, lfsBase, lfsCloud, lfsMachine);
    expect(lfsPlan.conflicts).toContain('asset');
    expect(lfsPlan.mutations.some(mutation => mutation.path === 'asset')).toBe(false);
    const preserved = lfsPlan.mutations.find(mutation => mutation.path.startsWith('asset.gitspace-machine-'));
    expect(preserved?.oid).toBeDefined();
    if (!preserved?.oid) throw new Error('Incoming LFS pointer was not preserved');
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: preserved.oid })).blob)).toBe(pointer('c'));
  } finally { await f.close(); }
});

test('new text files added on both cloud and machine merge with inline conflict markers instead of spawning .gitspace-machine-* siblings', async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const snapshot = async (files: Record<string, string>): Promise<RuntimeGitCheckpoint> => {
      const tree = async (entries: Record<string, string>) => git.writeTree({ fs, dir: f.dir, tree: await Promise.all(Object.entries(entries).map(async ([path, value]) => ({ path, mode: '100644', type: 'blob' as const, oid: await git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) }) }))) });
      const worktreeTree = await tree(files), indexTree = worktreeTree;
      const commit = async (tree: string, message: string) => git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message } });
      const indexCommit = await commit(indexTree, 'index\n'), worktreeCommit = await commit(worktreeTree, 'worktree\n');
      return { ...f.previous, worktreeTree, indexTree, indexCommit, worktreeCommit, trackedWorktreeCommit: worktreeCommit };
    };
    const base = await snapshot({ existing: 'keep\n' });
    const cloud = await snapshot({ existing: 'keep\n', 'schema.ts': 'export const a = 1;\n' });
    const machine = await snapshot({ existing: 'keep\n', 'schema.ts': 'export const a = 2;\n' });
    const plan = await planSnapshotMerge(reader, base, cloud, machine);
    expect(plan.conflicts).toContain('schema.ts');
    expect(plan.mutations.some(mutation => mutation.path.includes('.gitspace-machine-'))).toBe(false);
    const merged = plan.mutations.find(mutation => mutation.path === 'schema.ts');
    expect(merged?.content).toBeDefined();
    const mergedText = new TextDecoder().decode(merged!.content!);
    expect(mergedText).toContain('<<<<<<< cloud\nexport const a = 1;\n');
    expect(mergedText).toContain('=======\nexport const a = 2;\n>>>>>>> machine\n');
  } finally { await f.close(); }
});

test('a held-back file the machine now sends leaves the cloud\'s record; one only the cloud recorded stays', async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const { objects } = GitLfsSnapshotSchema.parse({ objects: [{ oid: 'a'.repeat(64), size: 999, source: 'r2' }], heldBack: [] });
    const base: RuntimeGitCheckpoint = { ...f.previous, lfs: { objects, heldBack: [{ path: 'asset', kind: 'added' }] } };
    // The machine's capture of the same trees, its held-back file now sent.
    const machine: RuntimeGitCheckpoint = { ...f.previous, lfs: { objects, heldBack: [] } };
    const published = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: base, ...await planSnapshotMerge(reader, base, base, machine) }, f.request);
    if (published.isErr()) throw published.error;
    expect(published.value.lfs?.heldBack).toEqual([]);
    expect(published.value.worktreeCommit).not.toBe(base.worktreeCommit);
    // A held-back entry the cloud recorded after the machine's base is the cloud's to keep.
    const cloud: RuntimeGitCheckpoint = { ...base, lfs: { objects, heldBack: [{ path: 'asset', kind: 'added' }, { path: 'other', kind: 'modified' }] } };
    const plan = await planSnapshotMerge(reader, base, cloud, machine);
    expect(plan.machine?.lfs?.heldBack).toEqual([{ path: 'other', kind: 'modified' }]);
  } finally { await f.close(); }
});

for (const resolution of ['cache', 'cloud'] as const) for (const replacement of ['text', 'delete', 'binary'] as const) test(`${resolution} ${replacement} clean publication clears resolved conflicts while retaining untouched markers`, async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const snapshot = async (files: Record<string, string>): Promise<RuntimeGitCheckpoint> => {
      const tree = await git.writeTree({ fs, dir: f.dir, tree: await Promise.all(Object.entries(files).map(async ([path, value]) => ({ path, mode: '100644', type: 'blob' as const, oid: await git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) }) }))) });
      const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'conflict fixture\n' } });
      return { ...f.previous, worktreeTree: tree, worktreeCommit: commit, trackedWorktreeCommit: commit };
    };
    const base = await snapshot({ resolved: 'base\n', untouched: 'base\n' });
    const cloud = await snapshot({ resolved: 'cloud\n', untouched: 'cloud\n' });
    const machine = await snapshot({ resolved: 'machine\n', untouched: 'machine\n' });
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: cloud.worktreeCommit, force: true });
    const conflicted = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: cloud, ...await planSnapshotMerge(reader, base, cloud, machine) }, f.request);
    if (conflicted.isErr()) throw conflicted.error;
    expect(conflicted.value.conflicts).toEqual(['resolved', 'untouched']);
    const read = async (checkpoint: RuntimeGitCheckpoint, path: string) => new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: checkpoint.worktreeCommit, filepath: path })).blob);
    const markers = await read(conflicted.value, 'untouched');
    expect(markers).toContain('<<<<<<< cloud\n');
    const clean = replacement === 'binary' ? '\0resolved\u00ff' : 'resolved\n';
    const publish = async (previous: RuntimeGitCheckpoint, path: string) => {
      const files: Record<string, string> = { untouched: await read(previous, 'untouched') };
      if (replacement !== 'delete' || path === 'resolved') files.resolved = await read(previous, 'resolved');
      const entries = Object.fromEntries(Object.entries(files).filter(([name]) => replacement !== 'delete' || name !== path).map(([name, content]) => [name, name === path ? clean : content]));
      const plan = resolution === 'cache'
        ? await planSnapshotMerge(reader, previous, previous, await snapshot(entries))
        : { mutations: [{ path, content: replacement === 'delete' ? null : text.encode(clean) }] };
      const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous, ...plan }, f.request);
      if (result.isErr()) throw result.error;
      return result.value;
    };
    const partial = await publish(conflicted.value, 'resolved');
    if (replacement === 'delete') await expect(read(partial, 'resolved')).rejects.toThrow();
    else expect(await read(partial, 'resolved')).toBe(clean);
    expect(await read(partial, 'untouched')).toBe(markers);
    expect(partial.conflicts).toEqual(['untouched']);
    expect(partial.headCommit).toBe(base.headCommit);
    const resolved = await publish(partial, 'untouched');
    const safety = { ...resolved, conflicts: ['HEAD', 'resolved'] };
    const untouched = await planSnapshotMerge(reader, safety, safety, safety);
    expect(untouched.conflicts).toEqual(['HEAD', 'resolved']);
    const explicit = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: safety, mutations: [{ path: 'resolved', content: text.encode('resolved\n') }] }, f.request);
    if (explicit.isErr()) throw explicit.error;
    expect(explicit.value.conflicts).toEqual(['HEAD']);
    expect(explicit.value.headCommit).toBe(base.headCommit);
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.headCommit).toBe(base.headCommit);
  } finally { await f.close(); }
});

for (const side of ['machine', 'machine behind the cloud', 'cloud'] as const) test(`a conflict in a file that isn't UTF-8 is settled from the ${side} by moving the machine's copy over it or deleting every copy`, async () => {
  const f = await fixture();
  try {
    type Files = Record<string, Uint8Array>;
    // "Crème brûlée" in Latin-1, which no merge can mark.
    const latin = (value: string) => Uint8Array.from(value, character => character.charCodeAt(0));
    const snapshot = async (files: Files): Promise<RuntimeGitCheckpoint> => {
      const blobs = async (entries: Array<[string, Uint8Array]>) => Promise.all(entries.map(async ([path, blob]) => ({ path, mode: '100644', type: 'blob' as const, oid: await git.writeBlob({ fs, dir: f.dir, blob }) })));
      const listed = Object.entries(files);
      const menus = await git.writeTree({ fs, dir: f.dir, tree: await blobs(listed.filter(([path]) => path.startsWith('menus/')).map(([path, content]) => [path.slice(6), content])) });
      const tree = await git.writeTree({ fs, dir: f.dir, tree: [...await blobs(listed.filter(([path]) => !path.startsWith('menus/'))), { path: 'menus', mode: '40000', type: 'tree', oid: menus }] });
      const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'menu\n' } });
      return { ...f.previous, worktreeTree: tree, worktreeCommit: commit, trackedWorktreeCommit: commit };
    };
    const filesOf = async (checkpoint: RuntimeGitCheckpoint) => {
      const files: Files = {};
      for (const path of await git.listFiles({ fs, dir: f.dir, ref: checkpoint.worktreeCommit })) files[path] = (await git.readBlob({ fs, dir: f.dir, oid: checkpoint.worktreeCommit, filepath: path })).blob;
      return files;
    };
    const publish = async (base: RuntimeGitCheckpoint, cloud: RuntimeGitCheckpoint, machine: Files) => {
      const written = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: cloud, ...await planSnapshotMerge(f.repo, base, cloud, { ...await snapshot(machine), conflicts: undefined }) }, f.request);
      if (written.isErr()) throw written.error;
      return written.value;
    };
    const edit = async (previous: RuntimeGitCheckpoint, mutations: Array<{ path: string; content: Uint8Array | null }>) => {
      const written = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous, mutations }, f.request);
      if (written.isErr()) throw written.error;
      return written.value;
    };
    /** Writes and deletes files, from the side under test. */
    const settle = async (cloud: RuntimeGitCheckpoint, changes: Record<string, Uint8Array | null>) => {
      if (side === 'cloud') return edit(cloud, Object.entries(changes).map(([path, content]) => ({ path, content })));
      const files = await filesOf(cloud);
      for (const [path, content] of Object.entries(changes)) { if (content) files[path] = content; else delete files[path]; }
      // Behind: the cloud took another edit since the version the machine holds.
      return publish(cloud, side === 'machine' ? cloud : await edit(cloud, [{ path: 'hours', content: text.encode(`${cloud.worktreeCommit}\n`) }]), files);
    };
    const copies = async (checkpoint: RuntimeGitCheckpoint) => Object.keys(await filesOf(checkpoint)).filter(path => path.startsWith('menus/desserts.txt.gitspace-machine-'));
    const base = await snapshot({ hours: text.encode('9 to 5\n'), 'menus/desserts.txt': latin('Cr\u00e8me br\u00fbl\u00e9e 6\n') });
    const cloud = await snapshot({ hours: text.encode('9 to 5\n'), 'menus/desserts.txt': latin('Cr\u00e8me br\u00fbl\u00e9e 7\n') });
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: cloud.worktreeCommit, force: true });
    const theirs = latin('Cr\u00e8me br\u00fbl\u00e9e 8\n');
    const conflicted = await publish(base, cloud, { hours: text.encode('9 to 5\n'), 'menus/desserts.txt': theirs });
    expect(conflicted.conflicts).toEqual(['menus/desserts.txt']);
    const [copy] = await copies(conflicted);
    if (!copy) throw new Error('The merge kept no machine copy');

    const moved = await settle(conflicted, { [copy]: null, 'menus/desserts.txt': theirs });
    expect(moved.conflicts).toEqual([]);
    expect((await filesOf(moved))['menus/desserts.txt']).toEqual(theirs);

    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: conflicted.worktreeCommit, force: true });
    const deleted = await settle(conflicted, { [copy]: null });
    expect(deleted.conflicts).toEqual([]);
    expect((await filesOf(deleted))['menus/desserts.txt']).toEqual(latin('Cr\u00e8me br\u00fbl\u00e9e 7\n'));

    // A second machine's copy keeps the file in conflict until it goes too.
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: conflicted.worktreeCommit, force: true });
    const twice = await publish(base, conflicted, { hours: text.encode('9 to 5\n'), 'menus/desserts.txt': latin('Cr\u00e8me br\u00fbl\u00e9e 9\n') });
    expect(await copies(twice)).toHaveLength(2);
    const [first, second] = await copies(twice);
    if (!first || !second) throw new Error('A machine copy is missing');
    const one = await settle(twice, { [first]: null });
    expect(one.conflicts).toEqual(['menus/desserts.txt']);
    expect((await settle(one, { [second]: null })).conflicts).toEqual([]);

    // Markers in the file itself outlive the copy.
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: conflicted.worktreeCommit, force: true });
    const markers = await edit(conflicted, [{ path: 'menus/desserts.txt', content: text.encode('<<<<<<< cloud\nTart\n||||||| base\nPie\n=======\nCake\n>>>>>>> machine\n') }]);
    expect((await settle(markers, { [copy]: null })).conflicts).toEqual(['menus/desserts.txt']);
  } finally { await f.close(); }
});

test('a HEAD conflict stays through sync and clears once a machine moves its branch to where the branch then is', async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const head = f.previous.headCommit;
    if (!head) throw new Error('Fixture has no head');
    const child = async (message: string) => git.writeCommit({ fs, dir: f.dir, commit: { tree: f.previous.worktreeTree, parent: [head], author, committer: author, message } });
    const conflicted = { ...f.previous, conflicts: ['HEAD'] };
    // Sync put the machine on the cloud's head, which is its base: nothing it chose.
    expect((await planSnapshotMerge(reader, conflicted, conflicted, f.previous)).conflicts).toEqual(['HEAD']);
    // A commit on the cloud's head.
    const next = await child('next\n');
    expect((await planSnapshotMerge(reader, conflicted, conflicted, { ...f.previous, headCommit: next })).conflicts).toEqual([]);
    // The cloud's head moved, and the machine checked that head out.
    const moved = { ...conflicted, headCommit: next };
    expect((await planSnapshotMerge(reader, f.previous, moved, { ...f.previous, headCommit: next })).conflicts).toEqual([]);
    // The machine moved elsewhere while the cloud's head moved: the branch heads diverge again.
    const other = await child('other\n');
    expect((await planSnapshotMerge(reader, f.previous, moved, { ...f.previous, headCommit: other })).conflicts).toEqual(['HEAD']);
    // Keeping the cloud's head (sync resolve): a write that changes no file publishes the conflict list without HEAD.
    const kept = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: { ...f.previous, conflicts: ['HEAD', 'other'] }, mutations: [], conflicts: ['other'] }, f.request);
    if (kept.isErr()) throw kept.error;
    expect([kept.value.conflicts, kept.value.headCommit, kept.value.worktreeTree]).toEqual([['other'], head, f.previous.worktreeTree]);
  } finally { await f.close(); }
});

for (const publication of ['cloud', 'cache'] as const) test(`${publication} publication introduces conflict flags for marker content and clears them only after resolution`, async () => {
  const f = await fixture();
  try {
    const reader = { ...f.repo, readBlob: async (oid: string) => new Blob([Uint8Array.from((await git.readBlob({ fs, dir: f.dir, oid })).blob)]) };
    const publish = async (previous: RuntimeGitCheckpoint, content: string) => {
      const mutations = [{ path: 'script', content: text.encode(content) }];
      const blob = await git.writeBlob({ fs, dir: f.dir, blob: text.encode(content) });
      const entries = (await git.readTree({ fs, dir: f.dir, oid: previous.worktreeTree })).tree.map(entry => entry.path === 'script' ? { ...entry, oid: blob } : entry);
      const tree = await git.writeTree({ fs, dir: f.dir, tree: entries });
      const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [previous.worktreeCommit], author, committer: author, message: 'cache edit\n' } });
      const machine = { ...previous, worktreeTree: tree, worktreeCommit: commit, trackedWorktreeCommit: commit };
      const plan = publication === 'cache' ? await planSnapshotMerge(reader, previous, previous, machine) : { mutations };
      const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous, ...plan }, f.request);
      if (result.isErr()) throw result.error;
      expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: result.value.worktreeCommit, filepath: 'script' })).blob)).toBe(content);
      return result.value;
    };
    const marked = await publish(f.previous, 'text prefix\n<<<<<<< cloud\nours\n||||||| base\nbefore\n=======\ntheirs\n>>>>>>> machine\n');
    expect(marked.conflicts).toEqual(['script']);
    const partial = await publish(marked, 'ours\n>>>>>>> machine\n');
    expect(partial.conflicts).toEqual(['script']);
    const clean = await publish(partial, 'resolved\n');
    expect(clean.conflicts).toEqual([]);
    expect(clean.headCommit).toBe(f.previous.headCommit);
    expect(clean.indexCommit).toBe(f.previous.indexCommit);
  } finally { await f.close(); }
});

test('first machine publication creates the canonical ref even when all uploaded trees are unchanged', async () => {
  const f = await fixture();
  try {
    await git.deleteRef({ fs, dir: f.dir, ref: f.previous.checkpointRef });
    const machine = { ...f.previous, checkpointRef: 'refs/gitspace/machines/cache/checkpoints' };
    await git.writeRef({ fs, dir: f.dir, ref: machine.checkpointRef, value: machine.worktreeCommit });
    const input = { repository: 'fixture', workspaceId: 'workspace', previous: machine, machine, mutations: [], forcePublication: true };
    const accepted = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (accepted.isErr()) throw accepted.error;
    expect(await git.resolveRef({ fs, dir: f.dir, ref: f.previous.checkpointRef })).toBe(accepted.value.worktreeCommit);
    expect(accepted.value.checkpointRef).toBe(f.previous.checkpointRef);
    expect(accepted.value.worktreeTree).toBe(machine.worktreeTree);
    expect(accepted.value.headCommit).toBe(machine.headCommit);
    expect(accepted.value.indexCommit).toBe(machine.indexCommit);
    const replay = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (replay.isErr()) throw replay.error;
    expect(replay.value).toEqual(accepted.value);
  } finally { await f.close(); }
});

test('migrated cloud edits and machine merges preserve runtime and immutable numeric legacy refs', async () => {
  const f = await fixture();
  try {
    await git.deleteRef({ fs, dir: f.dir, ref: f.previous.checkpointRef });
    const legacyRef = `${f.previous.checkpointRef}/9`;
    const runtimeRef = 'refs/gitspace/spaces/workspace/runtime/checkpoints';
    await git.writeRef({ fs, dir: f.dir, ref: legacyRef, value: f.previous.worktreeCommit });
    await git.writeRef({ fs, dir: f.dir, ref: runtimeRef, value: f.previous.worktreeCommit });
    const migrated = { ...f.previous, checkpointRef: runtimeRef };
    const edited = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: migrated, mutations: [{ path: 'script', content: text.encode('fresh cloud edit') }] }, f.request);
    if (edited.isErr()) throw edited.error;
    expect(edited.value.checkpointRef).toBe(runtimeRef);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: runtimeRef })).toBe(edited.value.worktreeCommit);
    const machine = { ...edited.value, checkpointRef: 'refs/gitspace/machines/cache/checkpoints' };
    const merged = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: edited.value, machine, mutations: [{ path: 'script', content: text.encode('fresh machine merge') }] }, f.request);
    if (merged.isErr()) throw merged.error;
    expect(merged.value.checkpointRef).toBe(runtimeRef);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: runtimeRef })).toBe(merged.value.worktreeCommit);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: legacyRef })).toBe(f.previous.worktreeCommit);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: merged.value.worktreeCommit, filepath: 'script' })).blob)).toBe('fresh machine merge');
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: f.previous.worktreeCommit, filepath: 'script' })).blob)).toBe('before');
  } finally { await f.close(); }
});

for (const publication of ['initial', 'recovery'] as const) test(`${publication} machine publication discovers unchanged conflict markers without metadata`, async () => {
  const f = await fixture();
  try {
    const markers = '<<<<<<< cloud\nours\n=======\ntheirs\n>>>>>>> machine\n';
    const blob = await git.writeBlob({ fs, dir: f.dir, blob: text.encode(markers) });
    const nested = await git.writeTree({ fs, dir: f.dir, tree: [{ path: 'conflict', mode: '100644', type: 'blob', oid: blob }] });
    const tree = await git.writeTree({ fs, dir: f.dir, tree: [{ path: 'nested', mode: '040000', type: 'tree', oid: nested }] });
    const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'Existing markers without metadata\n' } });
    const checkpoint = { ...f.previous, worktreeCommit: commit, trackedWorktreeCommit: commit, worktreeTree: tree, conflicts: [] };
    await git.writeRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef, value: commit, force: true });
    const plan = publication === 'initial'
      ? { machine: checkpoint, mutations: [], forcePublication: true }
      : await planSnapshotMerge(f.repo, checkpoint, checkpoint, checkpoint, { forcePublication: true });
    const input = { repository: 'fixture', workspaceId: 'workspace', previous: checkpoint, ...plan };
    const accepted = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (accepted.isErr()) throw accepted.error;
    expect(accepted.value.conflicts).toEqual(['nested/conflict']);
    expect(accepted.value.worktreeTree).toBe(tree);
    expect(accepted.value.headCommit).toBe(checkpoint.headCommit);
    expect(accepted.value.indexCommit).toBe(checkpoint.indexCommit);
    const replay = await writeArtifactsSnapshot(f.repo, input, f.request);
    if (replay.isErr()) throw replay.error;
    expect(replay.value).toEqual(accepted.value);
  } finally { await f.close(); }
}, 5000);

for (const publication of ['initial', 'recovery', 'no-inventory'] as const) test(`${publication} merge-planned complete marker rescan drops deleted and clean conflicts instead of retaining checkpoint flags`, async () => {
  const f = await fixture();
  try {
    const clean = await git.writeBlob({ fs, dir: f.dir, blob: text.encode('resolved text\n') });
    const marked = await git.writeBlob({ fs, dir: f.dir, blob: text.encode('<<<<<<< cloud\nunresolved\n=======\ntheirs\n>>>>>>> machine\n') });
    const tree = await git.writeTree({ fs, dir: f.dir, tree: [
      { path: 'script', mode: '100644', type: 'blob', oid: clean },
      { path: 'still-marked', mode: '100644', type: 'blob', oid: marked },
    ] });
    const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'Recovered worktree with stale conflict flags\n' } });
    const checkpoint = { ...f.previous, worktreeCommit: commit, trackedWorktreeCommit: commit, worktreeTree: tree, conflicts: ['removed', 'script', 'still-marked'] };
    await git.writeRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef, value: commit, force: true });
    const plan = publication === 'no-inventory'
      ? { machine: checkpoint, mutations: [] }
      : await planSnapshotMerge(f.repo, checkpoint, checkpoint, checkpoint, { forcePublication: true });
    if (publication === 'initial') await git.deleteRef({ fs, dir: f.dir, ref: checkpoint.checkpointRef });
    const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: checkpoint, ...plan }, f.request);
    if (result.isErr()) throw result.error;
    expect(result.value.conflicts).toEqual(['still-marked']);
  } finally { await f.close(); }
});

test('ordinary marker scanning reads only the changed blob in a large tree', async () => {
  const f = await fixture();
  try {
    const unchanged = await git.writeBlob({ fs, dir: f.dir, blob: text.encode('unchanged\n') });
    const changed = await git.writeBlob({ fs, dir: f.dir, blob: text.encode('<<<<<<< cloud\nchanged\n') });
    const entries = Array.from({ length: 1000 }, (_, index) => ({ path: `file-${index}`, mode: '100644', type: 'blob' as const, oid: unchanged }));
    const tree = await git.writeTree({ fs, dir: f.dir, tree: entries });
    const nextTree = await git.writeTree({ fs, dir: f.dir, tree: entries.map(entry => entry.path === 'file-0' ? { ...entry, oid: changed } : entry) });
    const base = { ...f.previous, worktreeTree: tree };
    const reads: string[] = [];
    const reader = { ...f.repo, readBlob: async (oid: string) => { reads.push(oid); return f.repo.readBlob(oid); } };
    const plan = await planSnapshotMerge(reader, base, base, { ...base, worktreeTree: nextTree });
    expect(plan.conflicts).toEqual(['file-0']);
    expect(reads).toEqual([changed]);
  } finally { await f.close(); }
});

test('a machine fast-forward over an unchanged cloud publishes the machine trees, reading only changed directories and uncommitted files', async () => {
  const f = await fixture();
  try {
    const blob = (value: string) => git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) });
    const files = async (count: number, value: string) => Promise.all(Array.from({ length: count }, async (_, index) => ({ path: `file-${index}`, mode: '100644', type: 'blob' as const, oid: await blob(`${value} ${index}\n`) })));
    const untouched = await git.writeTree({ fs, dir: f.dir, tree: await files(200, 'untouched') });
    const before = await git.writeTree({ fs, dir: f.dir, tree: await files(20, 'before') });
    const pulled = await files(20, 'after');
    // A pull brings the twenty committed files; the marked file is a local merge result, not yet committed.
    const committed = await git.writeTree({ fs, dir: f.dir, tree: pulled });
    const marked = await blob('<<<<<<< cloud\nours\n=======\ntheirs\n>>>>>>> machine\n');
    const after = await git.writeTree({ fs, dir: f.dir, tree: [...pulled, { path: 'marked', mode: '100644', type: 'blob', oid: marked }] });
    const root = async (changed: string, extra: Array<{ path: string; mode: string; type: 'blob'; oid: string }>) => git.writeTree({ fs, dir: f.dir, tree: [{ path: 'stable', mode: '040000', type: 'tree', oid: untouched }, { path: 'moving', mode: '040000', type: 'tree', oid: changed }, ...extra] });
    const baseTree = await root(before, [{ path: 'conflicted', mode: '100644', type: 'blob', oid: await blob('<<<<<<< cloud\nold\n') }]);
    const machineTree = await root(after, []);
    const commit = async (tree: string, parent: string[]) => git.writeCommit({ fs, dir: f.dir, commit: { tree, parent, author, committer: author, message: 'snapshot\n' } });
    const baseCommit = await commit(baseTree, [f.previous.worktreeCommit]);
    const base: RuntimeGitCheckpoint = { ...f.previous, worktreeCommit: baseCommit, trackedWorktreeCommit: baseCommit, worktreeTree: baseTree, indexTree: baseTree, conflicts: ['conflicted'] };
    await git.writeRef({ fs, dir: f.dir, ref: base.checkpointRef, value: baseCommit, force: true });
    const headCommit = await commit(await root(committed, []), [baseCommit]);
    const machineCommit = await commit(machineTree, [headCommit]);
    const machine: RuntimeGitCheckpoint = { ...base, checkpointRef: 'refs/gitspace/machines/cache/snapshot', worktreeCommit: machineCommit, trackedWorktreeCommit: machineCommit, worktreeTree: machineTree, indexTree: machineTree, indexCommit: machineCommit, headCommit };
    f.fetched.length = 0;
    const reads: string[] = [];
    const plan = await planSnapshotMerge({ ...f.repo, readBlob: async (oid: string) => { reads.push(oid); return f.repo.readBlob(oid); } }, base, base, machine);
    expect(f.fetched).not.toContain(untouched);
    expect(reads).toEqual([marked]);
    const accepted = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: base, ...plan }, f.request);
    if (accepted.isErr()) throw accepted.error;
    expect(f.fetched).not.toContain(untouched);
    expect(accepted.value).toMatchObject({ worktreeTree: machineTree, indexTree: machineTree, headCommit, checkpointRef: base.checkpointRef, conflicts: ['moving/marked'] });
    expect(await git.resolveRef({ fs, dir: f.dir, ref: base.checkpointRef })).toBe(accepted.value.worktreeCommit);
    expect((await git.readCommit({ fs, dir: f.dir, oid: accepted.value.trackedWorktreeCommit })).commit.tree).toBe(machineTree);
  } finally { await f.close(); }
});

test('a merge over a cloud that also moved reads only the directories either side changed', async () => {
  const f = await fixture();
  try {
    const blob = (value: string) => git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) });
    const untouched = await git.writeTree({ fs, dir: f.dir, tree: await Promise.all(Array.from({ length: 200 }, async (_, index) => ({ path: `file-${index}`, mode: '100644', type: 'blob' as const, oid: await blob(`untouched ${index}\n`) }))) });
    const snapshot = async (cloudFile: string, machineFile: string): Promise<RuntimeGitCheckpoint> => {
      const cloudDir = await git.writeTree({ fs, dir: f.dir, tree: [{ path: 'notes', mode: '100644', type: 'blob', oid: await blob(cloudFile) }] });
      const machineDir = await git.writeTree({ fs, dir: f.dir, tree: [{ path: 'notes', mode: '100644', type: 'blob', oid: await blob(machineFile) }] });
      const tree = await git.writeTree({ fs, dir: f.dir, tree: [{ path: 'stable', mode: '040000', type: 'tree', oid: untouched }, { path: 'cloud', mode: '040000', type: 'tree', oid: cloudDir }, { path: 'machine', mode: '040000', type: 'tree', oid: machineDir }] });
      const commit = await git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'snapshot\n' } });
      return { ...f.previous, worktreeCommit: commit, trackedWorktreeCommit: commit, indexCommit: commit, worktreeTree: tree, indexTree: tree, conflicts: [] };
    };
    // HEAD is the base snapshot, as in a checkout: the machine's uncommitted files are only its edit.
    const initial = await snapshot('before\n', 'before\n');
    const atBase = (checkpoint: RuntimeGitCheckpoint) => ({ ...checkpoint, headCommit: initial.worktreeCommit });
    const base = atBase(initial), cloud = atBase(await snapshot('cloud edit\n', 'before\n')), machine = atBase(await snapshot('before\n', 'machine edit\n'));
    await git.writeRef({ fs, dir: f.dir, ref: cloud.checkpointRef, value: cloud.worktreeCommit, force: true });
    f.fetched.length = 0;
    const plan = await planSnapshotMerge(f.repo, base, cloud, machine);
    expect(f.fetched).not.toContain(untouched);
    const merged = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: cloud, ...plan }, f.request);
    if (merged.isErr()) throw merged.error;
    const read = async (path: string) => new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: merged.value.worktreeCommit, filepath: path })).blob);
    expect([await read('cloud/notes'), await read('machine/notes'), await read('stable/file-7')]).toEqual(['cloud edit\n', 'machine edit\n', 'untouched 7\n']);
  } finally { await f.close(); }
});

test('a merge where the cloud and the machine took the same commit reads none of its files, only what the machine has not committed', async () => {
  const f = await fixture();
  try {
    const blob = (value: string) => git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) });
    const shared = async (value: string) => git.writeTree({ fs, dir: f.dir, tree: await Promise.all(Array.from({ length: 20 }, async (_, index) => ({ path: `file-${index}`, mode: '100644', type: 'blob' as const, oid: await blob(`${value} ${index}\n`) }))) });
    const marked = await blob('<<<<<<< cloud\nours\n=======\ntheirs\n>>>>>>> machine\n');
    const edited = await blob('machine edit\n');
    const root = async (sharedTree: string, cloudFile: string, machineFile: string, both: string | null) => git.writeTree({ fs, dir: f.dir, tree: [
      { path: 'shared', mode: '040000', type: 'tree', oid: sharedTree }, { path: 'cloud-notes', mode: '100644', type: 'blob', oid: cloudFile }, { path: 'machine-notes', mode: '100644', type: 'blob', oid: machineFile },
      ...both ? [{ path: 'both-marked', mode: '100644', type: 'blob' as const, oid: both }] : [],
    ] });
    const commit = async (tree: string) => git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'snapshot\n' } });
    const checkpoint = async (tree: string, headCommit: string): Promise<RuntimeGitCheckpoint> => {
      const worktreeCommit = await commit(tree);
      return { ...f.previous, worktreeCommit, trackedWorktreeCommit: worktreeCommit, indexCommit: worktreeCommit, worktreeTree: tree, indexTree: tree, headCommit, conflicts: [] };
    };
    const [before, after, plain] = await Promise.all([shared('before'), shared('after'), blob('before\n')]);
    const baseTree = await root(before, plain, plain, null);
    const baseHead = await commit(baseTree);
    // Both sides are on the commit that changed the twenty shared files. The machine has it committed; its own edit and a
    // file both sides hold with markers are not committed there.
    const head = await commit(await root(after, plain, plain, null));
    const base = await checkpoint(baseTree, baseHead);
    const cloud = await checkpoint(await root(after, await blob('cloud edit\n'), plain, marked), head);
    const machine = await checkpoint(await root(after, plain, edited, marked), head);
    const reads: string[] = [];
    const plan = await planSnapshotMerge({ ...f.repo, readBlob: async (oid: string) => { reads.push(oid); return f.repo.readBlob(oid); } }, base, cloud, machine);
    expect(reads.sort()).toEqual([edited, marked].sort());
    expect(plan.conflicts).toEqual(['both-marked']);
    expect(plan.mutations?.map(mutation => mutation.path)).toEqual(['machine-notes']);
  } finally { await f.close(); }
});

for (const scan of ['every uncommitted file', 'only recorded conflicts'] as const) test(`a machine with ${scan === 'every uncommitted file' ? 'as many uncommitted files as the marker scan takes' : 'one uncommitted file more than the marker scan takes'} has ${scan} read for markers`, async () => {
  const f = await fixture();
  try {
    const blob = (value: string) => git.writeBlob({ fs, dir: f.dir, blob: text.encode(value) });
    const marker = '<<<<<<< cloud\nours\n=======\ntheirs\n>>>>>>> machine\n';
    // Three of the machine's uncommitted files matter: a recorded conflict still marked, one resolved, and a new marked file.
    const bulk = MARKER_SCAN_PATHS - (scan === 'every uncommitted file' ? 3 : 2);
    const files = (value: string) => Promise.all(Array.from({ length: bulk }, async (_, index) => ({ path: `file-${index}`, mode: '100644', type: 'blob' as const, oid: await blob(`${value} ${index}\n`) })));
    const [marked, edited, resolved, fresh] = await Promise.all([blob(marker), blob(`${marker}edited\n`), blob('resolved\n'), blob(`${marker}new\n`)]);
    const named = (still: string, was: string, more: string[]) => [{ path: 'still', oid: still }, { path: 'was', oid: was }, ...more.map(oid => ({ path: 'fresh', oid }))].map(entry => ({ ...entry, mode: '100644', type: 'blob' as const }));
    const baseTree = await git.writeTree({ fs, dir: f.dir, tree: [...await files('before'), ...named(marked, marked, [])] });
    const machineTree = await git.writeTree({ fs, dir: f.dir, tree: [...await files('after'), ...named(edited, resolved, [fresh])] });
    const commit = (tree: string, parent: string) => git.writeCommit({ fs, dir: f.dir, commit: { tree, parent: [parent], author, committer: author, message: 'snapshot\n' } });
    const baseCommit = await commit(baseTree, f.previous.worktreeCommit);
    // HEAD is the base: everything the machine changed is uncommitted there.
    const base: RuntimeGitCheckpoint = { ...f.previous, worktreeCommit: baseCommit, trackedWorktreeCommit: baseCommit, indexCommit: baseCommit, worktreeTree: baseTree, indexTree: baseTree, headCommit: baseCommit, conflicts: ['still', 'was'] };
    const machineCommit = await commit(machineTree, baseCommit);
    const machine: RuntimeGitCheckpoint = { ...base, checkpointRef: 'refs/gitspace/machines/cache/snapshot', worktreeCommit: machineCommit, trackedWorktreeCommit: machineCommit, indexCommit: machineCommit, worktreeTree: machineTree, indexTree: machineTree };
    const reads: string[] = [];
    const plan = await planSnapshotMerge({ ...f.repo, readBlob: async (oid: string) => { reads.push(oid); return f.repo.readBlob(oid); } }, base, base, machine);
    if (scan === 'every uncommitted file') {
      expect(reads).toHaveLength(MARKER_SCAN_PATHS);
      expect(plan.conflicts).toEqual(['fresh', 'still']);
    } else {
      expect(reads.sort()).toEqual([edited, resolved].sort());
      expect(plan.conflicts).toEqual(['still']);
    }
  } finally { await f.close(); }
}, 20000);

for (const publication of ['cloud', 'cache', 'initial', 'recovery'] as const) test(`${publication} marker scanning ignores non-text marker-like objects`, async () => {
  const f = await fixture();
  try {
    const marker = '<<<<<<< cloud\nours\n=======\ntheirs\n>>>>>>> machine\n';
    const oversized = new Uint8Array(8 * 1024 * 1024 + 1).fill(97);
    oversized.set(text.encode(marker));
    const mutations = [
      { path: 'binary', content: text.encode(`\0\n${marker}`) },
      { path: 'invalid-utf8', content: new Uint8Array([255, 10, ...text.encode(marker)]) },
      { path: 'lfs', content: text.encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123\n${marker}`) },
      { path: 'oversized', content: oversized },
      { path: 'symlink', content: text.encode(marker), mode: '120000' },
      { path: 'real-text', content: text.encode(marker) },
    ];
    const entries = await Promise.all(mutations.map(async mutation => ({ path: mutation.path, mode: mutation.mode ?? '100644', type: 'blob' as const, oid: await git.writeBlob({ fs, dir: f.dir, blob: mutation.content }) })));
    const tree = await git.writeTree({ fs, dir: f.dir, tree: entries });
    const machine = { ...f.previous, worktreeTree: tree };
    if (publication === 'recovery') {
      const recovered = await planSnapshotMerge(f.repo, machine, machine, machine, { forcePublication: true });
      expect(recovered.conflicts).toEqual(['real-text']);
      return;
    }
    const plan = publication === 'cache'
      ? await planSnapshotMerge(f.repo, f.previous, f.previous, machine)
      : publication === 'initial' ? { machine, mutations } : { mutations };
    const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: f.previous, ...plan }, f.request);
    if (result.isErr()) throw result.error;
    expect(result.value.conflicts).toEqual(['real-text']);
  } finally { await f.close(); }
}, 10000);

test('workspace branches move only to held commits, and tags and pull heads resolve from the read advertisement', async () => {
  const f = await fixture();
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (!url.includes('git-upload-pack')) return f.request(url, init);
    const child = Bun.spawn(['git', '-c', 'core.bare=true', 'upload-pack', '--stateless-rpc', '--advertise-refs', f.dir], { stdout: 'pipe', stderr: 'pipe' });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = { ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported };
  const removed: string[] = [];
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, list: unsupported, delete: async name => {
    if (name === 'workspace-missing') throw Object.assign(new Error('Repository not found'), { name: 'ArtifactsError', code: 'NOT_FOUND' });
    removed.push(name);
    return true;
  } });
  try {
    const head = f.previous.worktreeCommit;
    await code.setBranch('fixture', 'feature/cloud', head);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/feature/cloud' })).toBe(head);
    const minted = f.credentials().minted;
    await code.setBranch('fixture', 'feature/cloud', head);
    expect(f.credentials().minted).toBe(minted);
    const next = await git.writeCommit({ fs, dir: f.dir, commit: { tree: f.tree, parent: [head], author, committer: author, message: 'next\n' } });
    await code.setBranch('fixture', 'feature/cloud', next);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: 'refs/heads/feature/cloud' })).toBe(next);
    await expect(code.setBranch('fixture', 'absent', 'f'.repeat(40))).rejects.toThrow();
    expect(await git.listBranches({ fs, dir: f.dir })).not.toContain('absent');
    await git.annotatedTag({ fs, dir: f.dir, ref: 'v1', object: head, tagger: author, message: 'v1\n' });
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/pull/7/head', value: next });
    await git.writeRef({ fs, dir: f.dir, ref: 'refs/tags/lightweight', value: next });
    expect(await code.resolveAdvertisedRef('fixture', 'refs/tags/v1')).toBe(head);
    expect(await code.resolveAdvertisedRef('fixture', 'refs/pull/7/head')).toBe(next);
    expect(await code.resolveAdvertisedRef('fixture', 'refs/tags/lightweight')).toBe(next);
    expect(await code.resolveAdvertisedRef('fixture', 'refs/tags/missing')).toBeNull();
    await expect(code.resolveAdvertisedRef('fixture', 'refs/heads/main')).rejects.toThrow('Unsupported advertised ref');
    expect(await code.deleteRepository('workspace-gone')).toBe(true);
    expect(await code.deleteRepository('workspace-missing')).toBe(false);
    expect(removed).toEqual(['workspace-gone']);
  } finally { request.mockRestore(); await f.close(); }
});

for (const protocolVersion of [0, 2] as const) test(`cloud transfer imports public branch, tag and PR object graphs over Git v${protocolVersion} and updates an existing fork without machines`, async () => {
  const source = await fixture();
  const target = await fixture();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };
  const repository = (f: typeof source, host: string): ArtifactsRepo => ({
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported,
    info: async () => ({ ...await f.repo.info(), remote: `https://${host}/repo.git` }),
    readCommit: async oid => {
      try { return await f.repo.readCommit(oid); }
      catch (error) { if (error instanceof git.Errors.NotFoundError) return null; throw error; }
    },
    log: async options => {
      const result = Bun.spawnSync(['git', '-C', f.dir, 'rev-list', `--max-count=${options?.limit ?? 1}`, `${options?.ref ?? 'HEAD'}^{commit}`]);
      if (result.exitCode !== 0) return [];
      return Promise.all(new TextDecoder().decode(result.stdout).trim().split('\n').map(oid => f.repo.readCommit(oid)));
    },
  });
  const sourceRepo = repository(source, 'source-artifacts.invalid');
  const targetRepo = repository(target, 'target.invalid');
  let originRequests = 0;
  const originTransferBytes: number[] = [];
  let originAvailable = true;
  let concurrentBranch: string | null = null;
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const dir = url.hostname === 'source.invalid' || url.hostname === 'source-artifacts.invalid' ? source.dir : url.hostname === 'target.invalid' ? target.dir : null;
    if (!dir) throw new Error('Unexpected network destination');
    if (url.hostname === 'source.invalid') {
      originRequests += 1;
      if (!originAvailable) throw new Error('Origin unavailable');
      if (concurrentBranch && url.pathname.endsWith('/git-upload-pack')) {
        await git.writeRef({ fs, dir: target.dir, ref: concurrentBranch, value: target.previous.worktreeCommit });
        concurrentBranch = null;
      }
    }
    const headers = new Headers(init?.headers);
    if (url.hostname === 'source.invalid') expect(headers.get('authorization')).toBeNull();
    else expect(headers.get('authorization')).toBe('Bearer secret');
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const child = Bun.spawn(['git', '-c', 'core.bare=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), dir], {
      stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? headers.get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error(error);
    if (url.hostname === 'source.invalid' && service === 'upload-pack' && !advertise) originTransferBytes.push(bytes.byteLength);
    return new Response(advertise && service === 'upload-pack' ? new Blob(['001e# service=git-upload-pack\n0000', bytes]) : bytes);
  }, { preconnect: fetch.preconnect }));
  const code = new ArtifactsCodeStore({ get: async name => name === 'source' ? sourceRepo : targetRepo, create: unsupported, import: unsupported, list: unsupported, delete: unsupported });
  try {
    // Already-held history is larger than the allowed transfer below, even though the
    // requested tip no longer contains this file. Negotiation must retain its ancestry.
    const history = new Uint8Array(256 * 1024);
    let seed = 1;
    for (let index = 0; index < history.length; index++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      history[index] = seed & 255;
    }
    for (const f of [source, target]) {
      const historyBlob = await git.writeBlob({ fs, dir: f.dir, blob: history });
      const historyTree = await git.writeTree({ fs, dir: f.dir, tree: [{ mode: '100644', path: 'history-only', oid: historyBlob, type: 'blob' }] });
      const common = await git.writeCommit({ fs, dir: f.dir, commit: { tree: historyTree, parent: [f.previous.worktreeCommit], author, committer: author, message: 'shared history\n' } });
      await git.writeRef({ fs, dir: f.dir, ref: 'refs/heads/main', value: common, force: true });
    }
    const base = await git.resolveRef({ fs, dir: source.dir, ref: 'refs/heads/main' });
    const blob = await git.writeBlob({ fs, dir: source.dir, blob: text.encode('new public ref content') });
    const tree = await git.writeTree({ fs, dir: source.dir, tree: [{ mode: '100755', path: 'new-script', oid: blob, type: 'blob' }] });
    const head = await git.writeCommit({ fs, dir: source.dir, commit: { tree, parent: [base], author, committer: author, message: 'new branch\n' } });
    const tagHead = await git.writeCommit({ fs, dir: source.dir, commit: { tree, parent: [head], author, committer: author, message: 'tagged commit\n' } });
    const pullHead = await git.writeCommit({ fs, dir: source.dir, commit: { tree, parent: [head], author, committer: author, message: 'pull request commit\n' } });
    const addUnrelatedRefs = async () => {
      const commands = Array.from({ length: 1200 }, (_, index) => `create refs/pull/${1000 + index}/head ${head}\n`).join('');
      const child = Bun.spawn(['git', '-C', source.dir, 'update-ref', '--stdin'], { stdin: new Response(commands).body, stdout: 'pipe', stderr: 'pipe' });
      const error = await new Response(child.stderr).text();
      if (await child.exited !== 0) throw new Error(error);
    };
    // A v0 advertisement cannot fit these refs in 64 KiB. V2 must filter on the server,
    // not download every unrelated PR before selecting the omitted source ref.
    if (protocolVersion === 2) await addUnrelatedRefs();
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/develop', value: head });
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/pull/9/head', value: pullHead });
    await git.annotatedTag({ fs, dir: source.dir, ref: 'release-v2', object: tagHead, tagger: author, message: 'release\n' });
    const tagObject = await git.resolveRef({ fs, dir: source.dir, ref: 'refs/tags/release-v2' });
    const advertisedTag = await readAdvertisedRefs({ remote: 'https://source.invalid/repo.git', auth: null, refPrefix: 'refs/tags/release-v2' });
    expect(advertisedTag.get('refs/tags/release-v2')).toBe(tagObject);
    expect(advertisedTag.get('refs/tags/release-v2^{}')).toBe(tagHead);
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/heads/develop', null)).toBe(head);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/develop' })).toBe(head);
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/tags/release-v2', null)).toBe(tagHead);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/tags/release-v2' })).toBe(tagObject);
    expect((await git.readTag({ fs, dir: target.dir, oid: tagObject })).tag.object).toBe(tagHead);
    expect((await git.readCommit({ fs, dir: target.dir, oid: tagHead })).commit.parent).toEqual([head]);
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/pull/9/head', null)).toBe(pullHead);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/pull/9/head' })).toBe(pullHead);
    expect((await git.readCommit({ fs, dir: target.dir, oid: pullHead })).commit.parent).toEqual([head]);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: target.dir, oid: head, filepath: 'new-script' })).blob)).toBe('new public ref content');
    expect((await git.readCommit({ fs, dir: target.dir, oid: head })).commit.parent).toEqual([base]);
    expect((await git.readBlob({ fs, dir: target.dir, oid: base, filepath: 'history-only' })).blob).toEqual(history);
    expect(Math.max(...originTransferBytes)).toBeLessThan(64 * 1024);
    const next = await git.writeCommit({ fs, dir: source.dir, commit: { tree, parent: [head], author, committer: author, message: 'later branch\n' } });
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/develop', value: next, force: true });
    const fetched = originRequests;
    originAvailable = false;
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/heads/develop', null)).toBe(head);
    expect(originRequests).toBe(fetched);
    originAvailable = true;
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/missing-longer', value: head });
    await expect(code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/heads/missing', null)).rejects.toThrow('not advertised by the public origin');
    expect(await git.listBranches({ fs, dir: target.dir })).not.toContain('missing');
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/racing', value: next });
    concurrentBranch = 'refs/heads/racing';
    await expect(code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', concurrentBranch, null)).rejects.toThrow('ref has advanced');
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/racing' })).toBe(target.previous.worktreeCommit);
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/pull/99/head', value: next });
    concurrentBranch = 'refs/pull/99/head';
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/pull/99/head', null)).toBe(next);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/pull/99/head' })).toBe(next);
    await code.copyCommit('source', 'target', 'refs/heads/develop', next, head);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/develop' })).toBe(next);
    expect((await git.readCommit({ fs, dir: target.dir, oid: next })).commit.parent).toEqual([head]);
    await expect(code.copyCommit('source', 'target', 'refs/heads/develop', head, null)).rejects.toThrow('ref has advanced');
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/develop' })).toBe(next);
    // No common have is also valid: the origin returns NAK and the complete graph.
    const privateHead = await git.writeCommit({ fs, dir: target.dir, commit: { tree: target.tree, parent: [], author, committer: author, message: 'private destination history\n' } });
    await git.writeRef({ fs, dir: target.dir, ref: 'refs/heads/main', value: privateHead, force: true });
    const unshared = await git.writeCommit({ fs, dir: source.dir, commit: { tree, parent: [next], author, committer: author, message: 'unshared commit\n' } });
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/no-common-have', value: unshared });
    expect(await code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/heads/no-common-have', null)).toBe(unshared);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/no-common-have' })).toBe(unshared);
    expect((await git.readCommit({ fs, dir: target.dir, oid: unshared })).commit.parent).toEqual([next]);
    const integrity = Bun.spawnSync(['git', '-C', target.dir, 'fsck', '--strict', '--no-dangling']);
    expect(integrity.exitCode).toBe(0);
    if (protocolVersion === 0) {
      await addUnrelatedRefs();
      const before = originRequests;
      await expect(code.importSourceRef(projectCode('test'), 'https://source.invalid/repo.git', 'refs/heads/missing', null)).rejects.toThrow('Byte stream exceeds size limit');
      expect(originRequests).toBe(before + 1);
      expect(await git.listBranches({ fs, dir: target.dir })).not.toContain('missing');
    }
  } finally { request.mockRestore(); await source.close(); await target.close(); }
}, 15_000);

for (const protocolVersion of [0, 2] as const) test(`a covered origin's base branch streams into a new project repository with Basic credentials on every origin request over Git v${protocolVersion}`, async () => {
  const origin = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'covered-import-'));
  const project = join(root, 'project.git');
  expect(Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', project]).exitCode).toBe(0);
  const basic = `Basic ${btoa('x-access-token:ghs_installation')}`;
  const originRequests: string[] = [];
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const dir = url.hostname === 'github.invalid' ? origin.dir : url.hostname === 'artifacts.invalid' ? project : null;
    if (!dir) throw new Error('Unexpected network destination');
    if (dir === origin.dir) originRequests.push(`${url.pathname.split('/').at(-1)} ${headers.get('authorization')}`);
    else expect(headers.get('authorization')).toBe('Bearer secret');
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const child = Bun.spawn(['git', '-c', 'core.bare=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), dir], {
      stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? headers.get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error(error);
    return new Response(advertise && service === 'upload-pack' ? new Blob(['001e# service=git-upload-pack\n0000', bytes]) : bytes);
  }, { preconnect: fetch.preconnect }));
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };
  const info: ArtifactsRepoInfo = { id: 'project-covered', name: 'project-covered', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/project.git' };
  const created: string[] = [];
  const readCommit = async (oid: string): Promise<ArtifactsCommitMetadata | null> => {
    try {
      const value = (await git.readCommit({ fs, gitdir: project, oid })).commit;
      return { hash: oid, treeHash: value.tree, parents: value.parent, message: value.message, author: value.author, committer: value.committer, authoredAt: value.author.timestamp, committedAt: value.committer.timestamp };
    } catch (error) { if (error instanceof git.Errors.NotFoundError) return null; throw error; }
  };
  const repo: ArtifactsRepo = {
    [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported, readBlob: unsupported, readTree: unsupported,
    info: async () => info,
    createToken: async () => ({ id: 'lease', plaintext: 'secret', scope: 'write', expiresAt: '' }),
    revokeToken: async () => true,
    readCommit,
    log: async options => {
      const result = Bun.spawnSync(['git', '--git-dir', project, 'rev-list', `--max-count=${options?.limit ?? 1}`, `${options?.ref ?? 'HEAD'}^{commit}`]);
      if (result.exitCode !== 0) return [];
      return (await Promise.all(new TextDecoder().decode(result.stdout).trim().split('\n').map(readCommit))).filter(commit => commit !== null);
    },
  };
  const code = new ArtifactsCodeStore({
    list: async () => ({ repos: created.length ? [info] : [], total: created.length }),
    get: async () => repo,
    create: async (name, options) => { created.push(`${name} ${options?.setDefaultBranch}`); return { ...info, token: 'initial', tokenExpiresAt: '' }; },
    import: unsupported, delete: unsupported,
  });
  const credentials = async (): Promise<GitHttpAuth> => ({ kind: 'basic', username: 'x-access-token', password: 'ghs_installation' });
  const remote = 'https://github.invalid/acme/app.git';
  try {
    const base = await git.resolveRef({ fs, dir: origin.dir, ref: 'refs/heads/main' });
    const head = await git.writeCommit({ fs, dir: origin.dir, commit: { tree: origin.tree, parent: [base], author, committer: author, message: 'covered head\n' } });
    await git.writeRef({ fs, dir: origin.dir, ref: 'refs/heads/main', value: head, force: true });
    expect(await code.importProject(projectCode('covered'), { url: remote, branch: 'main' }, credentials)).toEqual(info);
    expect(created).toEqual(['project-covered main']);
    expect(await git.resolveRef({ fs, gitdir: project, ref: 'refs/heads/main' })).toBe(head);
    expect(Bun.spawnSync(['git', '--git-dir', project, 'fsck', '--strict', '--no-dangling']).exitCode).toBe(0);
    // Discovery and the pack request both carry the installation token; nothing reaches the origin anonymously.
    expect(originRequests).toContain(`refs ${basic}`);
    expect(originRequests).toContain(`git-upload-pack ${basic}`);
    expect(originRequests.every(entry => entry.endsWith(` ${basic}`))).toBe(true);

    // Origin heads arrive under the tracking ref; the project's branch never moves while fetching.
    const later = await git.writeCommit({ fs, dir: origin.dir, commit: { tree: origin.tree, parent: [head], author, committer: author, message: 'later\n' } });
    await git.writeRef({ fs, dir: origin.dir, ref: 'refs/heads/main', value: later, force: true });
    expect(await code.fetchOriginBranch(projectCode('covered'), remote, 'main', credentials)).toBe(later);
    const latest = await git.writeCommit({ fs, dir: origin.dir, commit: { tree: origin.tree, parent: [later], author, committer: author, message: 'latest\n' } });
    await git.writeRef({ fs, dir: origin.dir, ref: 'refs/heads/main', value: latest, force: true });
    expect(await code.fetchOriginBranch(projectCode('covered'), remote, 'main', credentials)).toBe(latest);
    expect(await git.resolveRef({ fs, gitdir: project, ref: 'refs/gitspace/origin/heads/main' })).toBe(latest);
    expect(await git.resolveRef({ fs, gitdir: project, ref: 'refs/heads/main' })).toBe(head);
    expect(originRequests.every(entry => entry.endsWith(` ${basic}`))).toBe(true);
  } finally { request.mockRestore(); await origin.close(); await rm(root, { recursive: true, force: true }); }
}, 15_000);

for (const protocolVersion of [0, 2] as const) test(`copies a shallow checkpoint graph over Git v${protocolVersion}, edits it in cloud, and cold-clones the unchanged HEAD boundary`, async () => {
  const source = await fixture();
  const target = await fixture();
  const cold = await mkdtemp(join(tmpdir(), 'cloud-shallow-cold-'));
  const absent = 'e'.repeat(40);
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };
  const repository = (f: typeof source, host: string): ArtifactsRepo => ({
    ...f.repo, [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, fork: unsupported,
    info: async () => ({ ...await f.repo.info(), remote: `https://${host}/repo.git` }),
    readCommit: async oid => {
      try { return await f.repo.readCommit(oid); }
      catch (error) { if (error instanceof git.Errors.NotFoundError) return null; throw error; }
    },
  });
  const origin = repository(source, 'source.invalid');
  const destination = repository(target, 'target.invalid');
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const dir = url.hostname === 'source.invalid' ? source.dir : target.dir;
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const child = Bun.spawn(['git', '-c', 'core.bare=true', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), dir], {
      stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? new Headers(init?.headers).get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error(error);
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  const code = new ArtifactsCodeStore({ get: async name => name === 'source' ? origin : destination, create: unsupported, import: unsupported, list: unsupported, delete: unsupported });
  try {
    const head = await git.writeCommit({ fs, dir: source.dir, commit: { tree: source.tree, parent: [absent], author, committer: author, message: 'Original shallow HEAD\n' } });
    const index = await git.writeCommit({ fs, dir: source.dir, commit: { tree: source.tree, parent: [head], author, committer: author, message: 'Index\n' } });
    const tracked = await git.writeCommit({ fs, dir: source.dir, commit: { tree: source.tree, parent: [index], author, committer: author, message: 'Tracked\n' } });
    const worktree = await git.writeCommit({ fs, dir: source.dir, commit: { tree: source.tree, parent: [tracked], author, committer: author, message: 'Worktree\n' } });
    await Bun.write(join(source.dir, '.git/shallow'), `${head}\n`);
    await git.writeRef({ fs, dir: source.dir, ref: 'refs/heads/topic', value: worktree });
    await code.copyCommit('source', 'target', 'refs/heads/topic', worktree, null);
    expect(await git.resolveRef({ fs, dir: target.dir, ref: 'refs/heads/topic' })).toBe(worktree);
    expect((await destination.readCommit(head))?.parents).toEqual([absent]);
    await code.copyCommit('source', 'target', source.previous.checkpointRef, worktree, target.previous.worktreeCommit);
    expect(await destination.readCommit(absent)).toBeNull();
    expect((await Bun.file(join(target.dir, '.git/shallow')).text()).trim()).toBe(head);
    const previous: RuntimeGitCheckpoint = { ...source.previous, headCommit: head, branch: 'topic', indexCommit: index, trackedWorktreeCommit: tracked, worktreeCommit: worktree };
    const result = await code.writeSnapshot({ repository: 'target', workspaceId: 'workspace', previous, mutations: [{ path: 'script', content: text.encode('cloud edit above shallow HEAD') }] });
    if (result.isErr()) throw result.error;
    expect(result.value.headCommit).toBe(head);
    expect(result.value.indexCommit).toBe(index);
    expect((await git.readCommit({ fs, dir: target.dir, oid: result.value.trackedWorktreeCommit })).commit.parent).toEqual([tracked]);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: target.dir, oid: result.value.worktreeCommit, filepath: 'script' })).blob)).toBe('cloud edit above shallow HEAD');
    await code.copyCommit('target', 'target', 'refs/heads/topic', result.value.worktreeCommit, worktree);
    const cloned = Bun.spawnSync(['git', 'clone', '--no-local', '--branch', 'topic', `file://${target.dir}`, cold]);
    expect(cloned.exitCode).toBe(0);
    expect((await Bun.file(join(cold, '.git/shallow')).text()).trim()).toBe(head);
    expect((await git.readCommit({ fs, dir: cold, oid: head })).commit.parent).toEqual([absent]);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: cold, oid: result.value.worktreeCommit, filepath: 'script' })).blob)).toBe('cloud edit above shallow HEAD');
    const missing = Bun.spawnSync(['git', '-C', cold, 'cat-file', '-e', absent]);
    expect(missing.exitCode).not.toBe(0);
  } finally { request.mockRestore(); await source.close(); await target.close(); await rm(cold, { recursive: true, force: true }); }
}, 15_000);

/** A bare repository's history as Artifacts' `log` lists it: newest first, each commit with the parents it records, held
 * or not (a shallow commit keeps parents the repository lacks). */
function artifactsLog(directory: string, ref: string) {
  const listed = Bun.spawnSync(['git', 'rev-list', `--max-count=${NEGOTIATION_WINDOW}`, ref], { cwd: directory });
  if (listed.exitCode !== 0) return [];
  return listed.stdout.toString().split('\n').filter(Boolean).map(hash => ({
    hash, parents: [...Bun.spawnSync(['git', 'cat-file', 'commit', hash], { cwd: directory }).stdout.toString().matchAll(/^parent ([0-9a-f]{40})$/gmu)].map(match => match[1]!),
  }));
}

/** Whether a bare repository holds a commit, as Artifacts' `readCommit` answers it. */
function holdsCommit(directory: string) {
  return async (commit: string) => Bun.spawnSync(['git', 'cat-file', '-e', `${commit}^{commit}`], { cwd: directory }).exitCode === 0;
}

for (const protocolVersion of [0, 2] as const) test(`a transfer sends objects only older history holds when the destination is shallow at its have, over Git v${protocolVersion}`, async () => {
  // C restores a tree that only A holds, below the destination's shallow boundary B. Artifacts advertises no shallow
  // boundaries, so the copy declares B, where the destination's history stops, and the source sends A's tree.
  const root = await mkdtemp(join(tmpdir(), 'shallow-have-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const work = join(root, 'work');
  const source = join(root, 'source.git');
  const destination = join(root, 'destination.git');
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const child = Bun.spawn(['git', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), url.hostname === 'source.invalid' ? source : destination], {
      stdin: advertise ? 'ignore' : new Response(init?.body).body, stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? new Headers(init?.headers).get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  try {
    run(root, 'init', '-q', '-b', 'main', work);
    await Bun.write(join(work, 'config/settings.json'), '{}\n');
    await Bun.write(join(work, 'app.txt'), 'a\n');
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'A');
    await Bun.write(join(work, 'config/pending.md'), 'pending\n');
    await Bun.write(join(work, 'app.txt'), 'b\n');
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'B');
    run(work, 'rm', '-q', 'config/pending.md');
    await Bun.write(join(work, 'app.txt'), 'c\n');
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'C');
    const [c, b] = [run(work, 'rev-parse', 'HEAD'), run(work, 'rev-parse', 'HEAD~1')];
    const restored = run(work, 'rev-parse', 'HEAD:config');
    expect(run(work, 'rev-parse', 'HEAD~2:config')).toBe(restored);
    run(root, 'clone', '-q', '--bare', work, source);
    // Reachability bitmaps make upload-pack omit everything reachable from a have, as GitHub and Artifacts do.
    run(source, 'repack', '-q', '-a', '-d', '-b');
    run(root, 'init', '-q', '--bare', '-b', 'main', destination);
    run(destination, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth', '1', `file://${source}`, `${b}:refs/heads/main`);
    expect(Bun.spawnSync(['git', 'cat-file', '-e', restored], { cwd: destination }).exitCode).not.toBe(0);
    await transferCommit({ source: { remote: 'https://source.invalid/repo.git', auth: null }, destination: { remote: 'https://destination.invalid/repo.git', auth: { kind: 'bearer', token: 'write' } }, ref: 'refs/heads/main', previous: b, commit: c, negotiation: await copyNegotiation(artifactsLog(destination, 'refs/heads/main'), holdsCommit(source)), held: async commit => Bun.spawnSync(['git', 'cat-file', '-e', `${commit}^{commit}`], { cwd: destination }).exitCode === 0 });
    expect(run(destination, 'rev-parse', 'refs/heads/main')).toBe(c);
    expect(run(destination, 'cat-file', '-t', restored)).toBe('tree');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 15_000);

test('a new workspace repository forks the base workspace repository\'s default branch, not a project Artifacts cannot fork, and copies the pull request head it starts from; an interrupted fork is replaced, and a failure names its part', async () => {
  // Artifacts as measured (2026-11-28): a fork of a project repository whose history it cannot walk fails with "An
  // internal error occurred."; a fork of every ref of a large repository outlives its caller and leaves its name held,
  // unlisted and refusing forks, until it is deleted; a deleted name is refused once more. A default-branch fork keeps
  // that branch and its shallow boundary.
  const root = await mkdtemp(join(tmpdir(), 'workspace-repository-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', '-c', 'protocol.file.allow=always', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const artifactsError = (code: string, message: string) => Object.assign(new Error(message), { name: 'ArtifactsError', code });
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };
  const directories = new Map<string, string>();
  const listed = new Set<string>();
  const interrupted = new Set<string>();
  const unforkable = new Set<string>();
  const forks: Array<{ source: string; name: string; defaultBranchOnly: boolean | undefined }> = [];
  const uploads: string[] = [];
  let refusals = 0;
  let failingUploads = 0;
  const info = (name: string): ArtifactsRepoInfo => ({ id: name, name, description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: `https://${name}.invalid/repo.git` });
  const metadata = async (gitdir: string, oid: string): Promise<ArtifactsCommitMetadata> => {
    const value = (await git.readCommit({ fs, gitdir, oid })).commit;
    return { hash: oid, treeHash: value.tree, parents: value.parent, message: value.message, author: value.author, committer: value.committer, authoredAt: value.author.timestamp, committedAt: value.committer.timestamp };
  };
  const handle = (name: string, gitdir: string): ArtifactsRepo => ({
    ...info(name), [Symbol.dispose]() {}, listTokens: unsupported, readFile: unsupported, readTree: unsupported, readBlob: unsupported,
    info: async () => info(name),
    createToken: async (scope = 'write') => ({ id: 'lease', plaintext: 'secret', scope, expiresAt: '' }),
    revokeToken: async () => true,
    readCommit: async oid => {
      try { return await metadata(gitdir, oid); }
      catch (error) { if (error instanceof git.Errors.NotFoundError) return null; throw error; }
    },
    log: async options => {
      const commits = Bun.spawnSync(['git', 'rev-list', `--max-count=${options?.limit ?? 1}`, `${options?.ref ?? 'HEAD'}^{commit}`], { cwd: gitdir });
      if (commits.exitCode !== 0) return [];
      return Promise.all(commits.stdout.toString().split('\n').filter(Boolean).map(oid => metadata(gitdir, oid)));
    },
    fork: async (target, options) => {
      forks.push({ source: name, name: target, defaultBranchOnly: options?.defaultBranchOnly });
      if (listed.has(target) || interrupted.has(target)) throw artifactsError('ALREADY_EXISTS', `repo already exists: ${target}`);
      if (refusals > 0) { refusals--; throw artifactsError('ALREADY_EXISTS', `repo already exists: ${target}`); }
      if (unforkable.has(name)) throw artifactsError('INTERNAL_ERROR', 'An internal error occurred.');
      if (options?.defaultBranchOnly !== true) { interrupted.add(target); throw artifactsError('INTERNAL_ERROR', 'An internal error occurred.'); }
      const directory = join(root, `${target}.git`);
      run(root, 'init', '-q', '--bare', '-b', 'main', directory);
      // A default-branch fork carries the donor's refs/gitspace refs too, as observed live.
      run(directory, 'fetch', '-q', '--update-shallow', `file://${gitdir}`, 'refs/heads/main:refs/heads/main', '+refs/gitspace/*:refs/gitspace/*');
      directories.set(target, directory);
      listed.add(target);
      return { id: target, name: target, description: null, defaultBranch: 'main', remote: info(target).remote, token: 'initial', tokenExpiresAt: '' };
    },
  });
  const code = new ArtifactsCodeStore({
    list: async () => ({ repos: [...listed].map(name => info(name)), total: listed.size }),
    get: async name => {
      if (interrupted.has(name)) throw artifactsError('FORK_IN_PROGRESS', `Repository "${name}" is currently being forked`);
      const directory = directories.get(name);
      if (!directory || !listed.has(name)) throw artifactsError('NOT_FOUND', `Repository not found: ${name}`);
      return handle(name, directory);
    },
    delete: async name => {
      if (!interrupted.delete(name) && !listed.delete(name)) throw artifactsError('NOT_FOUND', `Repository not found: ${name}`);
      refusals = 1;
      return true;
    },
    create: unsupported, import: unsupported,
  });
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const directory = directories.get(url.hostname.replace(/\.invalid$/u, ''));
    if (!directory) throw new Error('Unexpected network destination');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer secret');
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const body = advertise ? null : new Uint8Array(await new Response(init?.body).arrayBuffer());
    const command = body === null ? '' : new TextDecoder().decode(body);
    if (service === 'upload-pack' && command.includes('command=fetch')) {
      uploads.push(`${url.hostname} ${command}`);
      if (failingUploads-- > 0) return new Response('upload refused', { status: 403 });
    }
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), directory], {
      stdin: body ?? 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_PROTOCOL: headers.get('git-protocol') ?? 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(advertise && service === 'upload-pack' ? new Blob(['001e# service=git-upload-pack\n0000', bytes]) : bytes);
  }, { preconnect: fetch.preconnect }));
  try {
    // A project whose history stops at a shallow boundary, holding a pull request head whose parent it lacks, and its
    // base workspace repository holding the base branch and a checkpoint of its own.
    const work = join(root, 'work');
    run(root, 'init', '-q', '-b', 'main', work);
    for (const message of ['A', 'B', 'C']) {
      await Bun.write(join(work, 'app.txt'), `${message}\n`);
      run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', message);
    }
    const tip = run(work, 'rev-parse', 'HEAD');
    run(work, 'checkout', '-q', '-b', 'pull');
    for (const message of ['pull base', 'pull head']) {
      await Bun.write(join(work, 'pull.txt'), `${message}\n`);
      run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', message);
    }
    const pull = run(work, 'rev-parse', 'HEAD');
    const project = join(root, 'project-acme.git');
    run(root, 'init', '-q', '--bare', '-b', 'main', project);
    run(project, 'fetch', '-q', '--depth', '2', `file://${work}`, 'refs/heads/main:refs/heads/main');
    run(project, 'fetch', '-q', '--depth', '1', `file://${work}`, 'refs/heads/pull:refs/pull/7/head');
    const base = join(root, 'workspace-acme.git');
    run(root, 'init', '-q', '--bare', '-b', 'main', base);
    run(work, 'branch', 'base-checkpoint', 'HEAD~1');
    run(base, 'fetch', '-q', '--depth', '1', `file://${work}`, 'refs/heads/main:refs/heads/main', 'refs/heads/base-checkpoint:refs/gitspace/spaces/acme/checkpoints', 'refs/heads/base-checkpoint:refs/gitspace/spaces/cache-0f3a/snapshot');
    for (const [name, directory] of [['project-acme', project], ['workspace-acme', base], ['project-solo', project]] as const) {
      directories.set(name, directory);
      listed.add(name);
    }
    unforkable.add('project-acme').add('project-solo');

    // An earlier attempt's fork of every ref was interrupted, and the copy fails once.
    interrupted.add('workspace-pr');
    failingUploads = 1;
    await expect(code.createWorkspaceRepository({ workspaceId: 'pr', name: artifactsWorkspaceRepository('pr'), donor: artifactsWorkspaceRepository('acme'), source: 'project-acme', start: pull })).rejects.toThrow(`Copying ${pull} from project-acme into workspace-pr failed: Git fetch failed (403): upload refused`);
    expect(forks).toEqual(Array.from({ length: 3 }, () => ({ source: 'workspace-acme', name: 'workspace-pr', defaultBranchOnly: true })));
    // Retried, the forked repository is kept and only the copy runs again, offering the forked base branch as haves.
    expect(await code.createWorkspaceRepository({ workspaceId: 'pr', name: artifactsWorkspaceRepository('pr'), donor: artifactsWorkspaceRepository('acme'), source: 'project-acme', start: pull })).toEqual(info('workspace-pr'));
    expect(forks).toHaveLength(3);
    expect(uploads.at(-1)).toStartWith('project-acme.invalid');
    expect(uploads.at(-1)).toContain(`want ${pull}`);
    expect(uploads.at(-1)).toContain(`have ${tip}`);
    const workspace = directories.get('workspace-pr')!;
    expect(run(workspace, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').sort()).toEqual([`refs/gitspace/spaces/pr/checkpoints ${pull}`, `refs/heads/main ${tip}`]);
    expect(run(workspace, 'show', `${pull}:pull.txt`)).toBe('pull head');
    expect(run(workspace, 'fsck', '--strict', '--no-dangling')).toBe('');
    // A retry with nothing left to do writes nothing and fetches nothing.
    const uploaded = uploads.length;
    const requested = request.mock.calls.length;
    expect(await code.createWorkspaceRepository({ workspaceId: 'pr', name: artifactsWorkspaceRepository('pr'), donor: artifactsWorkspaceRepository('acme'), source: 'project-acme', start: pull })).toEqual(info('workspace-pr'));
    expect(uploads).toHaveLength(uploaded);
    expect(request.mock.calls.slice(requested).filter(([url]) => String(url).endsWith('/git-receive-pack'))).toEqual([]);
    // A retry starting from a newer commit moves the checkpoint ref the earlier attempt left.
    await Bun.write(join(work, 'pull.txt'), 'pull head, amended\n');
    run(work, 'commit', '-q', '-am', 'pull head, amended');
    const amended = run(work, 'rev-parse', 'HEAD');
    run(project, 'fetch', '-q', '--depth', '1', `file://${work}`, '+refs/heads/pull:refs/pull/7/head');
    await code.createWorkspaceRepository({ workspaceId: 'pr', name: artifactsWorkspaceRepository('pr'), donor: artifactsWorkspaceRepository('acme'), source: 'project-acme', start: amended });
    expect(run(workspace, 'rev-parse', 'refs/gitspace/spaces/pr/checkpoints')).toBe(amended);

    // Without a base workspace repository the source is forked, and its failure names the fork.
    await expect(code.createWorkspaceRepository({ workspaceId: 'broken', name: artifactsWorkspaceRepository('broken'), donor: artifactsWorkspaceRepository('solo'), source: 'project-solo', start: tip })).rejects.toThrow('Forking the default branch of project-solo into workspace-broken failed: An internal error occurred.');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 15_000);

/** How Artifacts words a too-large refusal: its error code (2026-10-31), or only the sizes in its status (2026-11-16). */
const TOO_LARGE_REFUSALS = {
  code: (size: number, limit: number) => `unpack artifacts_git_receive_pack_request_too_large: push is ${size} bytes, limit is ${limit}\nng refs/heads/main artifacts_git_receive_pack_request_too_large\n`,
  size: (size: number, limit: number) => `push is ${(size / 1024 / 1024).toFixed(1)} MiB, limit is ${(limit / 1024 / 1024).toFixed(1)} MiB\n`,
};

test('a push refusal is too large by its error code, an HTTP 413, or the sizes Artifacts reports', () => {
  const live = 'Git push rejected: push is 87.4 MiB, limit is 64.0 MiB';
  expect(artifactsPushRefusal(live)).toBe('too-large');
  expect(artifactsPushSize(live)).toEqual({ size: '87.4 MiB', limit: '64.0 MiB' });
  expect(artifactsPushSize('Git push rejected: unpack ok; ng refs/heads/main push is 1.2GiB; the limit is 64 MiB')).toEqual({ size: '1.2GiB', limit: '64 MiB' });
  expect(artifactsPushRefusal('Git push rejected: unpack artifacts_git_receive_pack_request_too_large: push is 100796006 bytes, limit is 67108864')).toBe('too-large');
  expect(artifactsPushRefusal('error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413')).toBe('too-large');
  expect(artifactsPushRefusal('error: 413 Request Entity Too Large')).toBe('too-large');
  expect(artifactsPushSize('error: 413 Request Entity Too Large')).toBeNull();
  expect(artifactsPushRefusal('Git push rejected: unpack ok; ng refs/heads/main fetch first')).toBeNull();
  expect(artifactsPushRefusal('Git push rejected: unpack error delta base is missing')).toBe('pack');
});

for (const protocolVersion of [0, 2] as const) for (const wording of ['code', 'size'] as const) test(`a transfer Artifacts refuses as too large (by ${wording}) is sent again with less history until it fits, over Git v${protocolVersion}`, async () => {
  // Each commit rewrites one file with 48 KiB nothing compresses, so each commit of history adds 48 KiB to a push; the
  // destination, like Artifacts with its 64 MiB, takes 300 KiB a push.
  const root = await mkdtemp(join(tmpdir(), 'too-large-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const limit = 300 * 1024;
  const work = join(root, 'work');
  const source = join(root, 'source.git');
  const destination = join(root, 'destination.git');
  const pushes: number[] = [];
  const line = (text: string) => (text.length + 4).toString(16).padStart(4, '0') + text;
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const body = advertise ? null : new Uint8Array(await new Response(init?.body).arrayBuffer());
    if (service === 'receive-pack' && body) {
      pushes.push(body.length);
      if (body.length > limit) return new Response(TOO_LARGE_REFUSALS[wording](body.length, limit).split(/(?<=\n)/u).map(line).join('') + '0000');
    }
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), url.hostname === 'source.invalid' ? source : destination], {
      stdin: body ?? 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? new Headers(init?.headers).get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  try {
    run(root, 'init', '-q', '-b', 'main', work);
    for (let index = 0; index < 20; index++) {
      await Bun.write(join(work, 'part.bin'), crypto.getRandomValues(new Uint8Array(48 * 1024)));
      run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', `part ${index}`);
    }
    const head = run(work, 'rev-parse', 'HEAD');
    run(root, 'clone', '-q', '--bare', work, source);
    run(root, 'init', '-q', '--bare', '-b', 'main', destination);
    await transferCommit({ source: { remote: 'https://source.invalid/repo.git', auth: null }, destination: { remote: 'https://destination.invalid/repo.git', auth: { kind: 'bearer', token: 'write' } }, ref: 'refs/heads/main', previous: null, commit: head, negotiation: { haves: [], boundaries: [], disjoint: false }, held: async commit => Bun.spawnSync(['git', 'cat-file', '-e', `${commit}^{commit}`], { cwd: destination }).exitCode === 0 });
    expect(run(destination, 'rev-parse', 'refs/heads/main')).toBe(head);
    // Depth 64 (still all 20 commits) and 16 were refused; 4 commits fit.
    expect(pushes.filter(size => size > limit)).toHaveLength(2);
    expect(pushes.at(-1)).toBeLessThanOrEqual(limit);
    expect(run(destination, 'rev-list', '--count', 'refs/heads/main')).toBe('4');
    expect(run(destination, 'fsck', '--strict', '--no-dangling')).toBe('');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

for (const protocolVersion of [0, 2] as const) test(`a copy with nothing to negotiate carries 64 commits and never cuts history the destination holds, over Git v${protocolVersion}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'copy-depth-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const work = join(root, 'work');
  const repositories: Record<string, string> = { source: join(root, 'source.git'), fresh: join(root, 'fresh.git'), full: join(root, 'full.git') };
  // Artifacts records every boundary a push declares, even at a commit it holds with its parents (git records only the needed ones).
  const declared: Record<string, string[]> = { fresh: [], full: [] };
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const name = url.hostname.split('.')[0]!;
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    const body = advertise ? null : new Uint8Array(await new Response(init?.body).arrayBuffer());
    if (service === 'receive-pack' && body) {
      const commands = new TextDecoder('latin1').decode(body).split('PACK')[0]!;
      declared[name]!.push(...[...commands.matchAll(/shallow ([0-9a-f]{40})/gu)].map(match => match[1]!));
    }
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), repositories[name]!], {
      stdin: body ?? 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? new Headers(init?.headers).get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  try {
    run(root, 'init', '-q', '-b', 'main', work);
    for (let index = 0; index < 100; index++) {
      await Bun.write(join(work, 'count.txt'), `${index}\n`);
      run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', `commit ${index}`);
    }
    const head = run(work, 'rev-parse', 'HEAD');
    run(root, 'clone', '-q', '--bare', work, repositories.source!);
    const copy = async (destination: string) => transferCommit({
      source: { remote: 'https://source.invalid/repo.git', auth: null }, destination: { remote: `https://${destination}.invalid/repo.git`, auth: { kind: 'bearer', token: 'write' } },
      ref: 'refs/heads/main', previous: null, commit: head, negotiation: await copyNegotiation(artifactsLog(repositories[destination]!, 'HEAD'), holdsCommit(repositories.source!)),
      held: async commit => Bun.spawnSync(['git', 'cat-file', '-e', `${commit}^{commit}`], { cwd: repositories[destination] }).exitCode === 0,
    });

    // A first copy: the newest 64 commits, the oldest of them declared a boundary.
    run(root, 'init', '-q', '--bare', '-b', 'main', repositories.fresh!);
    await copy('fresh');
    expect(declared.fresh).toEqual([run(work, 'rev-parse', 'HEAD~63')]);
    expect(run(repositories.fresh!, 'rev-list', '--count', 'refs/heads/main')).toBe('64');
    expect(run(repositories.fresh!, 'fsck', '--strict', '--no-dangling')).toBe('');

    // A destination holding the whole history on another branch, its HEAD unborn: nothing to negotiate, so the copy is
    // limited, and its cut falls on a commit the destination holds, so no boundary is declared.
    run(root, 'init', '-q', '--bare', '-b', 'main', repositories.full!);
    run(repositories.full!, '-c', 'protocol.file.allow=always', 'fetch', '-q', `file://${repositories.source}`, `${head}:refs/heads/other`);
    await copy('full');
    expect(declared.full).toEqual([]);
    expect(run(repositories.full!, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(run(repositories.full!, 'rev-list', '--count', 'refs/heads/main')).toBe('100');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test('a switch to a diverged branch sends only what the destination lacks, as GitHub negotiates', async () => {
  // GitHub ignores every have in a request that deepens, or declares shallow commits when no have or shallow commit is in
  // the wanted commit's history (measured 2026-11-01: 96.2 MiB with haves ignored, 13.2 MiB with them). Git does not, so
  // the source here drops the haves as GitHub does. Each commit adds a 16 KiB file nothing compresses.
  const root = await mkdtemp(join(tmpdir(), 'diverged-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const work = join(root, 'work');
  const source = join(root, 'source.git');
  const destination = join(root, 'destination.git');
  const pushes: number[] = [];
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    let body = advertise ? null : new Uint8Array(await new Response(init?.body).arrayBuffer());
    if (service === 'receive-pack' && body) pushes.push(body.length);
    if (service === 'upload-pack' && body) {
      const lines: string[] = [];
      for (let offset = 0; offset < body.length;) {
        const size = Number.parseInt(new TextDecoder().decode(body.subarray(offset, offset + 4)), 16);
        lines.push(size < 4 ? new TextDecoder().decode(body.subarray(offset, offset + 4)) : new TextDecoder().decode(body.subarray(offset + 4, offset + size)));
        offset += size < 4 ? 4 : size;
      }
      const commits = (prefix: string) => lines.filter(entry => entry.startsWith(prefix)).map(entry => entry.slice(prefix.length).trim());
      const want = commits('want ')[0]!;
      const inHistory = [...commits('have '), ...commits('shallow ')].some(commit => Bun.spawnSync(['git', 'merge-base', '--is-ancestor', commit, want], { cwd: source }).exitCode === 0);
      if (commits('deepen ').length || (commits('shallow ').length && !inHistory)) {
        body = new TextEncoder().encode(lines.filter(entry => !entry.startsWith('have ')).map(entry => /^000[01]$/u.test(entry) ? entry : (entry.length + 4).toString(16).padStart(4, '0') + entry).join(''));
      }
    }
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), url.hostname === 'source.invalid' ? source : destination], {
      stdin: body ?? 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_PROTOCOL: new Headers(init?.headers).get('git-protocol') ?? 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  const commit = async (name: string) => {
    await Bun.write(join(work, `${name}.bin`), crypto.getRandomValues(new Uint8Array(16 * 1024)));
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', name);
  };
  try {
    run(root, 'init', '-q', '-b', 'old', work);
    for (let index = 0; index < 20; index++) await commit(`base-${index}`);
    run(work, 'branch', 'new');
    for (let index = 0; index < 40; index++) await commit(`old-${index}`);
    run(work, 'checkout', '-q', 'new');
    for (let index = 0; index < 3; index++) await commit(`new-${index}`);
    const want = run(work, 'rev-parse', 'new');
    run(root, 'clone', '-q', '--bare', work, source);
    // The destination holds the old branch (base and old side), and its HEAD names it.
    run(root, 'init', '-q', '--bare', '-b', 'old', destination);
    run(destination, '-c', 'protocol.file.allow=always', 'fetch', '-q', `file://${source}`, 'refs/heads/old:refs/heads/old');
    await transferCommit({
      source: { remote: 'https://source.invalid/repo.git', auth: null }, destination: { remote: 'https://destination.invalid/repo.git', auth: { kind: 'bearer', token: 'write' } },
      ref: 'refs/heads/new', previous: null, commit: want, negotiation: await copyNegotiation(artifactsLog(destination, 'HEAD'), holdsCommit(source)),
      held: async held => Bun.spawnSync(['git', 'cat-file', '-e', `${held}^{commit}`], { cwd: destination }).exitCode === 0,
    });
    expect(run(destination, 'rev-parse', 'refs/heads/new')).toBe(want);
    expect(run(destination, 'rev-list', '--count', 'refs/heads/new')).toBe('23');
    // The three new files: the 20 base files (320 KiB) the destination holds were not sent again.
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toBeLessThan(120 * 1024);
    expect(run(destination, 'fsck', '--strict', '--no-dangling')).toBe('');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

for (const protocolVersion of [0, 2] as const) test(`a copy the source cannot negotiate is sent limited, its have kept where the source's history stops too, over Git v${protocolVersion}`, async () => {
  // As Artifacts on 2026-11-28 (an 870 MB monorepo): it answers 500 to a request with haves and no depth, whose history
  // walk it cannot finish, and drops a have it is told is shallow from a request that deepens. The source is shallow at
  // W, which the destination holds alone, 20 commits below the copied one; W's tree carries a 256 KiB file nothing
  // compresses, and the destination, like Artifacts with its 64 MiB, takes 128 KiB a push.
  const root = await mkdtemp(join(tmpdir(), 'unbounded-walk-'));
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const run = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const limit = 128 * 1024;
  const work = join(root, 'work');
  const source = join(root, 'source.git');
  const destination = join(root, 'destination.git');
  const fetches: { lines: string[]; status: number }[] = [];
  const pushes: number[] = [];
  const line = (text: string) => (text.length + 4).toString(16).padStart(4, '0') + text;
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const advertise = url.pathname.endsWith('/info/refs');
    const service = (advertise ? url.searchParams.get('service') : url.pathname.split('/').at(-1)) === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
    let body = advertise ? null : new Uint8Array(await new Response(init?.body).arrayBuffer());
    if (service === 'receive-pack' && body) {
      pushes.push(body.length);
      if (body.length > limit) return new Response(TOO_LARGE_REFUSALS.code(body.length, limit).split(/(?<=\n)/u).map(line).join('') + '0000');
    }
    if (service === 'upload-pack' && body) {
      const lines: string[] = [];
      for (let offset = 0; offset < body.length;) {
        const size = Number.parseInt(new TextDecoder().decode(body.subarray(offset, offset + 4)), 16);
        lines.push(size < 4 ? new TextDecoder().decode(body.subarray(offset, offset + 4)) : new TextDecoder().decode(body.subarray(offset + 4, offset + size)));
        offset += size < 4 ? 4 : size;
      }
      const commits = (prefix: string) => lines.filter(entry => entry.startsWith(prefix)).map(entry => entry.slice(prefix.length).trim());
      const deepens = commits('deepen ').length > 0;
      fetches.push({ lines: lines.filter(entry => /^(?:have|shallow|deepen) /u.test(entry)).map(entry => entry.trim()), status: commits('have ').length && !deepens ? 500 : 200 });
      if (commits('have ').length && !deepens) return new Response('Internal Server Error', { status: 500 });
      const declared = new Set(commits('shallow '));
      body = new TextEncoder().encode(lines.filter(entry => !(deepens && entry.startsWith('have ') && declared.has(entry.slice('have '.length).trim()))).map(entry => /^000[01]$/u.test(entry) ? entry : line(entry)).join(''));
    }
    const child = Bun.spawn(['git', '-c', 'receive.shallowUpdate=true', service, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), url.hostname === 'source.invalid' ? source : destination], {
      stdin: body ?? 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, GIT_PROTOCOL: protocolVersion === 2 ? new Headers(init?.headers).get('git-protocol') ?? 'version=0' : 'version=0' },
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const error = await new Response(child.stderr).text();
    if (await child.exited !== 0) return new Response(error, { status: 500 });
    return new Response(bytes);
  }, { preconnect: fetch.preconnect }));
  try {
    run(root, 'init', '-q', '-b', 'main', work);
    await Bun.write(join(work, 'count.txt'), 'seed\n');
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'below the source');
    await Bun.write(join(work, 'base.bin'), crypto.getRandomValues(new Uint8Array(256 * 1024)));
    run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'W');
    const w = run(work, 'rev-parse', 'HEAD');
    for (let index = 0; index < 20; index++) {
      await Bun.write(join(work, 'count.txt'), `${index}\n`);
      run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', `after W ${index}`);
    }
    const head = run(work, 'rev-parse', 'HEAD');
    run(root, 'init', '-q', '--bare', '-b', 'main', source);
    run(source, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth', '21', `file://${work}`, 'refs/heads/main:refs/heads/main');
    expect(await Bun.file(join(source, 'shallow')).text()).toBe(`${w}\n`);
    expect(await holdsCommit(source)(run(work, 'rev-parse', `${w}~1`))).toBe(false);
    run(root, 'init', '-q', '--bare', '-b', 'main', destination);
    run(destination, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth', '1', `file://${source}`, `${w}:refs/heads/main`);
    await transferCommit({
      source: { remote: 'https://source.invalid/repo.git', auth: null }, destination: { remote: 'https://destination.invalid/repo.git', auth: { kind: 'bearer', token: 'write' } },
      ref: 'refs/heads/main', previous: w, commit: head, negotiation: await copyNegotiation(artifactsLog(destination, 'refs/heads/main'), holdsCommit(source)),
      held: holdsCommit(destination),
    });
    // The source holds nothing below W, so the haves went limited to 64 commits at once, and W was never declared shallow.
    expect(fetches).toEqual([{ lines: ['deepen 64', `have ${w}`], status: 200 }]);
    expect(run(destination, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(run(destination, 'rev-list', '--count', 'refs/heads/main')).toBe('21');
    // W's 256 KiB file, which the destination holds, was not sent again.
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toBeLessThanOrEqual(limit);
    expect(run(destination, 'fsck', '--strict', '--no-dangling')).toBe('');
  } finally { request.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test('native reconciliation preserves staged and working layers across a large directory change', async () => {
  const f = await fixture();
  try {
    const layer = async (content: string) => {
      const blob = await git.writeBlob({ fs, dir: f.dir, blob: text.encode(content) });
      const entries = [];
      for (let index = 0; index < 257; index++) {
        const tree = await git.writeTree({ fs, dir: f.dir, tree: [{ mode: '100644', path: `file-${index}`, oid: blob, type: 'blob' }] });
        entries.push({ mode: '040000', path: `directory-${index}`, oid: tree, type: 'tree' as const });
      }
      return git.writeTree({ fs, dir: f.dir, tree: entries });
    };
    const baseTree = await layer('original\n');
    const indexTree = await layer('staged\n');
    const worktreeTree = await layer('working\n');
    const headCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree: baseTree, parent: [], author, committer: author, message: 'large base\n' } });
    const indexCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree: indexTree, parent: [headCommit], author, committer: author, message: 'staged layer\n' } });
    const trackedWorktreeCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree: worktreeTree, parent: [indexCommit], author, committer: author, message: 'tracked working layer\n' } });
    const worktreeCommit = await git.writeCommit({ fs, dir: f.dir, commit: { tree: worktreeTree, parent: [trackedWorktreeCommit], author, committer: author, message: 'working layer\n' } });
    const base = { ...f.previous, headCommit, indexCommit: headCommit, trackedWorktreeCommit: headCommit, worktreeCommit: headCommit, indexTree: baseTree, worktreeTree: baseTree };
    const machine = { ...base, indexCommit, trackedWorktreeCommit, worktreeCommit, indexTree, worktreeTree };
    await git.writeRef({ fs, dir: f.dir, ref: base.checkpointRef, value: headCommit, force: true });
    const plan = await planSnapshotMerge(f.repo, base, base, machine);
    const result = await writeArtifactsSnapshot(f.repo, { repository: 'fixture', workspaceId: 'workspace', previous: base, ...plan }, f.request);
    if (result.isErr()) throw result.error;
    expect(result.value.headCommit).toBe(headCommit);
    expect(result.value.indexTree).toBe(indexTree);
    expect(result.value.worktreeTree).toBe(worktreeTree);
    expect((await f.repo.readCommit(result.value.trackedWorktreeCommit)).treeHash).toBe(worktreeTree);
    expect(await git.resolveRef({ fs, dir: f.dir, ref: base.checkpointRef })).toBe(result.value.worktreeCommit);
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: result.value.indexCommit, filepath: 'directory-256/file-256' })).blob)).toBe('staged\n');
    expect(new TextDecoder().decode((await git.readBlob({ fs, dir: f.dir, oid: result.value.worktreeCommit, filepath: 'directory-256/file-256' })).blob)).toBe('working\n');
  } finally { await f.close(); }
});

test('a blob over the largest read limit comes back unread, so its size refuses it without its bytes in memory', async () => {
  /** A repository blob that counts reads of its bytes. */
  class CountedBlob extends Blob {
    reads = 0;
    override async arrayBuffer(): Promise<ArrayBuffer> { this.reads++; return super.arrayBuffer(); }
    override async text(): Promise<string> { this.reads++; return super.text(); }
  }
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const oversized = new CountedBlob([new Uint8Array(8 * 1024 * 1024 + 1)]);
  const small = new CountedBlob(['small file\n']);
  const repo: ArtifactsRepo = {
    [Symbol.dispose]() {}, createToken: unsupported, listTokens: unsupported, revokeToken: unsupported, info: unsupported, readTree: unsupported, readCommit: unsupported, log: unsupported, fork: unsupported,
    readBlob: async oid => oid === 'a'.repeat(40) ? oversized : small,
    readFile: async ({ path }) => path === 'data/large.json' ? oversized : small,
  };
  const code = new ArtifactsCodeStore({ get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported });
  expect((await code.readFile('fixture', 'c'.repeat(40), 'data/large.json'))?.size).toBe(8 * 1024 * 1024 + 1);
  expect((await code.readBlob('fixture', 'a'.repeat(40)))?.size).toBe(8 * 1024 * 1024 + 1);
  expect(oversized.reads).toBe(0);
  // A blob within the limit is still loaded inside the retried read.
  expect(await (await code.readFile('fixture', 'c'.repeat(40), 'small.txt'))?.text()).toBe('small file\n');
  expect(small.reads).toBe(1);
});

test('streamBytes fails a silent stream after idleTimeoutMs and unblocks immediately on abort even when reader.cancel hangs', async () => {
  const neverCancels = () => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(text.encode('first')); },
    cancel() { return new Promise<void>(() => {}); },
  });
  const seen: string[] = [];
  await expect((async () => {
    for await (const chunk of streamBytes(neverCancels(), undefined, { idleTimeoutMs: 40 })) seen.push(new TextDecoder().decode(chunk));
  })()).rejects.toThrow(/Byte stream idle for \d+ s without data/u);
  expect(seen).toEqual(['first']);

  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('cancelled externally')), 25);
  const onAbort: string[] = [];
  const started = Date.now();
  await expect((async () => {
    for await (const chunk of streamBytes(neverCancels(), controller.signal, { idleTimeoutMs: 60_000 })) onAbort.push(new TextDecoder().decode(chunk));
  })()).rejects.toThrow('cancelled externally');
  expect(onAbort).toEqual(['first']);
  expect(Date.now() - started).toBeLessThan(1_000);
});

test('transferCommit aborts promptly on a stalled upload-pack stream even when reader.cancel never resolves', async () => {
  const commit = 'a'.repeat(40);
  const pkt = (value: string) => `${(value.length + 4).toString(16).padStart(4, '0')}${value}`;
  const v2Discovery = `${pkt('# service=git-upload-pack\n')}0000${pkt('version 2\n')}${pkt('fetch=shallow\n')}0000`;
  const receiveDiscovery = `${pkt('# service=git-receive-pack\n')}0000${pkt(`${'0'.repeat(40)} capabilities^{}\0report-status\n`)}0000`;
  const request: ArtifactsFetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/info/refs')) {
      const body = url.searchParams.get('service') === 'git-upload-pack' ? v2Discovery : receiveDiscovery;
      return new Response(body);
    }
    if (url.pathname.endsWith('/git-upload-pack')) {
      // Sends v2 packfile header + partial pack chunk, then stalls forever with a hung cancel().
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(text.encode(pkt('packfile\n')));
          const payload = new Uint8Array([1, 0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
          const frame = new Uint8Array(4 + payload.length);
          frame.set(text.encode((payload.length + 4).toString(16).padStart(4, '0')), 0);
          frame.set(payload, 4);
          controller.enqueue(frame);
        },
        cancel() { return new Promise<void>(() => {}); },
      });
      return new Response(stream);
    }
    if (url.pathname.endsWith('/git-receive-pack')) {
      // Drain body as a real server would; stalls waiting for the next pack chunk.
      const body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      while (!(await reader.read()).done) { /* consume */ }
      return new Response(`${pkt('unpack ok\n')}${pkt(`ok refs/pull/3/head\n`)}0000`);
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const started = Date.now();
  await expect(transferCommit({
    source: { remote: 'https://source.invalid/repo.git', auth: null },
    destination: { remote: 'https://dest.invalid/repo.git', auth: { kind: 'bearer', token: 'tok' } },
    ref: 'refs/pull/3/head',
    previous: null,
    commit,
    negotiation: { haves: [], boundaries: [], disjoint: false },
    held: async () => false,
    idleTimeoutMs: 60,
    totalTimeoutMs: 5_000,
  }, request)).rejects.toThrow(/(?:stalled|idle)/iu);
  expect(Date.now() - started).toBeLessThan(1_000);
});

test('transferCommit aborts promptly on a stalled receive-pack response even when fetch ignores AbortSignal', async () => {
  const commit = 'b'.repeat(40);
  const pkt = (value: string) => `${(value.length + 4).toString(16).padStart(4, '0')}${value}`;
  const v2Discovery = `${pkt('# service=git-upload-pack\n')}0000${pkt('version 2\n')}${pkt('fetch=shallow\n')}0000`;
  const receiveDiscovery = `${pkt('# service=git-receive-pack\n')}0000${pkt(`${'0'.repeat(40)} capabilities^{}\0report-status\n`)}0000`;
  const request: ArtifactsFetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/info/refs')) {
      return new Response(url.searchParams.get('service') === 'git-upload-pack' ? v2Discovery : receiveDiscovery);
    }
    if (url.pathname.endsWith('/git-upload-pack')) {
      const payload = new Uint8Array([1, 0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
      const frame = new Uint8Array(4 + payload.length);
      frame.set(text.encode((payload.length + 4).toString(16).padStart(4, '0')), 0);
      frame.set(payload, 4);
      return new Response(new Blob([pkt('packfile\n'), frame, '0000']));
    }
    if (url.pathname.endsWith('/git-receive-pack')) {
      // Deliberately ignores init.signal and never resolves.
      return new Promise<Response>(() => {});
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const started = Date.now();
  await expect(transferCommit({
    source: { remote: 'https://source.invalid/repo.git', auth: null },
    destination: { remote: 'https://dest.invalid/repo.git', auth: { kind: 'bearer', token: 'tok' } },
    ref: 'refs/pull/3/head',
    previous: null,
    commit,
    negotiation: { haves: [], boundaries: [], disjoint: false },
    held: async () => false,
    idleTimeoutMs: 60,
    totalTimeoutMs: 5_000,
  }, request)).rejects.toThrow(/stalled/iu);
  expect(Date.now() - started).toBeLessThan(1_000);
});

test('transferCommit completes a healthy multi-chunk stream whose total time exceeds idleTimeoutMs and caps retries at totalTimeoutMs', async () => {
  const commit = 'c'.repeat(40);
  const pkt = (value: string) => `${(value.length + 4).toString(16).padStart(4, '0')}${value}`;
  const v2Discovery = `${pkt('# service=git-upload-pack\n')}0000${pkt('version 2\n')}${pkt('fetch=shallow\n')}0000`;
  const receiveDiscovery = `${pkt('# service=git-receive-pack\n')}0000${pkt(`${'0'.repeat(40)} capabilities^{}\0report-status\n`)}0000`;
  const sidebandFrame = (data: Uint8Array) => {
    const payload = new Uint8Array(1 + data.length);
    payload[0] = 1;
    payload.set(data, 1);
    const frame = new Uint8Array(4 + payload.length);
    frame.set(text.encode((payload.length + 4).toString(16).padStart(4, '0')), 0);
    frame.set(payload, 4);
    return frame;
  };
  // 1. Healthy stream: 4 chunks spaced 35 ms apart (140 ms > idleTimeoutMs 80 ms) must succeed.
  const healthyRequest: ArtifactsFetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/info/refs')) {
      return new Response(url.searchParams.get('service') === 'git-upload-pack' ? v2Discovery : receiveDiscovery);
    }
    if (url.pathname.endsWith('/git-upload-pack')) {
      const chunks = [
        new Uint8Array([0x50, 0x41, 0x43, 0x4b]),
        new Uint8Array([0, 0, 0, 2]),
        new Uint8Array([0, 0, 0, 0]),
        new Uint8Array(20),
      ];
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(text.encode(pkt('packfile\n')));
          for (const part of chunks) {
            await new Promise(resolve => setTimeout(resolve, 35));
            controller.enqueue(sidebandFrame(part));
          }
          controller.enqueue(text.encode('0000'));
          controller.close();
        },
      });
      return new Response(stream);
    }
    if (url.pathname.endsWith('/git-receive-pack')) {
      const body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      while (!(await reader.read()).done) { /* consume */ }
      return new Response(`${pkt('unpack ok\n')}${pkt(`ok refs/pull/3/head\n`)}0000`);
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  await transferCommit({
    source: { remote: 'https://source.invalid/repo.git', auth: null },
    destination: { remote: 'https://dest.invalid/repo.git', auth: { kind: 'bearer', token: 'tok' } },
    ref: 'refs/pull/3/head',
    previous: null,
    commit,
    negotiation: { haves: [], boundaries: [], disjoint: false },
    held: async () => false,
    idleTimeoutMs: 80,
    totalTimeoutMs: 2_000,
  }, healthyRequest);

  // 2. Shared totalTimeoutMs caps repeated too-large depth retries instead of resetting per attempt.
  let attempts = 0;
  const slowTooLargeRequest: ArtifactsFetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/info/refs')) {
      return new Response(url.searchParams.get('service') === 'git-upload-pack' ? v2Discovery : receiveDiscovery);
    }
    if (url.pathname.endsWith('/git-upload-pack')) {
      attempts += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      return new Response(new Blob([pkt('packfile\n'), sidebandFrame(new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0])), '0000']));
    }
    if (url.pathname.endsWith('/git-receive-pack')) {
      const body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      while (!(await reader.read()).done) { /* consume */ }
      return new Response('push is 87.4 MiB, limit is 64.0 MiB', { status: 413 });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const started = Date.now();
  await expect(transferCommit({
    source: { remote: 'https://source.invalid/repo.git', auth: null },
    destination: { remote: 'https://dest.invalid/repo.git', auth: { kind: 'bearer', token: 'tok' } },
    ref: 'refs/pull/3/head',
    previous: null,
    commit,
    negotiation: { haves: [], boundaries: [], disjoint: true },
    held: async () => false,
    idleTimeoutMs: 500,
    totalTimeoutMs: 90,
  }, slowTooLargeRequest)).rejects.toThrow();
  expect(attempts).toBeLessThan(4);
  expect(Date.now() - started).toBeLessThan(1_000);
});
