import { afterEach, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactsRefDivergedError, ArtifactsGitRemote, ArtifactsRepositoryIncompatibleError, verifyArtifactsGitUpload } from '../src/artifacts-git-remote.js';
import { createGitIntermediateCheckpoint, restoreGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { acquireCheckout } from '../../runtime-machine/src/artifactfs.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, env: { ...Bun.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.invalid' } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-upload-')); roots.push(root);
  git(root, 'init', '-b', 'main');
  const remote = join(root, 'remote.git'); git(root, 'init', '--bare', remote);
  git(remote, 'config', 'receive.shallowUpdate', 'true');
  // Artifacts serves any reachable object by id.
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(root, 'config', `url.${remote}.insteadOf`, 'https://artifacts.invalid/repository');
  const scopes: string[] = [];
  const publication = new ArtifactsGitRemote({ credentials: async (_binding, scope) => {
    scopes.push(scope);
    return { remote: 'https://artifacts.invalid/repository', plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  } });
  const checkpointRef = 'refs/gitspace/checkpoints/test';
  const publish = (headCommit: string | null = git(root, 'rev-parse', 'HEAD')) => publication.publishCheckpoint({ repositoryPath: root, binding: { projectId: 'test', repository: 'test' }, checkpointRef, headCommit, remoteHead: null });
  const publishBranch = (commit: string) => publication.publishRef({ repositoryPath: root, binding: { projectId: 'test', repository: 'project-test' }, ref: 'refs/heads/main', commit });
  return { root, remote, checkpointRef, publication, publish, publishBranch, scopes };
}
function rejectPushes(remote: string) {
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
}

it('treats a remote branch already at the commit as published without requesting write access', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'seeded'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'seeded');
  const commit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${commit}:refs/heads/main`);
  rejectPushes(f.remote);
  await f.publishBranch(commit);
  expect(f.scopes).toEqual(['read']);
  expect(git(f.remote, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(`refs/heads/main ${commit}`);
});

it('refuses to move a remote branch that holds different history', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'base'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'base');
  const base = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${base}:refs/heads/main`);
  writeFileSync(join(f.root, 'file'), 'local'); git(f.root, 'commit', '-am', 'local');
  const local = git(f.root, 'rev-parse', 'HEAD');
  const refused = f.publishBranch(local);
  await expect(refused).rejects.toBeInstanceOf(ArtifactsRefDivergedError);
  await expect(refused).rejects.toMatchObject({ ref: 'refs/heads/main', remoteCommit: base, commit: local });
  expect(git(f.remote, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(`refs/heads/main ${base}`);
  expect(f.scopes).toEqual(['read']);
});
it('reuses one repository lease across git operations until the remote refuses it', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'leased'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'leased');
  const commit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, commit);
  const fetch = () => f.publication.fetchCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, commit });
  const redirect = (from: string, to: string) => {
    git(f.root, 'config', '--remove-section', `url.${from}`);
    git(f.root, 'config', `url.${to}.insteadOf`, 'https://artifacts.invalid/repository');
  };
  await f.publish();
  // The write lease also serves the read.
  await fetch();
  expect(f.scopes).toEqual(['write']);
  // Artifacts answers 401 once it no longer accepts the token.
  const refusing = Bun.serve({ port: 0, fetch: () => new Response('revoked', { status: 401 }) });
  const refusal = `http://127.0.0.1:${refusing.port}/repository`;
  try {
    redirect(f.remote, refusal);
    await expect(fetch()).rejects.toThrow('could not read Username');
    expect(f.scopes).toEqual(['write']);
  } finally { await refusing.stop(true); }
  redirect(refusal, f.remote);
  await fetch();
  expect(f.scopes).toEqual(['write', 'read']);
});
it('publishes a blob at the exact decimal 32 MB boundary', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'boundary.bin'), Buffer.alloc(32_000_000));
  git(f.root, 'add', 'boundary.bin'); git(f.root, 'commit', '-m', 'boundary');
  const commit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, commit);
  await f.publishBranch(commit);
  await f.publish();
  expect(git(f.remote, 'cat-file', '-s', `${commit}:boundary.bin`)).toBe('32000000');
  expect(git(f.remote, 'rev-parse', 'refs/heads/main')).toBe(commit);
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(commit);
}, 120_000);

