import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGitIntermediateCheckpoint, restoreGitIntermediateCheckpoint, applyGitCacheCheckpoint, readGitCacheBase, readGitCheckpointInputStamp, IncrementalGitSnapshots } from '../src/git-checkpoint.js';
import type { GitIntermediateCheckpoint, PendingGitSnapshot } from '../src/git-checkpoint.js';
import { ArtifactsGitRemote, ArtifactsRepositoryIncompatibleError } from '../src/artifacts-git-remote.js';
import { GitLfsObjectSchema } from '@gitspace/protocol-workspace';
import { CommitHooks, commitAttributionEnvironment } from '../src/commit-attribution.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: {
      ...Bun.env,
      GIT_AUTHOR_NAME: 'GitSpace Test',
      GIT_AUTHOR_EMAIL: 'test@gitspace.invalid',
      GIT_COMMITTER_NAME: 'GitSpace Test',
      GIT_COMMITTER_EMAIL: 'test@gitspace.invalid',
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function fixture(): { root: string; source: string; remote: string; target: string } {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-git-checkpoint-'));
  roots.push(root);
  const source = join(root, 'source');
  const remote = join(root, 'remote.git');
  const target = join(root, 'target');
  mkdirSync(source);
  mkdirSync(target);
  git(source, 'init', '-b', 'main');
  writeFileSync(join(source, '.gitignore'), 'secret.env\ncache/\n');
  writeFileSync(join(source, 'staged.txt'), 'base\n');
  writeFileSync(join(source, 'unstaged.txt'), 'base\n');
  writeFileSync(join(source, 'deleted.txt'), 'delete\n');
  writeFileSync(join(source, 'rename-old.txt'), 'rename\n');
  writeFileSync(join(source, 'executable.sh'), '#!/bin/sh\n');
  chmodSync(join(source, 'executable.sh'), 0o755);
  symlinkSync('staged.txt', join(source, 'linked.txt'));
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'base');
  writeFileSync(join(source, 'unpublished.txt'), 'unpublished\n');
  git(source, 'add', 'unpublished.txt');
  git(source, 'commit', '-m', 'unpublished');
  writeFileSync(join(source, 'staged.txt'), 'staged\n');
  git(source, 'add', 'staged.txt');
  writeFileSync(join(source, 'unstaged.txt'), 'unstaged\n');
  git(source, 'mv', 'rename-old.txt', 'rename-new.txt');
  writeFileSync(join(source, 'rename-new.txt'), 'rename\nunstaged\n');
  rmSync(join(source, 'deleted.txt'));
  chmodSync(join(source, 'executable.sh'), 0o644);
  writeFileSync(join(source, 'portable.txt'), 'portable\n');
  writeFileSync(join(source, 'secret.env'), 'never upload\n');
  mkdirSync(join(source, 'cache'));
  writeFileSync(join(source, 'cache', 'build.bin'), 'cache\n');
  git(root, 'init', '--bare', remote); git(remote, 'config', 'receive.shallowUpdate', 'true');
  return { root, source, remote, target };
}

