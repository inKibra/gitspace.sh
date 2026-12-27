import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGitIntermediateCheckpoint, restoreGitIntermediateCheckpoint, applyGitCacheCheckpoint, readGitCacheBase, readGitCheckpointInputStamp, IncrementalGitSnapshots, UnchangedSnapshots } from '../src/git-checkpoint.js';
import type { GitIntermediateCheckpoint, KeptGitFile, PendingGitSnapshot } from '../src/git-checkpoint.js';
import { ArtifactsGitRemote, ArtifactsRepositoryIncompatibleError } from '../src/artifacts-git-remote.js';
import { GitLfsObjectSchema } from '@gitspace/protocol-workspace';
import { CommitHooks, commitAttributionEnvironment } from '../src/commit-attribution.js';
import { holdExposedFiles, settleWaitingFiles, waitingFiles, waitingName } from '../src/git-waiting-files.js';
import { redirectArtifacts, restoreGitConfiguration } from './artifacts-redirect.js';

const roots: string[] = [];
afterEach(() => {
  restoreGitConfiguration();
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

  it('snapshots of unchanged files go three times in a row, then ever more rarely up to once an hour; a change or two quiet hours end that', () => {
    let now = 1_000_000_000_000;
    const repeats = new UnchangedSnapshots(() => now);
    const minutes = 60_000;
    /** After how many minutes the next one goes. */
    const wait = () => { let waited = 0; while (!repeats.admit('/shop')) { now += minutes; waited++; } return waited; };
    expect(Array.from({ length: 11 }, wait)).toEqual([0, 0, 0, 1, 2, 4, 8, 16, 32, 60, 60]);
    repeats.changed();
    expect(Array.from({ length: 4 }, wait)).toEqual([0, 0, 0, 1]);
    now += 121 * minutes;
    expect(Array.from({ length: 4 }, wait)).toEqual([0, 0, 0, 1]);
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

  /** Two machines' checkouts of one workspace, `target` holding the version `source` was at. `next` sends `source`'s
   * files as the cloud's next version and applies it to `target`, returning what was kept. */
  async function twoCheckouts() {
    const { source, remote, target } = fixture();
    let revision = 1;
    const send = async () => {
      const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'kept', revision: revision++ });
      git(source, 'push', '-q', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
      git(target, 'fetch', '-q', remote, `${checkpoint.checkpointRef}:${checkpoint.checkpointRef}`);
      return checkpoint;
    };
    git(target, 'init', '-b', 'main');
    let applied = await send();
    await restoreGitIntermediateCheckpoint({ repositoryPath: target, checkpoint: applied, branch: 'main' });
    return { source, target, next: async () => {
      const checkpoint = await send(), kept: KeptGitFile[] = [];
      await applyGitCacheCheckpoint({ repositoryPath: target, previous: applied, checkpoint, keep: async files => { kept.push(...files); } });
      applied = checkpoint;
      return { checkpoint, kept };
    }, captured: async () => {
      await settleWaitingFiles(target);
      return createGitIntermediateCheckpoint({ repositoryPath: target, spaceId: 'target', revision: revision++ });
    }, applied: () => applied };
  }
  const waitingPaths = async (repositoryPath: string) => (await waitingFiles(repositoryPath)).map(file => file.path).toSorted();
  const read = (...path: string[]) => readFileSync(join(...path), 'utf8');

  it('holds back what a version from elsewhere stops ignoring, whatever the rules become, until they ignore it again', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    mkdirSync(join(target, 'cache'));
    writeFileSync(join(target, 'cache', 'page.html'), 'cached\n');
    const version = async (rules: string) => { writeFileSync(join(source, '.gitignore'), rules); return (await next()).checkpoint; };
    const dropped = await version('unrelated\n');
    expect(await waitingPaths(target)).toEqual(['cache/', 'secret.env']);
    expect((await captured()).worktreeTree).toBe(dropped.worktreeTree);
    // The version has a file of its own in the folder: that one is the workspace's, and an edit of it is sent.
    const sent = async (path: string) => git(target, 'cat-file', 'blob', `${(await captured()).worktreeTree}:${path}`);
    expect(await sent('cache/build.bin')).toBe('cache');
    writeFileSync(join(target, 'cache', 'build.bin'), 'edited here\n');
    expect(await sent('cache/build.bin')).toBe('edited here');
    await expect(sent('cache/page.html')).rejects.toThrow('page.html');
    writeFileSync(join(target, 'cache', 'build.bin'), 'cache\n');
    // A rule naming the file wins over what a checkout ignores for itself, and still sends nothing.
    const named = await version('unrelated\n!secret.env\n');
    expect((await captured()).worktreeTree).toBe(named.worktreeTree);
    expect(await waitingFiles(target)).toContainEqual({ path: 'secret.env', named: true });
    // Ignored again, the folder needs no wait.
    await version('cache/\n');
    expect(await waitingFiles(target)).toEqual([{ path: 'secret.env', named: false }]);
    const rules = async (text: string) => {
      writeFileSync(join(target, '.gitignore'), text);
      return git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree).split('\n');
    };
    expect(await rules('cache/\ndist/\n')).not.toContain('secret.env');
    expect(await rules('cache/\n!secret.env\n')).not.toContain('secret.env');
    expect(await waitingPaths(target)).toEqual(['secret.env']);
    expect(await rules('cache/\n*.env\n')).not.toContain('secret.env');
    expect(await waitingPaths(target)).toEqual([]);
    expect(read(target, '.git', 'info', 'exclude')).not.toContain('secret.env');
    // Not waiting any more, it is sent by the edit made here that stops ignoring it.
    expect(await rules('cache/\n')).toContain('secret.env');
  });

  it('no Git command that takes everything sends a waiting file, and `git add -f` sends just the one it names', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    rmSync(join(source, 'cache'), { recursive: true });
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    mkdirSync(join(target, 'cache'));
    for (const name of ['a.html', 'b.html']) writeFileSync(join(target, 'cache', name), 'cached\n');
    writeFileSync(join(source, '.gitignore'), 'unrelated\n');
    await next();
    const held = async () => {
      const sent = git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree);
      expect(sent).not.toMatch(/secret|cache/u);
      expect(git(target, 'ls-files')).not.toMatch(/secret|cache/u);
      expect(await waitingPaths(target)).toEqual(['cache/', 'secret.env']);
    };
    for (const command of [['add', '-A'], ['add', '.'], ['commit', '-q', '-a', '-m', 'everything']]) {
      writeFileSync(join(target, 'portable.txt'), `${command.join(' ')}\n`);
      git(target, ...command);
      await held();
    }
    expect(() => git(target, 'add', 'secret.env')).toThrow('ignored');
    // Other rules arrive by a checkout and by a pull.
    git(target, 'checkout', '-q', '-b', 'spare');
    writeFileSync(join(target, '.gitignore'), 'spare/\n');
    git(target, 'commit', '-q', '-a', '-m', 'spare');
    await held();
    git(target, 'checkout', '-q', 'main');
    await held();
    git(target, 'pull', '-q', '.', 'spare');
    expect(read(target, '.gitignore')).toBe('spare/\n');
    await held();
    git(target, 'add', '-f', 'cache/a.html');
    expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree).split('\n').filter(path => /secret|cache/u.test(path))).toEqual(['cache/a.html']);
    expect(await waitingPaths(target)).toEqual(['cache/', 'secret.env']);
    git(target, 'add', '-f', 'cache/', 'secret.env');
    expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree).split('\n').filter(path => /secret|cache/u.test(path))).toEqual(['cache/a.html', 'cache/b.html', 'secret.env']);
    expect(await waitingPaths(target)).toEqual([]);
  });

  it('says of a waiting file that the rules name it, since `git add -A` then takes it', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    writeFileSync(join(source, '.gitignore'), 'cache/\n!secret.env\n');
    await next();
    expect(await waitingFiles(target)).toEqual([{ path: 'secret.env', named: true }]);
    git(target, 'add', '-A');
    expect(git(target, 'ls-files')).toContain('secret.env');
    expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree)).toContain('secret.env');
    expect(await waitingFiles(target)).toEqual([]);
  });

  it('a waiting folder waits no longer once only the files a version has in it are left out of Git', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    mkdirSync(join(target, 'cache'));
    writeFileSync(join(target, 'cache', 'page.html'), 'cached\n');
    writeFileSync(join(source, '.gitignore'), 'secret.env\n');
    await next();
    expect(await waitingPaths(target)).toEqual(['cache/']);
    git(target, 'add', '-f', 'cache/page.html');
    await captured();
    expect(git(target, 'ls-files', '--others')).toContain('cache/build.bin');
    expect(await waitingPaths(target)).toEqual([]);
  });

  it('a waiting file whose folder is replaced by a link stops no capture', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    mkdirSync(join(source, 'nested'));
    writeFileSync(join(source, 'nested', 'menu.txt'), 'buns\n');
    await next();
    writeFileSync(join(target, 'nested', 'secret.env'), 'TOKEN=local\n');
    writeFileSync(join(source, '.gitignore'), '/secret.env\ncache/\n');
    await next();
    expect(await waitingPaths(target)).toEqual(['nested/secret.env']);
    renameSync(join(target, 'nested'), join(target, 'moved'));
    symlinkSync('moved', join(target, 'nested'));
    await captured();
    expect(await waitingPaths(target)).toEqual([]);
    rmSync(join(target, 'nested'));
    renameSync(join(target, 'moved'), join(target, 'nested'));
    expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree)).not.toContain('nested/secret.env');
    expect(await waitingPaths(target)).toEqual(['nested/secret.env']);
  });

  it('folders and files of any name wait, one entry each, and are sent by `git add -f` or ignored again by name', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    rmSync(join(source, 'cache'), { recursive: true });
    const folders = ['Maya’s recipes/private/', 'deep/er/private/', 'private/'];
    const files = [' spaced name.env', ':(odd)name.env', 'a[b]*.env', 'back\\slash.env', 'crème brûlée.env'];
    const rules = (kept: string) => `unrelated\n${kept}`;
    writeFileSync(join(source, '.gitignore'), rules('private/\n*.env\n'));
    await next();
    for (const folder of folders) {
      mkdirSync(join(target, folder, 'inner'), { recursive: true });
      writeFileSync(join(target, folder, 'inner', 'key'), 'TOKEN=local\n');
    }
    for (const file of files) writeFileSync(join(target, file), 'TOKEN=local\n');
    writeFileSync(join(source, '.gitignore'), rules(''));
    const { checkpoint } = await next();
    expect(await waitingPaths(target)).toEqual([...folders, ...files].toSorted());
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
    // A name Git would read as a pathspec is sent like any other.
    writeFileSync(join(target, ':(odd)notes.txt'), 'buns\n');
    const sent = async () => git(target, 'ls-tree', '-r', '-z', '--name-only', (await captured()).worktreeTree).split('\0');
    expect(await sent()).toContain(':(odd)notes.txt');
    git(target, '--literal-pathspecs', 'add', '-f', 'Maya’s recipes/private/', ':(odd)name.env');
    expect((await sent()).filter(path => /key$|env$/u.test(path))).toEqual([':(odd)name.env', 'Maya’s recipes/private/inner/key']);
    expect(await waitingPaths(target)).toEqual([...folders.slice(1), ' spaced name.env', ...files.slice(2)].toSorted());
    writeFileSync(join(target, '.gitignore'), rules('/private/\n*.env\n'));
    await captured();
    expect(await waitingPaths(target)).toEqual(['deep/er/private/']);
  });

  // Thousands of names this long do not fit one command line.
  const long = 'x'.repeat(240);
  it('a folder of thousands of files waits as one entry, and thousands of files that wait one by one stop no capture', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'cache'), { recursive: true });
    writeFileSync(join(source, '.gitignore'), 'secret.env\ncache/\nlogs/*\ntraces/*-*\n');
    await next();
    for (const [folder, count] of [['cache', 3_000], ['logs', 3_000], ['traces', 8_500]] as const) {
      mkdirSync(join(target, folder));
      for (let index = 0; index < count; index++) writeFileSync(join(target, folder, `${long}-${index}`), '');
    }
    writeFileSync(join(source, '.gitignore'), 'secret.env\n');
    const { checkpoint } = await next();
    const waiting = await waitingPaths(target);
    expect(waiting.filter(path => !path.startsWith('traces/'))).toEqual(['cache/', 'logs/']);
    expect(waiting).toHaveLength(8_502);
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
    // A rule that names them wins over what the checkout ignores for itself, and there is no room to leave out each.
    writeFileSync(join(source, '.gitignore'), 'secret.env\n!traces/*\n');
    const named = await next();
    expect((await captured()).worktreeTree).toBe(named.checkpoint.worktreeTree);
  }, 120_000);

  it('thousands of waiting folders stop no capture', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    writeFileSync(join(source, '.gitignore'), 'secret.env\ncache/\nbuilds/*-*/\n');
    await next();
    for (let index = 0; index < 8_500; index++) {
      mkdirSync(join(target, 'builds', `${long}-${index}`), { recursive: true });
      writeFileSync(join(target, 'builds', `${long}-${index}`, 'out'), '');
    }
    writeFileSync(join(source, '.gitignore'), 'secret.env\ncache/\n');
    const { checkpoint } = await next();
    expect(await waitingFiles(target)).toHaveLength(8_500);
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
  }, 120_000);

  it('a file whose name is not UTF-8 waits, stays out of `git add -A`, and is named as far as it can be', async () => {
    // macOS allows no such name.
    if (process.platform === 'darwin') return;
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    const name = Buffer.concat([Buffer.from(join(target, 'caf')), Buffer.from([0xe9]), Buffer.from('.env')]);
    writeFileSync(join(source, '.gitignore'), 'cache/\n*.env\n');
    await next();
    writeFileSync(name, 'TOKEN=local\n');
    writeFileSync(join(target, 'settings.env'), 'TOKEN=local\n');
    writeFileSync(join(source, '.gitignore'), 'cache/\n');
    await next();
    expect(await waitingPaths(target)).toEqual(['caf\uFFFD.env', 'settings.env']);
    git(target, 'add', '-A');
    await captured();
    expect(git(target, 'ls-files', '-z')).not.toContain('.env');
    expect(await waitingPaths(target)).toEqual(['caf\uFFFD.env', 'settings.env']);
    expect(waitingName('caf\uFFFD.env')).toBe('caf\uFFFD.env (its name can\'t be shown whole: it is not UTF-8)');
    expect(waitingName('two\nlines.env')).toBe('two\\x0alines.env');
    rmSync(name);
    expect(await waitingPaths(target)).toEqual(['settings.env']);
  });

  it('a refused version makes nothing wait, and one a stopped process left half written keeps its files waiting', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    rmSync(join(source, 'secret.env'));
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    writeFileSync(join(target, 'portable.txt'), 'changed here\n');
    writeFileSync(join(source, 'portable.txt'), 'changed there\n');
    writeFileSync(join(source, '.gitignore'), 'cache/\n');
    await expect(next()).rejects.toThrow('portable.txt');
    expect(await waitingFiles(target)).toEqual([]);
    writeFileSync(join(target, 'portable.txt'), 'portable\n');
    const { worktreeCommit } = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'kept', revision: 90 });
    git(target, 'fetch', '-q', source, worktreeCommit);
    // Stopped before the version's rules are written, when the old ones still ignore the file, and after.
    for (const rules of ['secret.env\ncache/\n', 'cache/\n']) {
      await holdExposedFiles(target, [worktreeCommit]);
      writeFileSync(join(target, '.gitignore'), rules);
      expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeTree)).not.toContain('secret.env');
    }
    expect(await waitingPaths(target)).toEqual(['secret.env']);
  });

  it('a version that stops ignoring a file and has one of its own there keeps the local file aside, waiting for nothing', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    // The version's file is in no index, as one a cloud tool writes is not.
    writeFileSync(join(source, '.gitignore'), 'cache/\n');
    const { checkpoint, kept } = await next();
    expect(kept).toEqual([{ path: 'secret.env', kept: 'secret.env.gitspace-kept-1' }]);
    expect(read(target, 'secret.env')).toBe('never upload\n');
    expect(await waitingFiles(target)).toEqual([]);
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
  });

  it('applies a version tracking a path ignored here, keeping the local file beside it and out of every capture', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    chmodSync(join(target, 'secret.env'), 0o600);
    // An earlier kept file is there already.
    writeFileSync(join(target, 'secret.env.gitspace-kept-1'), 'TOKEN=earlier\n');
    git(source, 'add', '-f', 'secret.env');
    writeFileSync(join(source, 'portable.txt'), 'cloud portable\n');
    const { checkpoint, kept } = await next();
    expect(kept).toEqual([{ path: 'secret.env', kept: 'secret.env.gitspace-kept-2' }]);
    expect(read(target, 'secret.env')).toBe('never upload\n');
    expect(read(target, 'portable.txt')).toBe('cloud portable\n');
    expect(read(target, 'secret.env.gitspace-kept-2')).toBe('TOKEN=local\n');
    expect(lstatSync(join(target, 'secret.env.gitspace-kept-2')).mode & 0o777).toBe(0o600);
    expect(read(target, 'secret.env.gitspace-kept-1')).toBe('TOKEN=earlier\n');
    // The checkout holds exactly the version: the kept files are no change to send, and Git's own add leaves them.
    const after = await captured();
    expect(after.worktreeTree).toBe(checkpoint.worktreeTree);
    expect(after.indexTree).toBe(checkpoint.indexTree);
    expect(git(target, 'status', '--porcelain', '--untracked-files=all')).not.toContain('gitspace-kept');
    // A repository that stops ignoring everything still does not send them.
    writeFileSync(join(target, '.gitignore'), '!*\n');
    expect(git(target, 'ls-tree', '-r', '--name-only', (await captured()).worktreeCommit)).not.toContain('gitspace-kept');
  });

  it('takes a version tracking an ignored file that is the same here without keeping a copy', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    mkdirSync(join(target, 'cache'));
    writeFileSync(join(target, 'cache/build.bin'), 'cache\n');
    symlinkSync('staged.txt', join(target, 'cache/link'));
    symlinkSync('staged.txt', join(source, 'cache/link'));
    chmodSync(join(source, 'cache/build.bin'), 0o755);
    git(source, 'add', '-f', 'cache');
    const { checkpoint, kept } = await next();
    expect(kept).toEqual([]);
    expect(read(target, 'cache/build.bin')).toBe('cache\n');
    expect(lstatSync(join(target, 'cache/build.bin')).mode & 0o100).toBe(0o100);
    const after = await captured();
    expect([after.indexTree, after.worktreeTree]).toEqual([checkpoint.indexTree, checkpoint.worktreeTree]);
  });

  it('keeps an ignored folder where the version has a file, and an ignored file where it has a folder', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    writeFileSync(join(source, '.gitignore'), 'secret.env\ncache\nout\n');
    git(source, 'add', '.gitignore');
    await next();
    mkdirSync(join(target, 'cache/deep'), { recursive: true });
    writeFileSync(join(target, 'cache/deep/local.bin'), 'local cache\n');
    writeFileSync(join(target, 'out'), 'local out\n');
    rmSync(join(source, 'cache'), { recursive: true });
    writeFileSync(join(source, 'cache'), 'now a file\n');
    mkdirSync(join(source, 'out/deep'), { recursive: true });
    writeFileSync(join(source, 'out/deep/one.txt'), 'now a folder\n');
    git(source, 'add', '-f', 'cache', 'out');
    const { checkpoint, kept } = await next();
    expect(kept).toEqual(expect.arrayContaining([{ path: 'cache', kept: 'cache.gitspace-kept-1' }, { path: 'out', kept: 'out.gitspace-kept-1' }]));
    expect(kept).toHaveLength(2);
    expect(read(target, 'cache')).toBe('now a file\n');
    expect(read(target, 'out/deep/one.txt')).toBe('now a folder\n');
    expect(read(target, 'cache.gitspace-kept-1/deep/local.bin')).toBe('local cache\n');
    expect(read(target, 'out.gitspace-kept-1')).toBe('local out\n');
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
  });

  it('keeps only the ignored files of a folder whose tracked files the version replaces with a file', async () => {
    const { source, target, next, captured } = await twoCheckouts();
    mkdirSync(join(source, 'app/cache'), { recursive: true });
    writeFileSync(join(source, 'app/main.txt'), 'main\n');
    git(source, 'add', 'app');
    await next();
    mkdirSync(join(target, 'app/cache'));
    writeFileSync(join(target, 'app/cache/local.bin'), 'local\n');
    writeFileSync(join(target, 'app/secret.env'), 'local secret\n');
    git(source, 'rm', '-rfq', 'app'); rmSync(join(source, 'app'), { recursive: true, force: true });
    writeFileSync(join(source, 'app'), 'one file\n');
    git(source, 'add', 'app');
    const { checkpoint, kept } = await next();
    expect(kept).toEqual(expect.arrayContaining([{ path: 'app/cache', kept: 'app.gitspace-kept-1/cache' }, { path: 'app/secret.env', kept: 'app.gitspace-kept-1/secret.env' }]));
    expect(kept).toHaveLength(2);
    expect(read(target, 'app')).toBe('one file\n');
    expect(read(target, 'app.gitspace-kept-1/cache/local.bin')).toBe('local\n');
    expect(read(target, 'app.gitspace-kept-1/secret.env')).toBe('local secret\n');
    expect((await captured()).worktreeTree).toBe(checkpoint.worktreeTree);
  });

  it('refuses a version over unsent changes and puts the ignored files it had moved back', async () => {
    const { source, target, next, applied } = await twoCheckouts();
    const base = applied();
    writeFileSync(join(target, 'secret.env'), 'TOKEN=local\n');
    writeFileSync(join(target, 'unstaged.txt'), 'edited here\n');
    git(source, 'add', '-f', 'secret.env');
    writeFileSync(join(source, 'unstaged.txt'), 'edited in the cloud\n');
    await expect(next()).rejects.toThrow('unstaged.txt');
    expect(read(target, 'secret.env')).toBe('TOKEN=local\n');
    expect(existsSync(join(target, 'secret.env.gitspace-kept-1'))).toBe(false);
    expect(read(target, 'unstaged.txt')).toBe('edited here\n');
    expect(git(target, 'write-tree')).toBe(base.indexTree);
  });

  it('refuses, before writing anything, a file over a folder of unsent files and a folder over an unsent file', async () => {
    for (const place of [(target: string) => { mkdirSync(join(target, 'zone')); writeFileSync(join(target, 'zone/new.txt'), 'unsent\n'); }, (target: string) => { writeFileSync(join(target, 'yard'), 'unsent\n'); }]) {
      const { source, target, next } = await twoCheckouts();
      writeFileSync(join(source, 'zone'), 'a file\n');
      mkdirSync(join(source, 'yard')); writeFileSync(join(source, 'yard/one.txt'), 'one\n');
      writeFileSync(join(source, 'portable.txt'), 'cloud portable\n');
      git(source, 'add', 'zone', 'yard');
      place(target);
      await expect(next()).rejects.toThrow('unsent');
      expect(read(target, 'portable.txt')).toBe('portable\n');
      expect(existsSync(join(target, 'zone/new.txt')) || read(target, 'yard') === 'unsent\n').toBe(true);
    }
  });

  it('applies files that are not UTF-8 byte for byte, whatever the person\'s own diff settings', async () => {
    const { source, target, next } = await twoCheckouts();
    git(target, 'config', 'diff.noprefix', 'true');
    const latin = (text: string) => Buffer.from(text, 'latin1');
    writeFileSync(join(source, 'menu.txt'), latin('cr\xe8me one\n'));
    await next();
    expect(readFileSync(join(target, 'menu.txt'))).toEqual(latin('cr\xe8me one\n'));
    writeFileSync(join(source, 'menu.txt'), latin('cr\xe8me two\n'));
    await next();
    expect(readFileSync(join(target, 'menu.txt'))).toEqual(latin('cr\xe8me two\n'));
  });

  it('captures an edit of the same size made in the second the index was written', async () => {
    const { source } = fixture();
    const second = new Date(Date.now() - 60_000);
    second.setMilliseconds(0);
    // Only the change time would give the edit away here, and an edit within that second has none of its own.
    git(source, 'config', 'core.trustctime', 'false');
    writeFileSync(join(source, 'prices.txt'), 'one\n');
    utimesSync(join(source, 'prices.txt'), second, second);
    git(source, 'add', 'prices.txt');
    utimesSync(join(source, '.git/index'), second, second);
    writeFileSync(join(source, 'prices.txt'), 'two\n');
    utimesSync(join(source, 'prices.txt'), second, second);
    const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'second', revision: 1 });
    expect(git(source, 'show', `${checkpoint.worktreeCommit}:prices.txt`)).toBe('two');
    expect(git(source, 'show', `${checkpoint.indexCommit}:prices.txt`)).toBe('one');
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
    redirectArtifacts(remote);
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

  for (const state of ['new', 'changed', 'staged'] as const) it(`sends many ${state} files nobody has committed with as few git processes as one`, async () => {
    const capturing = async (files: number) => {
      const { source } = fixture();
      const write = (text: string) => { for (let file = 0; file < files; file++) writeFileSync(join(source, `:recipe ${file}.txt`), `${text} ${file} of ${files}\n`); };
      if (state !== 'new') { write('last year'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'Recipes'); }
      write('recipe');
      if (state === 'staged') git(source, 'add', '.');
      const processes = spyOn(Bun, 'spawn');
      try {
        const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: source, spaceId: 'many', revision: 1 });
        expect(git(source, 'grep', '-l', '^recipe', checkpoint.worktreeCommit).split('\n')).toHaveLength(files);
        return processes.mock.calls.length;
      } finally { processes.mockRestore(); }
    };
    // What a file holds is read once for good (`pointersIn`): the fixture's own by this first capture, and each capture's are its own.
    await capturing(2);
    expect(await capturing(60)).toBe(await capturing(1));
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