it('rejects current oversized blobs before credentials, preserving every local and published ref', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'base'), 'good');
  git(f.root, 'add', 'base'); git(f.root, 'commit', '-m', 'good checkpoint');
  const good = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${good}:${f.checkpointRef}`);
  const renamed = 'renamed \tcurrent\n.bin';
  writeFileSync(join(f.root, 'original.bin'), Buffer.alloc(32_000_001));
  writeFileSync(join(f.root, 'deleted.bin'), Buffer.alloc(32_000_002, 1));
  git(f.root, 'add', 'original.bin', 'deleted.bin'); git(f.root, 'commit', '-m', 'oversized history');
  const originalOid = git(f.root, 'rev-parse', 'HEAD:original.bin');
  git(f.root, 'mv', 'original.bin', renamed); git(f.root, 'rm', 'deleted.bin');
  git(f.root, 'commit', '-m', 'rename and delete');
  const commit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, commit);
  writeFileSync(join(f.root, 'base'), 'staged');
  git(f.root, 'add', 'base');
  writeFileSync(join(f.root, 'base'), 'unstaged');
  writeFileSync(join(f.root, 'untracked'), 'retained');
  const index = readFileSync(join(f.root, '.git/index'));
  const status = git(f.root, 'status', '--porcelain=v1', '-z');
  const refs = git(f.root, 'show-ref');
  const objects = git(f.root, 'count-objects', '-v');
  const published = git(f.remote, 'show-ref');
  for (const publish of [f.publish, () => f.publishBranch(commit)]) {
    const rejection = publish();
    await expect(rejection).rejects.toBeInstanceOf(ArtifactsRepositoryIncompatibleError);
    try { await rejection; } catch (error) {
      if (!(error instanceof ArtifactsRepositoryIncompatibleError)) throw error;
      expect(error.code).toBe('ARTIFACTS_REPOSITORY_INCOMPATIBLE');
      expect(error.retryable).toBe(false);
      expect(error.issues).toEqual([{ oid: originalOid, path: renamed, size: 32_000_001, location: 'current' }]);
    }
  }
  expect(f.scopes).toEqual([]);
  expect(git(f.remote, 'show-ref')).toBe(published);
  expect(git(f.root, 'show-ref')).toBe(refs);
  expect(git(f.root, 'count-objects', '-v')).toBe(objects);
  expect(git(f.root, 'status', '--porcelain=v1', '-z')).toBe(status);
  expect(readFileSync(join(f.root, '.git/index')).equals(index)).toBe(true);
  expect(readFileSync(join(f.root, 'base'), 'utf8')).toBe('unstaged');
  expect(readFileSync(join(f.root, 'untracked'), 'utf8')).toBe('retained');
}, 120_000);

it('publishes only the immutable checkpoint preflighted before credentials even if its local ref advances', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'good');
  git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'good');
  const good = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, good);
  writeFileSync(join(f.root, 'oversized.bin'), Buffer.alloc(32_000_001));
  git(f.root, 'add', 'oversized.bin'); git(f.root, 'commit', '-m', 'unchecked next checkpoint');
  const unchecked = git(f.root, 'rev-parse', 'HEAD');
  const publication = new ArtifactsGitRemote({ credentials: async () => {
    git(f.root, 'update-ref', f.checkpointRef, unchecked, good);
    return { remote: 'https://artifacts.invalid/repository', plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  } });
  await publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: good, remoteHead: null });
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(good);
  expect(git(f.root, 'rev-parse', f.checkpointRef)).toBe(unchecked);
}, 120_000);

it('anchors a shared canonical checkpoint ref at the newest tip received, never rewinding to an older one', async () => {
  const f = fixture();
  // The cloud advances one canonical ref per workspace for every cache: x1 <- x2 <- x3.
  const canonical = 'refs/gitspace/spaces/space/checkpoints';
  const commit = (content: string) => {
    writeFileSync(join(f.root, 'file'), content); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', content);
    return git(f.root, 'rev-parse', 'HEAD');
  };
  const x1 = commit('x1'), x2 = commit('x2'), x3 = commit('x3');
  git(f.root, 'push', f.remote, `${x3}:${canonical}`);
  const cache = join(f.root, 'cache');
  git(f.root, 'init', '-b', 'main', cache);
  git(cache, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  const fetch = (tip: string) => f.publication.fetchCheckpoint({ repositoryPath: cache, binding: { projectId: 'test', repository: 'test' }, checkpointRef: canonical, commit: tip });
  const anchor = () => git(cache, 'for-each-ref', '--format=%(objectname)', canonical);
  await fetch(x2);
  expect(anchor()).toBe(x2);
  await fetch(x3);
  expect(anchor()).toBe(x3);
  // A long-poll or dispatch snapshot overtaken by this cache's own publication is a no-op.
  await fetch(x1);
  await fetch(x2);
  expect(anchor()).toBe(x3);
  // A replaced canonical history (recreated repository) is followed, not refused forever.
  git(f.root, 'checkout', '--orphan', 'replaced');
  const y1 = commit('y1');
  git(f.root, 'push', '--force', f.remote, `${y1}:${canonical}`);
  await fetch(y1);
  expect(anchor()).toBe(y1);
  expect(git(cache, 'for-each-ref', '--format=%(refname)', 'refs/gitspace/')).toBe(canonical);
});

for (const layer of ['HEAD', 'index', 'tracked', 'portable'] as const) it(`rejects an oversized ${layer} layer even when later layers omit it`, async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'asset.bin'), 'small');
  git(f.root, 'add', 'asset.bin'); git(f.root, 'commit', '-m', 'good');
  const good = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${good}:${f.checkpointRef}`);
  const path = layer === 'portable' ? 'portable.bin' : 'asset.bin';
  writeFileSync(join(f.root, path), Buffer.alloc(32_000_001));
  if (layer === 'HEAD' || layer === 'index') git(f.root, 'add', path);
  if (layer === 'HEAD') {
    git(f.root, 'commit', '-m', 'oversized current HEAD');
    git(f.root, 'rm', path);
  } else if (layer === 'index') rmSync(join(f.root, path));
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'layers', revision: 1, portableUntrackedPaths: layer === 'portable' ? [path] : [] });
  // A later tree cannot sanitize a required middle layer.
  const tip = layer === 'tracked'
    ? git(f.root, 'commit-tree', `${good}^{tree}`, '-p', checkpoint.trackedWorktreeCommit, '-m', 'later omission')
    : checkpoint.worktreeCommit;
  git(f.root, 'update-ref', f.checkpointRef, tip);
  const refs = git(f.root, 'show-ref'), index = readFileSync(join(f.root, '.git/index'));
  const rejected = f.publish(checkpoint.headCommit);
  await expect(rejected).rejects.toMatchObject({ code: 'ARTIFACTS_REPOSITORY_INCOMPATIBLE', issues: expect.arrayContaining([expect.objectContaining({ path, size: 32_000_001, location: 'current' })]) });
  expect(f.scopes).toEqual([]);
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(good);
  expect(git(f.root, 'show-ref')).toBe(refs);
  expect(readFileSync(join(f.root, '.git/index'))).toEqual(index);
}, 120_000);

for (const shallowSource of [false, true]) it(`publishes a bounded historical fallback from a ${shallowSource ? 'shallow' : 'full'} source without changing its graph`, async () => {
  const f = fixture();
  git(f.root, 'commit', '--allow-empty', '-m', 'root');
  const rootCommit = git(f.root, 'rev-parse', 'HEAD');
  writeFileSync(join(f.root, 'old.bin'), Buffer.alloc(32_000_001));
  git(f.root, 'add', 'old.bin'); git(f.root, 'commit', '-m', 'oversized history');
  const oldBlob = git(f.root, 'rev-parse', 'HEAD:old.bin');
  git(f.root, 'rm', 'old.bin'); git(f.root, 'commit', '-m', 'compatible HEAD');
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(f.root, `current-${i}.bin`), Buffer.alloc(17_000_000, i));
    git(f.root, 'add', `current-${i}.bin`);
  }
  git(f.root, 'commit', '-m', 'bounded current tree');
  git(f.root, 'checkout', '-b', 'side');
  writeFileSync(join(f.root, 'side'), 'side'); git(f.root, 'add', 'side'); git(f.root, 'commit', '-m', 'side');
  git(f.root, 'checkout', 'main');
  writeFileSync(join(f.root, 'main'), 'main'); git(f.root, 'add', 'main'); git(f.root, 'commit', '-m', 'main');
  git(f.root, 'merge', '--no-ff', 'side', '-m', 'merge');
  const head = git(f.root, 'rev-parse', 'HEAD');
  if (shallowSource) writeFileSync(join(f.root, '.git/shallow'), `${rootCommit}\n`);
  git(f.root, 'update-ref', f.checkpointRef, head);
  const index = readFileSync(join(f.root, '.git/index')), config = readFileSync(join(f.root, '.git/config'));
  const refs = git(f.root, 'show-ref'), objects = git(f.root, 'count-objects', '-v'), history = git(f.root, 'rev-list', '--parents', head);
  await verifyArtifactsGitUpload(f.root, head, head);
  await f.publish();
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(head);
  expect(git(f.remote, 'rev-list', f.checkpointRef)).toBe(head);
  expect(git(f.remote, 'ls-tree', '-r', head)).toBe(git(f.root, 'ls-tree', '-r', head));
  expect(Bun.spawnSync(['git', 'cat-file', '-e', oldBlob], { cwd: f.remote }).exitCode).not.toBe(0);
  expect(git(f.remote, 'for-each-ref', '--format=%(refname)')).toBe(f.checkpointRef);
  expect(git(f.root, 'show-ref')).toBe(refs);
  expect(git(f.root, 'count-objects', '-v')).toBe(objects);
  expect(git(f.root, 'rev-list', '--parents', head)).toBe(history);
  expect(readFileSync(join(f.root, '.git/index'))).toEqual(index);
  expect(readFileSync(join(f.root, '.git/config'))).toEqual(config);
  expect(existsSync(join(f.root, '.git/shallow'))).toBe(shallowSource);
  if (shallowSource) expect(readFileSync(join(f.root, '.git/shallow'), 'utf8')).toBe(`${rootCommit}\n`);
}, 120_000);