describe('Git intermediate checkpoint', () => {
  it('uses Git ignore sources, not scratch names, to select portable state', async () => {
    const { root, source } = fixture();
    const portable = ['notes.tmp', 'notes.temp', 'notes~', '.#notes', '.notes.swp', '#notes#', 'file.lock'];
    for (const path of portable) writeFileSync(join(source, path), 'portable scratch\n');
    mkdirSync(join(source, 'nested'));
    writeFileSync(join(source, 'nested/.gitignore'), 'nested-secret\n');
    writeFileSync(join(source, 'nested/nested-secret'), 'secret\n');
    writeFileSync(join(source, '.git/info/exclude'), 'info-secret\n');
    writeFileSync(join(source, 'info-secret'), 'secret\n');
    const globalIgnore = join(root, 'global-ignore');
    writeFileSync(globalIgnore, 'global-secret\nstaged.txt\n');
    git(source, 'config', 'core.excludesFile', globalIgnore);
    writeFileSync(join(source, 'global-secret'), 'secret\n');
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'scratch', revision: 1 });
    const paths = git(source, 'ls-tree', '-r', '--name-only', checkpoint.worktreeCommit).split('\n');
    for (const path of portable) expect(paths).toContain(path);
    for (const path of ['nested/nested-secret', 'info-secret', 'global-secret', 'secret.env', 'cache/build.bin']) expect(paths).not.toContain(path);
    expect(git(source, 'show', `${checkpoint.worktreeCommit}:staged.txt`)).toBe('staged');
  });

  it('drops a stored snapshot that matches what was committed after it, even when its ref is gone', async () => {
    const { source } = fixture();
    const committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'replay', revision: 1 });
    const checkpointRef = 'refs/gitspace/spaces/cache-replay/snapshot';
    const stored = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'replay', captureId: 'cache-replay', revision: 2, checkpointRef });
    git(source, 'update-ref', '-d', checkpointRef);
    let pending: PendingGitSnapshot | null = { checkpoint: stored, base: committed.worktreeCommit };
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'replay', captureId: 'cache-replay', allocateRevision: async () => 3,
      loadPending: async () => pending, loadCommitted: async () => committed,
      savePending: async next => { pending = next; }, clearPending: async () => { pending = null; },
      publish: async checkpoint => { publications.push(checkpoint); }, commit: async checkpoint => checkpoint,
    });
    expect(await snapshots.capture()).toEqual(committed);
    expect(pending).toBeNull();
    expect(publications).toEqual([]);
  });

  it('an unchanged checkout is not published again when the committed snapshot lists LFS keys in another order', async () => {
    const { source } = fixture();
    const location = { origin: 'https://github.com/example/repo.git', endpoint: 'https://github.com/example/repo.git/info/lfs' };
    const oid = GitLfsObjectSchema.shape.oid.parse('a'.repeat(64));
    const captured = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'lfs-order', revision: 1 });
    // As the cloud returns it (its schema's key order) and as the machine captures it.
    const committed = { ...captured, lfs: { objects: [{ oid, size: 12, source: 'origin' as const, location }], heldBack: [] } };
    const stored = { ...captured, lfs: { objects: [{ oid, size: 12, location, source: 'origin' as const }], heldBack: [] } };
    let pending: PendingGitSnapshot | null = { checkpoint: stored, base: committed.worktreeCommit };
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'lfs-order', allocateRevision: async () => 2,
      loadPending: async () => pending, loadCommitted: async () => committed,
      savePending: async next => { pending = next; }, clearPending: async () => { pending = null; },
      publish: async checkpoint => { publications.push(checkpoint); }, commit: async checkpoint => checkpoint,
    });
    expect(await snapshots.capture()).toEqual(committed);
    expect(publications).toEqual([]);
    expect(pending).toBeNull();
  });

  it('reads what a capture would take without running the LFS filter, even for a file whose index stat is stale', async () => {
    const { root, source } = fixture();
    const marker = join(root, 'lfs-filter-ran');
    // Only this repository's filter: a `git lfs install` global setup names a process filter, which Git prefers.
    const globalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(root, 'global.gitconfig');
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
    try {
      // A clean filter that leaves a mark each time Git runs it.
      git(source, 'config', 'filter.lfs.clean', `sh -c 'touch "${marker}"; cat'`);
      writeFileSync(join(source, '.gitattributes'), '*.bin filter=lfs\n');
      writeFileSync(join(source, 'large.bin'), 'payload\n');
      git(source, 'add', '.gitattributes', 'large.bin');
      rmSync(marker, { force: true });
      // The same bytes with a newer time: Git re-reads the file to compare it, through the filter when it is on.
      utimesSync(join(source, 'large.bin'), new Date(), new Date(Date.now() + 5_000));
      await readGitCheckpointInputStamp(source);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = globalConfig;
    }
  });

  it('answers a trigger with nothing changed since the last unchanged capture without waiting out a settle window; an edit is captured', async () => {
    const { source } = fixture();
    let committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'idle', revision: 1 });
    let settles = 0;
    const published: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'idle', settleWindowMs: 1_000, allocateRevision: async () => 2,
      clock: { schedule(_milliseconds, action) { settles++; queueMicrotask(action); return () => {}; } },
      loadPending: async () => null, loadCommitted: async () => committed, savePending: async () => {}, clearPending: async () => {},
      publish: async checkpoint => { published.push(checkpoint); }, commit: async checkpoint => { committed = checkpoint; return checkpoint; },
    });
    expect(await snapshots.capture()).toEqual(committed);
    const first = settles;
    expect(await snapshots.capture()).toEqual(committed);
    expect(settles).toBe(first);
    writeFileSync(join(source, 'unstaged.txt'), 'edited again\n');
    await snapshots.capture();
    expect(settles).toBeGreaterThan(first);
    expect(published).toHaveLength(1);
  });

  it('an unchanged checkout is not published again when the committed snapshot lists its LFS objects in another order', async () => {
    const { source } = fixture();
    const location = { origin: 'https://github.com/example/repo.git', endpoint: 'https://github.com/example/repo.git/info/lfs' };
    const first = { oid: GitLfsObjectSchema.shape.oid.parse('a'.repeat(64)), size: 12, source: 'origin' as const, location };
    const second = { oid: GitLfsObjectSchema.shape.oid.parse('b'.repeat(64)), size: 34, source: 'r2' as const };
    const captured = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'lfs-object-order', revision: 1 });
    // The cloud keeps the order its merges added objects in; a capture sorts them by oid.
    const committed = { ...captured, lfs: { objects: [second, first], heldBack: [{ path: 'z.bin', kind: 'modified' as const }, { path: 'a.bin', kind: 'added' as const }] } };
    const stored = { ...captured, lfs: { objects: [first, second], heldBack: [{ path: 'a.bin', kind: 'added' as const }, { path: 'z.bin', kind: 'modified' as const }] } };
    let pending: PendingGitSnapshot | null = { checkpoint: stored, base: committed.worktreeCommit };
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'lfs-object-order', allocateRevision: async () => 2,
      loadPending: async () => pending, loadCommitted: async () => committed,
      savePending: async next => { pending = next; }, clearPending: async () => { pending = null; },
      publish: async checkpoint => { publications.push(checkpoint); }, commit: async checkpoint => checkpoint,
    });
    expect(await snapshots.capture()).toEqual(committed);
    expect(publications).toEqual([]);
    expect(pending).toBeNull();
  });

  it('drops a stored snapshot taken against an older base, its journal row included', async () => {
    const { source } = fixture();
    const committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'stale', revision: 1 });
    const stale = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'stale', captureId: 'cache-stale', revision: 2, checkpointRef: 'refs/gitspace/spaces/cache-stale/snapshot' });
    let pending: PendingGitSnapshot | null = { checkpoint: stale, base: 'f'.repeat(40) };
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'stale', captureId: 'cache-stale', allocateRevision: async () => 3,
      loadPending: async () => pending, loadCommitted: async () => committed,
      savePending: async next => { pending = next; }, clearPending: async () => { pending = null; },
      publish: async checkpoint => { publications.push(checkpoint); }, commit: async checkpoint => checkpoint,
    });
    expect(await snapshots.capture()).toEqual(committed);
    expect(pending).toBeNull();
    expect(publications).toEqual([]);
  });

  it('does not publish the private checkout branch but preserves an explicit human branch switch', async () => {
    const { source } = fixture();
    let committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'branch', revision: 1 });
    const base = committed;
    git(source, 'switch', '-c', 'private-cache');
    let revision = 1;
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'branch', allocateRevision: async () => ++revision,
      loadPending: async () => null, loadCommitted: async () => committed, savePending: async () => {},
      clearPending: async () => {},
      normalizeBranch: (branch, prior) => branch === 'private-cache' ? prior?.branch ?? branch : branch,
      publish: async checkpoint => { publications.push(checkpoint); },
      commit: async checkpoint => { committed = checkpoint; return checkpoint; },
    });
    expect(await snapshots.capture()).toEqual(base);
    expect(publications).toEqual([]);
    expect(git(source, 'branch', '--show-current')).toBe('private-cache');
    git(source, 'switch', '-c', 'human-branch');
    const changed = await snapshots.capture();
    expect(changed.branch).toBe('human-branch');
    expect(publications).toEqual([changed]);
    expect(git(source, 'branch', '--show-current')).toBe('human-branch');
  });

  it('applies cloud state while preserving later human edits and ignored files', async () => {
    const { source, remote, target } = fixture();
    const base = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'cache', revision: 1 });
    git(source, 'push', remote, `${base.checkpointRef}:${base.checkpointRef}`);
    git(target, 'init', '-b', 'main');
    git(target, 'fetch', remote, `${base.checkpointRef}:${base.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: base, branch: 'main' });
    expect(await readGitCacheBase(target)).toEqual(base);
    writeFileSync(join(source, 'staged.txt'), 'cloud staged\n');
    git(source, 'add', 'staged.txt');
    git(source, 'commit', '-m', 'cloud commit');
    writeFileSync(join(source, 'portable.txt'), 'cloud portable\n');
    const incoming = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'cache', revision: 2 });
    git(source, 'push', remote, `${incoming.checkpointRef}:${incoming.checkpointRef}`);
    git(target, 'fetch', remote, `${incoming.checkpointRef}:${incoming.checkpointRef}`);
    writeFileSync(join(target, 'unstaged.txt'), 'later human edit\n');
    writeFileSync(join(target, 'secret.env'), 'local secret\n');
    await applyGitCacheCheckpoint({ repositoryPath: target, previous: base, checkpoint: incoming });
    expect(await Bun.file(join(target, 'portable.txt')).text()).toBe('cloud portable\n');
    expect(await Bun.file(join(target, 'unstaged.txt')).text()).toBe('later human edit\n');
    expect(await Bun.file(join(target, 'secret.env')).text()).toBe('local secret\n');
    if (incoming.headCommit === null) throw new Error('Committed cloud fixture lost HEAD');
    expect(git(target, 'rev-parse', 'HEAD')).toBe(incoming.headCommit);
    expect(git(target, 'write-tree')).toBe(incoming.indexTree);
    const human = await createGitIntermediateCheckpoint({ repositoryPath: target, spaceId: 'human', revision: 1 });
    expect(git(target, 'show', `${human.worktreeCommit}:unstaged.txt`)).toBe('later human edit');
    expect(git(target, 'show', `${human.worktreeCommit}:portable.txt`)).toBe('cloud portable');
  });

  it('refuses overlapping concurrent human edits without modifying the index or HEAD', async () => {
    const { source, remote, target } = fixture();
    const base = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'conflict', revision: 1 });
    git(source, 'push', remote, `${base.checkpointRef}:${base.checkpointRef}`);
    git(target, 'init', '-b', 'main');
    git(target, 'fetch', remote, `${base.checkpointRef}:${base.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: base, branch: 'main' });
    writeFileSync(join(source, 'unstaged.txt'), 'cloud edit\n');
    const incoming = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'conflict', revision: 2 });
    git(source, 'push', remote, `${incoming.checkpointRef}:${incoming.checkpointRef}`);
    git(target, 'fetch', remote, `${incoming.checkpointRef}:${incoming.checkpointRef}`);
    writeFileSync(join(target, 'unstaged.txt'), 'human edit\n');
    await expect(applyGitCacheCheckpoint({ repositoryPath: target, previous: base, checkpoint: incoming })).rejects.toThrow();
    expect(await Bun.file(join(target, 'unstaged.txt')).text()).toBe('human edit\n');
    expect(git(target, 'write-tree')).toBe(base.indexTree);
    if (base.headCommit === null) throw new Error('Committed base fixture lost HEAD');
    expect(git(target, 'rev-parse', 'HEAD')).toBe(base.headCommit);
  });

  it('restores unborn staged and unstaged state across committed machine handoffs', async () => {
    const { source, remote, target } = fixture();
    git(source, 'checkout', '--orphan', 'unborn');
    git(source, 'rm', '-rf', '.');
    writeFileSync(join(source, '.gitignore'), 'secret.env\ncache/\n');
    writeFileSync(join(source, 'new.txt'), 'staged\n');
    writeFileSync(join(source, 'deleted-new.txt'), 'staged deletion\n');
    git(source, 'add', '.gitignore', 'new.txt', 'deleted-new.txt');
    writeFileSync(join(source, 'new.txt'), 'unstaged\n');
    rmSync(join(source, 'deleted-new.txt'));
    const status = git(source, 'status', '--porcelain=v1');
    const unborn = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'unborn-space', revision: 1 });
    expect(unborn.headCommit).toBeNull();
    expect(git(source, 'rev-list', '--parents', '-n', '1', unborn.indexCommit)).toBe(unborn.indexCommit);
    git(source, 'push', remote, `${unborn.checkpointRef}:${unborn.checkpointRef}`);
    git(target, 'init', '-b', 'unborn');
    git(target, 'fetch', remote, `${unborn.checkpointRef}:${unborn.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: unborn, branch: 'unborn' });
    expect(git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/unborn');
    expect(git(target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('');
    expect(git(target, 'write-tree')).toBe(unborn.indexTree);
    expect(git(target, 'status', '--porcelain=v1')).toBe(status);
    expect(await Bun.file(join(target, 'new.txt')).text()).toBe('unstaged\n');
    expect(existsSync(join(target, 'deleted-new.txt'))).toBe(false);
    expect(existsSync(join(target, 'secret.env'))).toBe(false);

    git(source, 'commit', '-m', 'first real commit');
    writeFileSync(join(source, 'later.txt'), 'only in committed checkpoint\n');
    git(source, 'add', 'later.txt');
    const committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'unborn-space', revision: 2 });
    expect(committed.headCommit).toBe(git(source, 'rev-parse', 'HEAD'));
    git(source, 'push', remote, `${committed.checkpointRef}:${committed.checkpointRef}`);
    git(target, 'fetch', remote, `${committed.checkpointRef}:${committed.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: committed, branch: 'unborn' });
    expect(committed.headCommit).toBe(git(target, 'rev-parse', 'HEAD'));
    expect(git(target, 'status', '--porcelain=v1')).toBe(git(source, 'status', '--porcelain=v1'));
    git(target, 'branch', 'unrelated');
    writeFileSync(join(target, 'secret.env'), 'machine secret\n');
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: unborn, branch: 'unborn' });
    expect(git(target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/unrelated');
    expect(git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/unborn');
    expect(git(target, 'write-tree')).toBe(unborn.indexTree);
    expect(git(target, 'status', '--porcelain=v1')).toBe(status);
    expect(existsSync(join(target, 'later.txt'))).toBe(false);
    expect(await Bun.file(join(target, 'secret.env')).text()).toBe('machine secret\n');
  });

  it('deduplicates unborn incremental snapshots but publishes the first real commit', async () => {
    const { source } = fixture();
    git(source, 'checkout', '--orphan', 'unborn');
    let revision = 0;
    let committed: GitIntermediateCheckpoint | null = null;
    let pending: PendingGitSnapshot | null = null;
    const publications: GitIntermediateCheckpoint[] = [];
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'unborn-space',
      allocateRevision: async () => ++revision,
      loadPending: async () => pending, loadCommitted: async () => committed,
      savePending: async checkpoint => { pending = checkpoint; },
      clearPending: async () => {},
      publish: async checkpoint => { publications.push(checkpoint); },
      commit: async checkpoint => { committed = checkpoint; pending = null; return checkpoint; },
    });
    const first = await snapshots.capture();
    expect(first.headCommit).toBeNull();
    expect(await snapshots.capture()).toEqual(first);
    expect(publications).toEqual([first]);
    git(source, 'commit', '-m', 'first real commit');
    const next = await snapshots.capture();
    expect(next.headCommit).toBe(git(source, 'rev-parse', 'HEAD'));
    expect(publications).toEqual([first, next]);
    expect(await snapshots.capture()).toEqual(next);
    expect(publications).toEqual([first, next]);
  });

  it('rejects detached and corrupt HEAD instead of treating them as unborn', async () => {
    const { source } = fixture();
    git(source, 'checkout', '--detach');
    await expect(createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'space-a', revision: 1 })).rejects.toThrow();
    git(source, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    writeFileSync(join(source, '.git', 'refs', 'heads', 'main'), `${'f'.repeat(40)}\n`);
    await expect(createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'space-a', revision: 2 })).rejects.toThrow();
  });

  it('restores exact HEAD, index, worktree, modes, symlinks, and portable untracked files', async () => {
    const { source, remote, target } = fixture();
    const status = git(source, 'status', '--porcelain=v1');
    const checkpoint = await createGitIntermediateCheckpoint({
      repositoryPath: source,
      spaceId: 'space-a',
      revision: 1,
      portableUntrackedPaths: ['portable.txt'],
    });
    expect(git(source, 'status', '--porcelain=v1')).toBe(status);
    expect(git(source, 'branch', '--show-current')).toBe('main');
    git(source, 'push', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    git(target, 'init', '-b', 'main');
    git(target, 'fetch', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint, branch: 'main' });
    expect(checkpoint.headCommit).toBe(git(target, 'rev-parse', 'HEAD'));
    expect(git(target, 'write-tree')).toBe(checkpoint.indexTree);
    expect(git(target, 'status', '--porcelain=v1')).toBe(status);
    expect(git(target, 'rev-list', '--count', 'main')).toBe('2');
    expect(lstatSync(join(target, 'linked.txt')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(target, 'linked.txt'))).toBe('staged.txt');
    expect(lstatSync(join(target, 'executable.sh')).mode & 0o111).toBe(0);
    expect(existsSync(join(target, 'portable.txt'))).toBe(true);
    expect(existsSync(join(target, 'secret.env'))).toBe(false);
    expect(existsSync(join(target, 'cache', 'build.bin'))).toBe(false);
  });

  it('preserves whitespace in automatically discovered untracked paths', async () => {
    const { source, target, remote } = fixture();
    writeFileSync(join(source, ' leading space.txt'), 'leading\n');
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'space-a', revision: 2 });
    git(source, 'push', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    git(target, 'init', '-b', 'main');
    git(target, 'fetch', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint, branch: 'main' });
    expect(existsSync(join(target, ' leading space.txt'))).toBe(true);
  });

  it('retries an uncertain publication with the same snapshot instead of recapturing edits', async () => {
    const { source } = fixture();
    let revision = 0;
    const published: string[] = [];
    let committed = '';
    let pending: PendingGitSnapshot | null = null;
    const snapshots = new IncrementalGitSnapshots({
      repositoryPath: source,
      loadPending: async () => pending,
      loadCommitted: async () => null,
      savePending: async (checkpoint) => { pending = checkpoint; },
      clearPending: async () => {},
      spaceId: 'space-a',
      allocateRevision: async () => ++revision,
      publish: async (checkpoint) => {
        published.push(checkpoint.worktreeCommit);
        if (published.length === 1) throw new Error('partition');
      },
      commit: async (checkpoint) => { committed = checkpoint.worktreeCommit; pending = null; return checkpoint; },
    });
    await expect(snapshots.capture()).rejects.toThrow('partition');
    writeFileSync(join(source, 'staged.txt'), 'later edit\n');
    const recovered = await snapshots.capture();
    expect(published).toEqual([recovered.worktreeCommit, recovered.worktreeCommit]);
    expect(committed).toBe(recovered.worktreeCommit);
    expect(revision).toBe(1);
  });

  it('retains the last good snapshot and local edits, retrying a preflight rejection on every capture until the input is repaired', async () => {
    const { source, remote } = fixture();
    git(source, 'config', `url.${remote}.insteadOf`, 'https://artifacts.invalid/repository');
    let revision = 0, publications = 0, credentials = 0;
    const journal: { pending: PendingGitSnapshot | null; committed: GitIntermediateCheckpoint | null } = { pending: null, committed: null };
    const gitRemote = new ArtifactsGitRemote({ credentials: async () => {
      credentials++;
      return { remote: 'https://artifacts.invalid/repository', plaintext: 'local-proof', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    } });
    const create = () => new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'blocked', allocateRevision: async () => ++revision,
      loadPending: async () => journal.pending, loadCommitted: async () => journal.committed,
      clearPending: async () => { journal.pending = null; },
      savePending: async checkpoint => { journal.pending = checkpoint; },
      publish: async (checkpoint, committed) => { publications++; await gitRemote.publishCheckpoint({ binding: { projectId: 'project', repository: 'workspace' }, repositoryPath: source, checkpointRef: checkpoint.checkpointRef, headCommit: checkpoint.headCommit, remoteHead: committed?.headCommit ?? null }); },
      commit: async checkpoint => { journal.committed = checkpoint; journal.pending = null; return checkpoint; },
    });
    let snapshots = create();
    const good = await snapshots.capture();
    const beforeCredentials = credentials;
    const staged = git(source, 'diff', '--cached', '--binary');
    const unstaged = git(source, 'diff', '--binary');
    const oversized = join(source, 'large-untracked.bin');
    writeFileSync(oversized, Buffer.alloc(32_000_001, 97));
    await expect(snapshots.capture()).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    expect(credentials).toBe(beforeCredentials);
    expect(journal.pending).toBeNull();
    expect(journal.committed).toEqual(good);
    expect(git(source, 'diff', '--cached', '--binary')).toBe(staged);
    expect(git(source, 'diff', '--binary')).toBe(unstaged);
    expect(readFileSync(oversized).byteLength).toBe(32_000_001);
    const rejectedPublications = publications;
    snapshots = create();
    await expect(snapshots.capture()).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    utimesSync(oversized, new Date(0), new Date(0));
    await expect(snapshots.capture()).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    expect(publications).toBe(rejectedPublications + 2);
    rmSync(oversized);
    expect(await snapshots.capture()).toEqual(good);
    writeFileSync(join(source, 'new-small.txt'), 'portable repair\n');
    const repaired = await snapshots.capture();
    expect(git(source, 'show', `${repaired.worktreeCommit}:new-small.txt`)).toBe('portable repair');
    expect(git(source, 'ls-tree', '-r', '--name-only', repaired.worktreeCommit)).not.toContain('large-untracked.bin');
    expect(journal.committed).toEqual(repaired);
  }, 30_000);

  it('never abandons a published checkpoint when canonical admission is uncertain', async () => {
    const { source } = fixture();
    let revision = 0;
    let failure: 'commit' | 'publication' | null = 'commit';
    const journal: { pending: PendingGitSnapshot | null } = { pending: null };
    const create = () => new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'uncertain', allocateRevision: async () => ++revision,
      loadPending: async () => journal.pending, loadCommitted: async () => null,
      clearPending: async () => { journal.pending = null; },
      savePending: async checkpoint => { journal.pending = checkpoint; },
      publish: async () => { if (failure === 'publication') throw new ArtifactsRepositoryIncompatibleError([{ oid: 'a'.repeat(40), path: 'portable.txt', size: 32_000_001, location: 'current' }]); },
      commit: async checkpoint => { if (failure === 'commit') throw new ArtifactsRepositoryIncompatibleError([{ oid: 'b'.repeat(40), path: 'admission.txt', size: 32_000_001, location: 'current' }]); journal.pending = null; return checkpoint; },
    });
    await expect(create().capture()).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    const uncertain = journal.pending;
    if (!uncertain) throw new Error('Expected a pending checkpoint after uncertain canonical admission');
    writeFileSync(join(source, 'portable.txt'), 'later edit\n');
    failure = 'publication';
    await expect(create().capture()).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    expect(journal.pending).toEqual(uncertain);
    failure = null;
    expect(await create().capture()).toEqual(uncertain.checkpoint);
    expect(revision).toBe(1);
    expect(readFileSync(join(source, 'portable.txt'), 'utf8')).toBe('later edit\n');
  });

  it('never sends a pending snapshot against a base newer than the one it was taken from', async () => {
    const { source } = fixture();
    let revision = 0;
    let committed: GitIntermediateCheckpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'stale', revision: ++revision });
    const journal: { pending: PendingGitSnapshot | null } = { pending: null };
    const commits: { checkpoint: GitIntermediateCheckpoint; base: string | null }[] = [];
    let admissionFails = true;
    const create = () => new IncrementalGitSnapshots({
      repositoryPath: source, spaceId: 'stale', allocateRevision: async () => ++revision,
      loadPending: async () => journal.pending, loadCommitted: async () => committed,
      clearPending: async () => {},
      savePending: async pending => { journal.pending = pending; },
      publish: async () => {},
      commit: async (checkpoint, base) => {
        if (admissionFails) throw new Error('admission outcome unknown');
        commits.push({ checkpoint, base });
        journal.pending = null;
        committed = checkpoint;
        return checkpoint;
      },
    });
    writeFileSync(join(source, 'machine-edit.txt'), 'machine\n');
    await expect(create().capture()).rejects.toThrow('admission outcome unknown');
    const stale = journal.pending;
    if (!stale) throw new Error('Expected the unadmitted snapshot to stay pending');
    // Cloud files arrive in the checkout and become the committed base before the retry.
    writeFileSync(join(source, 'cloud-added.txt'), 'cloud\n');
    committed = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'stale', revision: ++revision });
    const cloudBase = committed.worktreeCommit;
    writeFileSync(join(source, 'machine-later.txt'), 'later\n');
    admissionFails = false;
    await create().capture();
    expect(commits).toHaveLength(1);
    expect(commits[0]!.base).toBe(cloudBase);
    expect(commits[0]!.checkpoint.worktreeCommit).not.toBe(stale.checkpoint.worktreeCommit);
    const paths = git(source, 'ls-tree', '-r', '--name-only', commits[0]!.checkpoint.worktreeCommit).split('\n');
    for (const path of ['cloud-added.txt', 'machine-edit.txt', 'machine-later.txt']) expect(paths).toContain(path);
  });

  it('rejects ignored and escaping portable paths', async () => {
    const { source } = fixture();
    await expect(createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'space-a', revision: 1, portableUntrackedPaths: ['secret.env'] })).rejects.toThrow('ignored');
    await expect(createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'space-a', revision: 2, portableUntrackedPaths: ['../outside'] })).rejects.toThrow('outside');
  });

  it('skips vanished untracked portable paths instead of failing git add', async () => {
    const { source } = fixture();
    writeFileSync(join(source, 'still-here.txt'), 'present\n');
    const checkpoint = await createGitIntermediateCheckpoint({
      repositoryPath: source,
      spaceId: 'vanished',
      revision: 1,
      portableUntrackedPaths: ['zz-probe.test.ts', 'still-here.txt'],
    });
    const paths = git(source, 'ls-tree', '-r', '--name-only', checkpoint.worktreeCommit).split('\n');
    expect(paths).toContain('still-here.txt');
    expect(paths).not.toContain('zz-probe.test.ts');
  });

  it('runs nothing a checkout plants in .git during a checkpoint and its LFS capture, and an agent\'s commit still runs its hooks through GitSpace\'s', async () => {
    const { root, source } = fixture();
    const ran = join(root, 'planted.log');
    const planted = (name: string) => `#!/bin/sh\necho ${name} >> '${ran}'\n`;
    for (const hook of ['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit']) writeFileSync(join(source, '.git', 'hooks', hook), planted(hook), { mode: 0o755 });
    writeFileSync(join(root, 'fsmonitor.sh'), planted('fsmonitor'), { mode: 0o755 });
    git(source, 'config', 'core.fsmonitor', join(root, 'fsmonitor.sh'));
    // Plain git runs what was planted.
    git(source, 'update-ref', 'refs/planted/probe', 'HEAD');
    git(source, 'status', '--porcelain');
    expect(readFileSync(ran, 'utf8').split('\n')).toEqual(expect.arrayContaining(['reference-transaction', 'fsmonitor']));
    rmSync(ran);
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'planted', revision: 1 });
    expect(git(source, 'show', `${checkpoint.worktreeCommit}:staged.txt`)).toBe('staged');
    expect(existsSync(ran)).toBe(false);
    // An agent's commit runs through GitSpace's commit hooks, which run the checkout's own.
    const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
    try {
      const agent = await commitAttributionEnvironment({ conversationId: 'conversation-1', principal: { principalId: 'ada', git: { name: 'Ada Lane', email: 'ada@example.invalid' } } }, { PATH: Bun.env.PATH ?? '', HOME: root }, hooks);
      const committed = Bun.spawnSync(['git', 'commit', '-qm', 'agent change'], { cwd: source, env: agent });
      expect(committed.exitCode).toBe(0);
      expect(git(source, 'log', '-1', '--format=%an|%(trailers:key=GitSpace-Conversation,valueonly)')).toBe('Ada Lane|conversation-1');
      expect(readFileSync(ran, 'utf8').split('\n')).toEqual(expect.arrayContaining(['pre-commit', 'post-commit']));
    } finally { chmodSync(hooks.directory, 0o755); }
  });
});