it('acquires the assigned commit even after its checkpoint ref moved on', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'assigned'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'assigned');
  const assigned = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${assigned}:${f.checkpointRef}`);
  // The workspace checkpoints again between the assignment and the machine's fetch.
  writeFileSync(join(f.root, 'file'), 'newer'); git(f.root, 'commit', '-am', 'newer');
  git(f.root, 'push', f.remote, `HEAD:${f.checkpointRef}`);
  const directory = join(f.root, 'moved-ref');
  const acquired = await acquireCheckout({
    name: 'moved-ref', directory, source: { remote: 'https://artifacts.invalid/repository', ref: f.checkpointRef, commit: assigned, layers: [] },
    fixed: true, requiresFiltersOrSubmodules: false, signal: new AbortController().signal, hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}), donor: null,
    host: { root: f.root, ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${f.remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/repository' }) },
  });
  expect(acquired.commit).toBe(assigned);
  expect(readFileSync(join(directory, 'file'), 'utf8')).toBe('assigned');
}, 60_000);

it('checks out a commit carrying gitlinks no .gitmodules declares, leaving them empty', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'tracked'); git(f.root, 'add', 'file');
  // A worktree's commit recorded as a gitlink, as `git add .worktrees/<name>` does, with no `.gitmodules` entry.
  git(f.root, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},.worktrees/stray`);
  git(f.root, 'commit', '-m', 'stray gitlink');
  const commit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, `${commit}:${f.checkpointRef}`);
  const directory = join(f.root, 'stray-gitlink');
  const acquired = await acquireCheckout({
    name: 'stray-gitlink', directory, source: { remote: 'https://artifacts.invalid/repository', ref: f.checkpointRef, commit, layers: [] },
    fixed: true, requiresFiltersOrSubmodules: true, signal: new AbortController().signal, hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}), donor: null,
    host: { root: f.root, ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${f.remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/repository' }) },
  });
  expect(acquired.commit).toBe(commit);
  expect(readFileSync(join(directory, 'file'), 'utf8')).toBe('tracked');
}, 60_000);

it('materializes and restores a shallow checkpoint, preserves full caches, and can deepen through origin', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'old.bin'), Buffer.alloc(32_000_001));
  git(f.root, 'add', 'old.bin'); git(f.root, 'commit', '-m', 'old oversized root');
  const old = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'rm', 'old.bin');
  writeFileSync(join(f.root, 'tracked'), 'HEAD bytes');
  git(f.root, 'add', 'tracked'); git(f.root, 'commit', '-m', 'current');
  writeFileSync(join(f.root, 'tracked'), 'index bytes'); git(f.root, 'add', 'tracked');
  writeFileSync(join(f.root, 'tracked'), 'worktree bytes');
  writeFileSync(join(f.root, 'portable'), 'portable bytes');
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'restore', revision: 1, portableUntrackedPaths: ['portable'] });
  await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, headCommit: checkpoint.headCommit, remoteHead: null });
  const cache = join(f.root, 'cold-cache');
  await acquireCheckout({
    name: 'cold-cache', directory: cache, source: { remote: 'https://artifacts.invalid/repository', ref: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit, layers: [checkpoint.headCommit!, checkpoint.indexCommit, checkpoint.trackedWorktreeCommit] },
    fixed: true, requiresFiltersOrSubmodules: false, signal: new AbortController().signal, hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}), donor: null,
    host: { root: f.root, ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${f.remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/repository' }) },
  });
  await restoreGitIntermediateCheckpoint({ repositoryPath: cache, checkpoint, branch: 'main' });
  expect(git(cache, 'rev-parse', 'HEAD')).toBe(checkpoint.headCommit!);
  expect(git(cache, 'show', ':tracked')).toBe('index bytes');
  expect(readFileSync(join(cache, 'tracked'), 'utf8')).toBe('worktree bytes');
  expect(readFileSync(join(cache, 'portable'), 'utf8')).toBe('portable bytes');
  expect(git(cache, 'rev-list', 'HEAD')).toBe(checkpoint.headCommit!);
  const full = join(f.root, 'full-cache');
  git(f.root, 'clone', '--no-local', f.root, full);
  git(full, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  await f.publication.fetchCheckpoint({ repositoryPath: full, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit });
  expect(git(full, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(git(full, 'rev-parse', 'HEAD^')).toBe(old);
  expect(git(full, 'rev-parse', checkpoint.checkpointRef)).toBe(checkpoint.worktreeCommit);
  // A new local commit on a truly shallow source retains its older boundary.
  git(cache, 'commit', '-m', 'new work after cold restore');
  git(cache, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  const next = await createGitIntermediateCheckpoint({ repositoryPath: cache, spaceId: 'restore', revision: 2, portableUntrackedPaths: ['portable'] });
  const boundary = readFileSync(join(cache, '.git/shallow'));
  await f.publication.publishCheckpoint({ repositoryPath: cache, binding: { projectId: 'test', repository: 'test' }, checkpointRef: next.checkpointRef, headCommit: next.headCommit, remoteHead: checkpoint.headCommit });
  expect(readFileSync(join(cache, '.git/shallow'))).toEqual(boundary);
  expect(git(f.remote, 'rev-parse', `${next.headCommit}^`)).toBe(checkpoint.headCommit!);
  await f.publication.fetchCheckpoint({ repositoryPath: full, binding: { projectId: 'test', repository: 'test' }, checkpointRef: next.checkpointRef, commit: next.worktreeCommit });
  expect(git(full, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(git(full, 'rev-parse', `${next.headCommit}^^`)).toBe(old);
  git(cache, 'remote', 'set-url', 'origin', f.root);
  git(cache, 'fetch', '--unshallow', 'origin');
  expect(git(cache, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(git(cache, 'rev-parse', 'HEAD^^')).toBe(old);
  expect(git(cache, 'show', ':tracked')).toBe('index bytes');
  expect(readFileSync(join(cache, 'tracked'), 'utf8')).toBe('worktree bytes');
}, 120_000);

it('publishes and restores a genuinely unborn snapshot with no shallow boundary', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'staged'), 'index');
  git(f.root, 'add', 'staged');
  writeFileSync(join(f.root, 'staged'), 'worktree');
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'unborn', revision: 1, portableUntrackedPaths: [] });
  await verifyArtifactsGitUpload(f.root, checkpoint.worktreeCommit, null);
  await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, headCommit: null, remoteHead: null });
  const cache = join(f.root, 'cache'); git(f.root, 'init', '-b', 'main', cache);
  git(cache, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  await f.publication.fetchCheckpoint({ repositoryPath: cache, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef });
  await restoreGitIntermediateCheckpoint({ repositoryPath: cache, checkpoint, branch: 'main' });
  expect(git(cache, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'], { cwd: cache }).exitCode).not.toBe(0);
  expect(git(cache, 'show', ':staged')).toBe('index');
  expect(readFileSync(join(cache, 'staged'), 'utf8')).toBe('worktree');
});

it('materializes a checkpoint whose repository lost older history without recording a shallow boundary', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'tracked'), 'older bytes'); git(f.root, 'add', 'tracked'); git(f.root, 'commit', '-m', 'older');
  const older = git(f.root, 'rev-parse', 'HEAD');
  writeFileSync(join(f.root, 'tracked'), 'HEAD bytes'); git(f.root, 'commit', '-am', 'current');
  writeFileSync(join(f.root, 'tracked'), 'worktree bytes');
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'gap', revision: 1, portableUntrackedPaths: [] });
  git(f.root, 'push', f.remote, `${checkpoint.worktreeCommit}:${checkpoint.checkpointRef}`);
  // As in Artifacts on 2026-10-20: the commit before HEAD is gone and nothing records the repository as shallow.
  rmSync(join(f.remote, 'objects', older.slice(0, 2), older.slice(2)));
  expect(existsSync(join(f.remote, 'shallow'))).toBe(false);
  const cache = join(f.root, 'gap-cache');
  await acquireCheckout({
    name: 'gap-cache', directory: cache, source: { remote: 'https://artifacts.invalid/repository', ref: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit, layers: [checkpoint.headCommit!, checkpoint.indexCommit, checkpoint.trackedWorktreeCommit] },
    fixed: true, requiresFiltersOrSubmodules: false, signal: new AbortController().signal, hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}), donor: null,
    host: { root: f.root, ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${f.remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/repository' }) },
  });
  await restoreGitIntermediateCheckpoint({ repositoryPath: cache, checkpoint, branch: 'main' });
  expect(git(cache, 'rev-parse', 'HEAD')).toBe(checkpoint.headCommit!);
  expect(readFileSync(join(cache, 'tracked'), 'utf8')).toBe('worktree bytes');
});

it('rejects an oversized unborn index hidden by a worktree deletion before credentials', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'large.bin'), Buffer.alloc(32_000_001));
  git(f.root, 'add', 'large.bin'); rmSync(join(f.root, 'large.bin'));
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'unborn-large', revision: 1, portableUntrackedPaths: [] });
  const rejected = f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, headCommit: null, remoteHead: null });
  await expect(rejected).rejects.toMatchObject({ code: 'ARTIFACTS_REPOSITORY_INCOMPATIBLE', issues: expect.arrayContaining([expect.objectContaining({ path: 'large.bin', location: 'current' })]) });
  expect(f.scopes).toEqual([]);
  expect(git(f.root, 'cat-file', '-s', ':large.bin')).toBe('32000001');
}, 120_000);

it('does not let a source shallow marker conceal required snapshot layers', async () => {
  const f = fixture();
  git(f.root, 'commit', '--allow-empty', '-m', 'HEAD');
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'required', revision: 1, portableUntrackedPaths: [] });
  writeFileSync(join(f.root, '.git/shallow'), `${checkpoint.worktreeCommit}\n`);
  rmSync(join(f.root, '.git/objects', checkpoint.indexCommit.slice(0, 2), checkpoint.indexCommit.slice(2)));
  const rejected = f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, headCommit: checkpoint.headCommit, remoteHead: null });
  await expect(rejected).rejects.toThrow();
  expect(readFileSync(join(f.root, '.git/shallow'), 'utf8')).toBe(`${checkpoint.worktreeCommit}\n`);
});

it('sends only the changed file of many nobody has committed, and leaves the history in the remote whole', async () => {
  const f = fixture();
  // Each push stays a pack of its own, so an object sent twice counts twice; without deltas, no pack is given a base it was not sent.
  git(f.remote, 'config', 'receive.unpackLimit', '1');
  git(f.root, 'config', 'pack.window', '0');
  git(f.root, 'config', 'core.excludesFile', join(f.root, '.git/ignored')); writeFileSync(join(f.root, '.git/ignored'), 'remote.git\n');
  for (const text of ['bread', 'buns', 'cake']) { writeFileSync(join(f.root, 'menu.txt'), text); git(f.root, 'add', 'menu.txt'); git(f.root, 'commit', '-m', text); }
  const headCommit = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'push', f.remote, 'HEAD:refs/heads/main');
  mkdirSync(join(f.root, 'recipes'));
  for (let file = 0; file < 200; file++) writeFileSync(join(f.root, 'recipes', `${file}.txt`), `Recipe ${file}\n`);
  let packed = 0;
  const save = async (revision: number) => {
    const before = packed;
    const { worktreeCommit } = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'recipes', revision, checkpointRef: f.checkpointRef });
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: git(f.root, 'rev-parse', 'HEAD'), remoteHead: headCommit });
    expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(worktreeCommit);
    packed = Number(/^in-pack: (\d+)$/mu.exec(git(f.remote, 'count-objects', '-v'))?.[1]);
    return packed - before;
  };
  expect(await save(1)).toBeGreaterThan(200);
  writeFileSync(join(f.root, 'recipes', '7.txt'), 'Recipe 7, with more butter\n');
  // The file, its folder, the root folder and the snapshot's three commits.
  expect(await save(2)).toBe(6);
  expect(git(f.remote, 'show', `${f.checkpointRef}:recipes/7.txt`)).toBe('Recipe 7, with more butter');
  // A rewritten branch: the commit itself and the snapshot's three, whose trees the snapshot before has.
  git(f.root, 'commit', '--amend', '-m', 'cake with cherries');
  expect(await save(3)).toBe(4);
  expect(git(f.remote, 'log', '--format=%s', `${f.checkpointRef}~3`)).toBe('cake with cherries\nbuns\nbread');
  expect(git(f.remote, 'rev-list', '--count', 'refs/heads/main')).toBe('3');
  expect(git(f.remote, 'rev-parse', '--is-shallow-repository')).toBe('false');
  git(f.remote, 'fsck', '--connectivity-only');
});

it('sends a push Artifacts refuses for its deltas again as whole objects, and retries no other refusal', async () => {
  const f = fixture();
  const bin = join(f.root, 'shim'); mkdirSync(bin);
  const attempts = join(f.root, 'attempts');
  const realGit = Bun.which('git')!;
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    // How Artifacts' receive-pack refuses a pack of deltas: HTTP 500 (djmc, 2026-10-19), a delta whose base it says it
    // lacks (inkibra-cell-executor-sandbox-spike, 2026-10-28), or an offset delta whose base it cannot find in the same
    // pack (tonetempo-challenges-and-streaks, 2026-10-27). The same objects sent whole pass.
    const refusals = [
      "echo 'error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500' >&2; echo 'send-pack: unexpected disconnect while reading sideband packet' >&2",
      "echo 'error: remote unpack failed: receive-pack delta base is missing' >&2; echo ' ! [remote rejected] HEAD -> refs/gitspace/snapshot (receive-pack delta base is missing)' >&2",
      "echo 'error: remote unpack failed: OFS_DELTA base not found' >&2; echo ' ! [remote rejected] HEAD -> refs/gitspace/snapshot (OFS_DELTA base not found)' >&2",
    ];
    for (const [index, refusal] of refusals.entries()) {
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" push "*) echo "$*" >> '${attempts}'
    case " $* " in *" pack.window=0 "*) ;; *) ${refusal}; exit 1 ;; esac ;;
esac
exec '${realGit}' "$@"
`);
      chmodSync(join(bin, 'git'), 0o755);
      rmSync(attempts, { force: true });
      writeFileSync(join(f.root, 'file'), `content ${index}`);
      git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', `content ${index}`);
      git(f.root, 'update-ref', f.checkpointRef, 'HEAD');
      await f.publish();
      expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(git(f.root, 'rev-parse', 'HEAD'));
      const pushes = readFileSync(attempts, 'utf8').trim().split('\n');
      expect(pushes).toHaveLength(2);
      expect(pushes[1]).toContain('--no-thin');
    }

    // The remote refusing the update is not Artifacts failing on deltas: it is reported, not retried.
    rmSync(attempts);
    rejectPushes(f.remote);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" push "*) echo "$*" >> '${attempts}' ;; esac\nexec '${realGit}' "$@"\n`);
    writeFileSync(join(f.root, 'file'), 'changed'); git(f.root, 'commit', '-am', 'changed');
    git(f.root, 'update-ref', f.checkpointRef, 'HEAD');
    await expect(f.publish()).rejects.toThrow('pre-receive hook declined');
    expect(readFileSync(attempts, 'utf8').trim().split('\n')).toHaveLength(1);
  } finally { process.env.PATH = path; }
});

// How Artifacts words a too-large refusal: its error code (2026-10-31), or only the sizes in its status (2026-11-16).
it.each([
  ['its error code', 'unpack artifacts_git_receive_pack_request_too_large: push carries $count commits, limit is 3'],
  ['the sizes', 'push is $count.0 MiB, limit is 3.0 MiB'],
])('sends a checkpoint push Artifacts refuses as too large (by %s) in smaller steps, keeping its history and no staging ref', async (_wording, refusal) => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'base'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'base');
  const base = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, base);
  await f.publish();
  // Artifacts takes at most 64 MiB a push; this remote takes at most 3 new commits, and says so the same way.
  const log = join(f.root, 'received');
  const hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  case "$new" in 0000000000000000000000000000000000000000) continue ;; esac
  count=$(git rev-list --count "$new" --not --all)
  echo "$ref $count" >> '${log}'
  if [ "$count" -gt 3 ]; then echo "${refusal}" >&2; exit 1; fi
done
`);
  chmodSync(hook, 0o755);
  // A workspace merging a long-lived branch: many new commits descending from the HEAD the remote holds.
  for (let index = 0; index < 20; index++) { writeFileSync(join(f.root, 'file'), `content ${index}`); git(f.root, 'commit', '-am', `commit ${index}`); }
  const head = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, head);
  await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: head, remoteHead: base });
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(head);
  expect(git(f.remote, 'rev-list', '--count', f.checkpointRef, '--not', base)).toBe('20');
  expect(git(f.remote, 'for-each-ref', 'refs/gitspace/staging/')).toBe('');
  // All 20, then 5, were refused; 2 a push fit, and the checkpoint itself then carried nothing new.
  const received = readFileSync(log, 'utf8').trim().split('\n').map(line => Number(line.split(' ')[1]));
  expect(received).toEqual([20, 5, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 0]);
});

it('keeps a rebased and an amended branch linked to the base it left', async () => {
  const f = fixture();
  const commit = (name: string, content: string, message = name) => { writeFileSync(join(f.root, name), content); git(f.root, 'add', name); git(f.root, 'commit', '-m', message); return git(f.root, 'rev-parse', 'HEAD'); };
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  const base = commit('menu', 'rye');
  await publish(base, null);
  git(f.root, 'checkout', '-b', 'prices');
  commit('prices', '480');
  const before = commit('hours', '9 to 5');
  await publish(before, base);
  git(f.root, 'checkout', 'main');
  const moved = commit('menu', 'rye and spelt');
  git(f.root, 'checkout', 'prices'); git(f.root, 'rebase', 'main');
  const rebased = git(f.root, 'rev-parse', 'HEAD');
  await publish(rebased, before);
  expect(git(f.remote, 'merge-base', f.checkpointRef, moved)).toBe(moved);
  expect(git(f.remote, 'rev-list', '--count', f.checkpointRef, '--not', base)).toBe('3');
  git(f.root, 'commit', '--amend', '-m', 'opening hours');
  const amended = git(f.root, 'rev-parse', 'HEAD');
  await publish(amended, rebased);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef, '--not', base).split('\n')).toEqual(['opening hours', 'prices', 'menu']);
  // A dropped connection never costs the history: the push fails, and the next one sends it whole.
  git(f.root, 'commit', '--amend', '-m', 'hours');
  rejectPushes(f.remote);
  await expect(publish(git(f.root, 'rev-parse', 'HEAD'), amended)).rejects.toThrow();
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(amended);
});

it('sends a rewritten branch whole that got two new commits between two saves', async () => {
  const f = fixture();
  const commit = (name: string, content = name) => { writeFileSync(join(f.root, name), content); git(f.root, 'add', name); git(f.root, 'commit', '-m', name); return git(f.root, 'rev-parse', 'HEAD'); };
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  const base = commit('menu');
  await publish(base, null);
  git(f.root, 'checkout', '-b', 'prices');
  const before = commit('prices');
  await publish(before, base);
  git(f.root, 'checkout', 'main'); commit('menu', 'rye and spelt');
  git(f.root, 'checkout', 'prices'); git(f.root, 'rebase', 'main');
  commit('hours');
  await publish(commit('holidays'), before);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef).split('\n')).toEqual(['holidays', 'hours', 'prices', 'menu', 'menu']);
  git(f.remote, 'fsck', '--connectivity-only');
});

it('links a branch again that an earlier release cut off, once it is amended or rebased', async () => {
  const f = fixture();
  const commit = (name: string) => { writeFileSync(join(f.root, name), name); git(f.root, 'add', name); git(f.root, 'commit', '-m', name); return git(f.root, 'rev-parse', 'HEAD'); };
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  const base = commit('menu');
  await f.publishBranch(base);
  commit('prices');
  const cut = commit('hours');
  await publish(cut, null);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef)).toBe('hours');
  git(f.root, 'commit', '--amend', '-m', 'opening hours');
  await publish(git(f.root, 'rev-parse', 'HEAD'), cut);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef).split('\n')).toEqual(['opening hours', 'prices', 'menu']);
});

it('sends the head alone where the lost history holds a file Artifacts cannot store', async () => {
  const f = fixture();
  const commit = (name: string, content: string | Buffer) => { writeFileSync(join(f.root, name), content); git(f.root, 'add', name); git(f.root, 'commit', '-m', name); return git(f.root, 'rev-parse', 'HEAD'); };
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  await f.publishBranch(commit('menu', 'rye'));
  commit('film', Buffer.alloc(32_000_001));
  git(f.root, 'rm', 'film'); git(f.root, 'commit', '-m', 'no film');
  const cut = commit('hours', '9 to 5');
  await publish(cut, null);
  git(f.root, 'commit', '--amend', '-m', 'opening hours');
  await publish(git(f.root, 'rev-parse', 'HEAD'), cut);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef)).toBe('opening hours');
});

it('throws a rewritten head\'s failure in unknown words once, and sends the head alone when it fails again', async () => {
  const f = fixture();
  const commit = (name: string) => { writeFileSync(join(f.root, name), name); git(f.root, 'add', name); git(f.root, 'commit', '-m', name); return git(f.root, 'rev-parse', 'HEAD'); };
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  commit('menu'); const first = commit('hours');
  await publish(first, null);
  const hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do [ "$(git rev-list --count "$new")" -le 1 ] || exit 1; done\n'); chmodSync(hook, 0o755);
  git(f.root, 'commit', '--amend', '-m', 'opening hours');
  const amended = git(f.root, 'rev-parse', 'HEAD');
  await expect(publish(amended, first)).rejects.toThrow();
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(first);
  await publish(amended, first);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef)).toBe('opening hours');
});

it('sends the head alone where linking it again would take more than a thousand commits', async () => {
  const f = fixture();
  const chain = Array.from({ length: 1_002 }, (_, index) => `commit refs/heads/main\ncommitter test <test@test.invalid> ${index + 1} +0000\ndata ${String(index).length}\n${index}\nM 100644 inline count\ndata ${String(index).length}\n${index}\n`).join('');
  const imported = Bun.spawnSync(['git', 'fast-import', '--quiet'], { cwd: f.root, stdin: Buffer.from(chain) });
  if (imported.exitCode !== 0) throw new Error(imported.stderr.toString());
  git(f.root, 'reset', '--hard', 'main');
  const publish = async (headCommit: string, remoteHead: string | null) => {
    git(f.root, 'update-ref', f.checkpointRef, headCommit);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit, remoteHead });
  };
  const cut = git(f.root, 'rev-parse', 'HEAD');
  await publish(cut, null);
  git(f.root, 'commit', '--amend', '-m', 'amended');
  await publish(git(f.root, 'rev-parse', 'HEAD'), cut);
  expect(git(f.remote, 'log', '--format=%s', f.checkpointRef)).toBe('amended');
});

it('sends a merge Artifacts refuses as too large in steps that split the merged branch\'s history too', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'base'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'base');
  const base = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, base);
  await f.publish();
  const hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  case "$new" in 0000000000000000000000000000000000000000) continue ;; esac
  count=$(git rev-list --count "$new" --not --all)
  if [ "$count" -gt 3 ]; then echo "unpack artifacts_git_receive_pack_request_too_large: push carries $count commits, limit is 3" >&2; exit 1; fi
done
`);
  chmodSync(hook, 0o755);
  // The workspace merges main, which gained 12 commits (QA screenshots, on Workers port); its own branch has 3.
  const branch = git(f.root, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(f.root, 'checkout', '-qb', 'main-line');
  for (let index = 0; index < 12; index++) { writeFileSync(join(f.root, `shot-${index}`), `${index}`); git(f.root, 'add', '-A'); git(f.root, 'commit', '-qm', `shot ${index}`); }
  git(f.root, 'checkout', '-q', branch);
  for (let index = 0; index < 3; index++) { writeFileSync(join(f.root, 'file'), `port ${index}`); git(f.root, 'commit', '-qam', `port ${index}`); }
  git(f.root, 'merge', '-q', '--no-edit', 'main-line');
  const head = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, head);
  await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: head, remoteHead: base });
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(head);
  expect(git(f.remote, 'rev-list', '--count', f.checkpointRef, '--not', base)).toBe('16');
  expect(git(f.remote, 'for-each-ref', 'refs/gitspace/staging/')).toBe('');
});

it('deletes the staging refs cut-short publications left when it pushes in steps, and keeps those of one still running', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'base'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'base');
  const base = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, base);
  await f.publish();
  const running = `refs/gitspace/staging/${Date.now()}-running/0`;
  const cutShort = `refs/gitspace/staging/${Date.now() - 2 * 60 * 60_000}-cut-short/0`;
  git(f.root, 'push', '-q', f.remote, `${base}:${running}`, `${base}:${cutShort}`, `${base}:refs/gitspace/staging/untimed/0`);
  const hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  case "$new" in 0000000000000000000000000000000000000000) continue ;; esac
  count=$(git rev-list --count "$new" --not --all)
  if [ "$count" -gt 3 ]; then echo "unpack artifacts_git_receive_pack_request_too_large: push carries $count commits, limit is 3" >&2; exit 1; fi
done
`);
  chmodSync(hook, 0o755);
  for (let index = 0; index < 6; index++) { writeFileSync(join(f.root, 'file'), `content ${index}`); git(f.root, 'commit', '-qam', `commit ${index}`); }
  const head = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'update-ref', f.checkpointRef, head);
  await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: head, remoteHead: base });
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(head);
  expect(git(f.remote, 'for-each-ref', '--format=%(refname)', 'refs/gitspace/staging/')).toBe(running);
});

it('sends a single commit too large for one push as its blobs first, then the commit, leaving no staging ref', async () => {
  const f = fixture();
  // A repository's base-branch tip copied in as one commit: 134.1 MiB in one push against Artifacts' 64 MiB.
  for (let index = 0; index < 10; index++) writeFileSync(join(f.root, `file-${index}`), `content ${index}`);
  git(f.root, 'add', ...Array.from({ length: 10 }, (_, index) => `file-${index}`)); git(f.root, 'commit', '-qm', 'tip');
  const tip = git(f.root, 'rev-parse', 'HEAD');
  // This remote takes at most 3 blobs a push, counted in the pack it received, and says so the way Artifacts does.
  git(f.remote, 'config', 'receive.unpackLimit', '1');
  const log = join(f.root, 'received');
  const hook = join(f.remote, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
count=$(for index in "$GIT_QUARANTINE_PATH"/pack/*.idx; do [ -f "$index" ] && git verify-pack -v "$index"; done | grep -c ' blob ')
echo "$count" >> '${log}'
if [ "$count" -gt 3 ]; then echo "unpack artifacts_git_receive_pack_request_too_large: push carries $count blobs, limit is 3" >&2; exit 1; fi
`);
  chmodSync(hook, 0o755);
  await f.publishBranch(tip);
  expect(git(f.remote, 'rev-parse', 'refs/heads/main')).toBe(tip);
  expect(git(f.remote, 'ls-tree', '-r', '--name-only', 'refs/heads/main').split('\n')).toHaveLength(10);
  expect(git(f.remote, 'for-each-ref', 'refs/gitspace/staging/')).toBe('');
  // The whole commit and then all 10 blobs were refused, halves until 3 fit, and the commit itself carried none.
  const received = readFileSync(log, 'utf8').trim().split('\n').map(Number);
  expect(received.at(-1)).toBe(0);
  expect(received.filter(count => count > 0 && count <= 3).reduce((sum, count) => sum + count, 0)).toBe(10);
});

it('sends history below the remote\'s unadvertised shallow boundary when a push merging it is refused', async () => {
  const f = fixture();
  // The boundary discovery fetches from a scratch repository, which needs the remote's address rewrite too.
  const config = join(f.root, 'gitconfig');
  writeFileSync(config, `[url "${f.remote}"]\n\tinsteadOf = https://artifacts.invalid/repository\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    writeFileSync(join(f.root, 'file'), 'a'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'A');
    const a = git(f.root, 'rev-parse', 'HEAD');
    writeFileSync(join(f.root, 'file'), 'b'); git(f.root, 'commit', '-am', 'B');
    const b = git(f.root, 'rev-parse', 'HEAD');
    // The remote holds B without its parent, seeded from a depth-1 copy as a machine seed is.
    const seed = join(f.root, 'seed.git');
    git(f.root, 'clone', '--quiet', '--bare', '--depth', '1', `file://${f.root}`, seed);
    git(seed, 'push', '--quiet', f.remote, `${b}:refs/heads/main`);
    // Merging A back in, as a merge of develop brought back a commit the remote held only as a boundary's parent.
    const merge = git(f.root, 'commit-tree', '-p', b, '-p', a, '-m', 'merge', `${b}^{tree}`);
    git(f.root, 'update-ref', f.checkpointRef, merge);
    await f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: merge, remoteHead: b });
    expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(merge);
    expect(git(f.remote, 'cat-file', '-t', a)).toBe('commit');
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

it('publishes over a checkpoint the remote holds when the new one reaches the tip a project was copied in from', async () => {
  const f = fixture();
  // The origin: the tip X and its parent P. The project repository holds X alone, copied in from the tip.
  const origin = join(f.root, 'origin');
  git(f.root, 'init', '--quiet', '-b', 'main', origin);
  writeFileSync(join(origin, 'file'), 'p'); git(origin, 'add', 'file'); git(origin, 'commit', '--quiet', '-m', 'P');
  writeFileSync(join(origin, 'file'), 'x'); git(origin, 'commit', '--quiet', '-am', 'X');
  const x = git(origin, 'rev-parse', 'HEAD');
  const seed = join(f.root, 'seed.git');
  git(f.root, 'clone', '--quiet', '--bare', '--depth', '1', `file://${origin}`, seed);
  git(seed, 'push', '--quiet', f.remote, `${x}:refs/heads/main`);
  // A checkout shallow at X whose earlier checkpoint on X the remote holds, then HEAD on history of its own.
  const checkout = join(f.root, 'checkout');
  git(f.root, 'clone', '--quiet', '--depth', '1', '--branch', 'main', `file://${f.remote}`, checkout);
  git(checkout, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  const earlier = git(checkout, 'commit-tree', '-p', x, '-m', 'earlier checkpoint', `${x}^{tree}`);
  git(checkout, 'push', '--quiet', f.remote, `${earlier}:${f.checkpointRef}`);
  git(checkout, 'checkout', '--quiet', '--orphan', 'own');
  writeFileSync(join(checkout, 'file'), 'o'); git(checkout, 'add', 'file'); git(checkout, 'commit', '--quiet', '-m', 'O');
  const head = git(checkout, 'rev-parse', 'HEAD');
  const checkpoint = git(checkout, 'commit-tree', '-p', earlier, '-p', head, '-m', 'checkpoint', `${head}^{tree}`);
  git(checkout, 'update-ref', f.checkpointRef, checkpoint);
  await withStrictGit(f.root, () => f.publication.publishCheckpoint({ repositoryPath: checkout, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: head, remoteHead: null }));
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(checkpoint);
});

/** Runs `run` with a git whose push fails when its fast-forward check cannot read a commit, as git 2.50 and later do;
 * the git installed here may only print the error. */
async function withStrictGit(root: string, run: () => Promise<void>): Promise<void> {
  const real = Bun.which('git');
  if (real === null) throw new Error('git is not installed');
  const bin = join(root, 'shim'); mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" push "*) '${real}' "$@" 2> "$0.err"; status=$?; cat "$0.err" >&2; if grep -q 'Could not read' "$0.err"; then exit 1; fi; exit $status ;; esac
exec '${real}' "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try { await run(); } finally { process.env.PATH = path; }
}

/** A checkout with five shallow boundaries, as depth-1 fetches of branches merged into it leave. `merged` is HEAD with
 * all five merged; `head` is a later commit on the merge before it, so `merged` is not its ancestor. `publish` publishes
 * a checkpoint on a HEAD. */
function severalBoundaries(f: { root: string; remote: string; checkpointRef: string; publication: ArtifactsGitRemote }) {
  const origin = join(f.root, 'origin');
  git(f.root, 'init', '--quiet', '-b', 'main', origin);
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const checkout = join(f.root, 'checkout');
  git(f.root, 'init', '--quiet', '-b', 'main', checkout);
  git(checkout, 'config', `url.${f.remote}.insteadOf`, 'https://artifacts.invalid/repository');
  const boundaries: string[] = [], merges: string[] = [];
  for (let index = 0; index < 5; index++) {
    git(origin, 'checkout', '--quiet', '--orphan', `branch-${index}`);
    if (index) git(origin, 'rm', '-rfq', '.');
    for (const age of ['old', 'new']) { writeFileSync(join(origin, `file-${index}`), age); git(origin, 'add', '-A'); git(origin, 'commit', '--quiet', '-m', `${age} ${index}`); }
    const tip = git(origin, 'rev-parse', 'HEAD');
    boundaries.push(tip);
    git(checkout, 'fetch', '--quiet', '--depth', '1', `file://${origin}`, tip);
    if (index) git(checkout, 'merge', '--quiet', '--allow-unrelated-histories', '--no-edit', tip);
    else git(checkout, 'reset', '--quiet', '--hard', tip);
    merges.push(git(checkout, 'rev-parse', 'HEAD'));
  }
  expect(readFileSync(join(checkout, '.git/shallow'), 'utf8').trim().split('\n').sort()).toEqual([...boundaries].sort());
  const [before = '', merged = ''] = merges.slice(-2);
  git(checkout, 'checkout', '--quiet', '-b', 'later', before);
  writeFileSync(join(checkout, 'later'), 'later'); git(checkout, 'add', 'later'); git(checkout, 'commit', '--quiet', '-m', 'later');
  const publish = async (head: string, remoteHead: string | null) => {
    const commit = git(checkout, 'commit-tree', '-p', head, '-m', 'checkpoint', `${head}^{tree}`);
    git(checkout, 'update-ref', f.checkpointRef, commit);
    await withStrictGit(f.root, () => f.publication.publishCheckpoint({ repositoryPath: checkout, binding: { projectId: 'test', repository: 'test' }, checkpointRef: f.checkpointRef, headCommit: head, remoteHead }));
    return commit;
  };
  return { checkout, boundaries, merged, head: git(checkout, 'rev-parse', 'HEAD'), publish };
}

it('publishes over an earlier checkpoint from a checkout with several shallow boundaries, none a remote tip', async () => {
  const f = fixture();
  const { checkout, boundaries, merged, head, publish } = severalBoundaries(f);
  await publish(merged, null);
  const advertised = git(checkout, 'ls-remote', f.remote);
  for (const boundary of boundaries) expect(advertised).not.toContain(boundary);
  const shallow = readFileSync(join(checkout, '.git/shallow'), 'utf8');
  const commit = await publish(head, merged);
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(commit);
  expect(git(f.remote, 'rev-list', f.checkpointRef).split('\n')).toEqual([commit, head]);
  expect(git(f.remote, 'ls-tree', '-r', f.checkpointRef)).toBe(git(checkout, 'ls-tree', '-r', head));
  expect(readFileSync(join(checkout, '.git/shallow'), 'utf8')).toBe(shallow);
});

it.each([
  ['deltas', 'receive-pack delta base is missing'],
  ['size', 'unpack artifacts_git_receive_pack_request_too_large: push carries 2 commits, limit is 1'],
])('keeps the checkout\'s boundaries when Artifacts refuses the checkpoint for its %s', async (_cause, refusal) => {
  const f = fixture();
  const { merged, head, publish } = severalBoundaries(f);
  await publish(merged, null);
  // Refuses the next push, as Artifacts would, and takes those the refusal leads to.
  const refused = join(f.root, 'refused');
  writeFileSync(join(f.remote, 'hooks/pre-receive'), `#!/bin/sh\nif [ ! -e '${refused}' ]; then touch '${refused}'; echo '${refusal}' >&2; exit 1; fi\n`);
  chmodSync(join(f.remote, 'hooks/pre-receive'), 0o755);
  const commit = await publish(head, merged);
  expect(existsSync(refused)).toBe(true);
  expect(git(f.remote, 'rev-parse', f.checkpointRef)).toBe(commit);
});

it('publishes and advances a branch from a checkout with several shallow boundaries', async () => {
  const f = fixture();
  const { checkout, merged, publish } = severalBoundaries(f);
  await publish(merged, null);
  const binding = { projectId: 'test', repository: 'test' }, ref = 'refs/heads/main';
  git(checkout, 'checkout', '--quiet', merged);
  writeFileSync(join(checkout, 'next'), 'next'); git(checkout, 'add', 'next'); git(checkout, 'commit', '--quiet', '-m', 'next');
  const next = git(checkout, 'rev-parse', 'HEAD');
  await withStrictGit(f.root, () => f.publication.publishRef({ repositoryPath: checkout, binding, ref, commit: merged }));
  await withStrictGit(f.root, () => f.publication.advanceRef({ repositoryPath: checkout, binding, ref, from: merged, commit: next }));
  expect(git(f.remote, 'rev-parse', ref)).toBe(next);
});

it('does not let shallow markers on several snapshot layers conceal a layer the remote lacks', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'file'), 'head'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'HEAD');
  const checkpoint = await createGitIntermediateCheckpoint({ repositoryPath: f.root, spaceId: 'layers', revision: 1, portableUntrackedPaths: [] });
  // The marker on the worktree layer hides the one on the layer below it, which hides the missing index layer.
  writeFileSync(join(f.root, '.git/shallow'), `${checkpoint.worktreeCommit}\n${checkpoint.trackedWorktreeCommit}\n`);
  rmSync(join(f.root, '.git/objects', checkpoint.indexCommit.slice(0, 2), checkpoint.indexCommit.slice(2)));
  await expect(f.publication.publishCheckpoint({ repositoryPath: f.root, binding: { projectId: 'test', repository: 'test' }, checkpointRef: checkpoint.checkpointRef, headCommit: checkpoint.headCommit, remoteHead: null })).rejects.toThrow();
  expect(git(f.remote, 'for-each-ref')).toBe('');
});

/** A stand-in for Artifacts over HTTPS (git's own smart HTTP behind a self-signed certificate) whose write tokens each
 * allow `pushesPerToken` pushes and are then refused as Artifacts refuses an expired one. Each lease the remote's
 * client asks for (`lease`) gets a new token valid for `ttlMs`. */
async function expiringTokenRemote(pushesPerToken: number, ttlMs = 3_600_000) {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lease-')); roots.push(root);
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  const generated = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (generated.exitCode !== 0) throw new Error(generated.stderr.toString());
  const served = join(root, 'served');
  mkdirSync(served);
  const repository = join(served, 'project.git');
  git(served, 'init', '--quiet', '--bare', repository);
  git(repository, 'config', 'receive.shallowUpdate', 'true');
  const pushes = new Map<string, number>();
  const refused = new Response('Invalid or expired token', { status: 403 });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { key: Bun.file(key), cert: Bun.file(cert) }, async fetch(request) {
    const url = new URL(request.url);
    const token = request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? '';
    const used = pushes.get(token);
    if (used === undefined) return refused.clone();
    // A push begins by asking for the receive-pack advertisement.
    if (url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-receive-pack') {
      if (used >= pushesPerToken) return refused.clone();
      pushes.set(token, used + 1);
    }
    const backend = Bun.spawn(['git', 'http-backend'], {
      env: {
        PATH: Bun.env.PATH ?? '', GIT_PROJECT_ROOT: served, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'machine', REMOTE_ADDR: '127.0.0.1',
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get('content-type') ?? '', HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '', GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
      },
      stdin: new Blob([await request.arrayBuffer()]), stdout: 'pipe', stderr: 'ignore',
    });
    const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
    await backend.exited;
    // CGI: headers, a blank line, the body.
    const split = output.indexOf('\r\n\r\n');
    const headers = new Headers();
    let status = 200;
    for (const line of output.subarray(0, split).toString().split('\r\n')) {
      const [name = '', ...value] = line.split(':');
      if (name.toLowerCase() === 'status') status = Number.parseInt(value.join(':').trim(), 10);
      else headers.set(name, value.join(':').trim());
    }
    return new Response(output.subarray(split + 4), { status, headers });
  } });
  const config = join(root, 'gitconfig');
  writeFileSync(config, '[http]\n\tsslVerify = false\n');
  const globalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  const remote = `https://127.0.0.1:${server.port}/project.git`;
  const leases: string[] = [];
  const publication = new ArtifactsGitRemote({ credentials: async (_binding, scope) => {
    const token = `${scope}-${leases.length + 1}`;
    leases.push(token);
    pushes.set(token, 0);
    return { remote, plaintext: token, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
  } });
  const close = () => {
    server.stop(true);
    if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = globalConfig;
  };
  return { repository, publication, leases, close };
}

it('renews a write lease the remote refuses as expired partway through a publication and finishes it', async () => {
  const stand = await expiringTokenRemote(1);
  try {
    const f = fixture();
    writeFileSync(join(f.root, 'file'), 'first'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'first');
    const first = git(f.root, 'rev-parse', 'HEAD');
    writeFileSync(join(f.root, 'file'), 'second'); git(f.root, 'commit', '-am', 'second');
    const second = git(f.root, 'rev-parse', 'HEAD');
    const binding = { projectId: 'test', repository: 'project-test' };
    const steps: string[] = [];
    await stand.publication.publishRef({ binding, repositoryPath: f.root, ref: 'refs/heads/main', commit: first });
    // The write token allowed one push; the next is refused, and the publication asks for a new lease and pushes again.
    await stand.publication.advanceRef({ binding, repositoryPath: f.root, ref: 'refs/heads/main', from: first, commit: second, watch: { progress: step => steps.push(step) } });
    expect(git(stand.repository, 'rev-parse', 'refs/heads/main')).toBe(second);
    expect(stand.leases.filter(lease => lease.startsWith('write'))).toHaveLength(2);
    expect(steps.some(step => step.startsWith('project-test refused the write lease (') && step.endsWith('asking for a new one and running that step again'))).toBe(true);
  } finally { stand.close(); }
}, 60_000);

it('asks for a new write lease before a push when the held one would lapse during it', async () => {
  // Leases live five minutes: long enough to reuse for a read, too short to start a push with.
  const stand = await expiringTokenRemote(1, 5 * 60_000);
  try {
    const f = fixture();
    writeFileSync(join(f.root, 'file'), 'first'); git(f.root, 'add', 'file'); git(f.root, 'commit', '-m', 'first');
    const first = git(f.root, 'rev-parse', 'HEAD');
    writeFileSync(join(f.root, 'file'), 'second'); git(f.root, 'commit', '-am', 'second');
    const second = git(f.root, 'rev-parse', 'HEAD');
    const binding = { projectId: 'test', repository: 'project-test' };
    const steps: string[] = [];
    await stand.publication.publishRef({ binding, repositoryPath: f.root, ref: 'refs/heads/main', commit: first });
    await stand.publication.advanceRef({ binding, repositoryPath: f.root, ref: 'refs/heads/main', from: first, commit: second, watch: { progress: step => steps.push(step) } });
    expect(git(stand.repository, 'rev-parse', 'refs/heads/main')).toBe(second);
    expect(steps.some(step => step.includes('refused the write lease'))).toBe(false);
  } finally { stand.close(); }
}, 60_000);
