import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { RuntimeBlocksArgumentsSchema } from '@gitspace/protocol-runtime/tool-arguments';
import { validateMarkdownBlocks } from '@gitspace/protocol/gitspace-ui';
import { ArtifactsCodeStore, artifactsProjectRepository, artifactsWorkspaceRepository } from '@gitspace/runtime-workspace-do';
import { readInspectorContext } from '../src/account-inspector-data.js';
import { cloudBlock } from '../src/runtime-block-builders.js';
import { artifactsRepositoryOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';

const sha1 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

const PARSE = 'export function parse(line: string) {\n  const [key, value] = line.split("=");\n  return { key, value };\n}\n';
const BASE: Record<string, string> = { 'packages/config/package.json': '{"name":"config"}\n', 'packages/config/src/parse.ts': PARSE, 'README.md': 'Readme\n' };
const HEAD: Record<string, string> = {
  ...BASE,
  'packages/config/src/parse.ts': PARSE.replace('  const [key, value] = line.split("=");', '  const at = line.indexOf("=");\n  const key = line.slice(0, at), value = line.slice(at + 1);'),
  'packages/config/src/trim.ts': 'export const trim = (text: string) => text.trim();\n',
  'README.md': 'Readme\n\nMore.\n',
};

const LIB_BASE: Record<string, string> = { 'package.json': '{"name":"lib"}\n', 'src/index.ts': 'export const one = 1;\n' };
const LIB_HEAD: Record<string, string> = { ...LIB_BASE, 'src/index.ts': 'export const one = 2;\n' };

/**
 * A cloud workspace whose branch made one commit on the project's `main`: its Artifacts history, trees and blobs (each
 * commit's root tree keyed by the commit, readable only from its repository), and the runtime checkpoint the Inspector
 * reads, its worktree at HEAD. With `lib`, the project has a second repository `lib` on `main`, and the workspace state
 * also holds its checkpoint, whose branch made one commit on `main` in its own cloud repository.
 */
async function workspaceFixture(repositories?: WorkspaceRepository[], { lib = false } = {}) {
  const projectId = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const projectRepositories = lib ? [{ id: 'origin', url: null, path: 'app', baseBranch: 'main' }, { id: 'lib', url: null, path: 'lib', baseBranch: 'main' }] : undefined;
  const created = await authority.bootstrap({ id: projectId, name: 'Config', repositoryReference: null, baseBranch: 'main', repositories: projectRepositories, createdBy: 'user' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  const workspaceId = `space-${crypto.randomUUID()}`;
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Parser', branch: 'parser', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const base = 'b'.repeat(40), head = 'c'.repeat(40), libBase = 'd'.repeat(40), libHead = 'e'.repeat(40);
  const workspace = artifactsWorkspaceRepository(workspaceId), project = artifactsProjectRepository(projectId);
  const libRepository = lib && repositories ? artifactsRepositoryOf(repositories, workspaceId, 'lib') : 'no-lib';
  const commits: Record<string, { parents: string[]; repositories: string[] }> = {
    [base]: { parents: [], repositories: [workspace, project] }, [head]: { parents: [base], repositories: [workspace] },
    [libBase]: { parents: [], repositories: [libRepository] }, [libHead]: { parents: [libBase], repositories: [libRepository] },
  };
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const metadata = (hash: string): ArtifactsCommitMetadata => ({ hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: commits[hash]!.parents, authoredAt: 1, committedAt: 1 });
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => ref !== 'main' ? null : repository === project ? base : repository === libRepository ? libBase : null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (repository, hash) => commits[hash]?.repositories.includes(repository) ? metadata(hash) : null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (repository, start, limit = 50) => {
    const page: ArtifactsCommitMetadata[] = [];
    for (let hash: string | undefined = start; hash !== undefined && commits[hash]?.repositories.includes(repository) && page.length < limit; hash = commits[hash]?.parents[0]) page.push(metadata(hash));
    return page;
  });
  const trees: Record<string, { repository: string; entries: ArtifactsTreeEntry[] }> = {};
  const blobs: Record<string, string> = {};
  const writeTree = async (repository: string, id: string, files: Record<string, string>, prefix: string): Promise<void> => {
    const entries: ArtifactsTreeEntry[] = [];
    const folders = new Set<string>();
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes('/')) { folders.add(rest.slice(0, rest.indexOf('/'))); continue; }
      const oid = await sha1(`blob ${content}`);
      blobs[oid] = content;
      entries.push({ name: rest, type: 'blob', mode: '100644', hash: oid });
    }
    for (const folder of folders) {
      const oid = await sha1(`tree ${id} ${prefix}${folder}`);
      await writeTree(repository, oid, files, `${prefix}${folder}/`);
      entries.push({ name: folder, type: 'tree', mode: '40000', hash: oid });
    }
    trees[id] = { repository, entries: entries.sort((left, right) => left.name.localeCompare(right.name)) };
  };
  await writeTree(workspace, base, BASE, '');
  await writeTree(workspace, head, HEAD, '');
  await writeTree(libRepository, libBase, LIB_BASE, '');
  await writeTree(libRepository, libHead, LIB_HEAD, '');
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(function (this: ArtifactsCodeStore, repository: string) {
    return {
      readTree: async (oid: string) => trees[oid]?.repository === repository ? trees[oid].entries : null,
      readBlob: async (oid: string) => blobs[oid] === undefined ? null : new Blob([blobs[oid]]),
      readCommit: (hash: string) => this.readCommit(repository, hash),
      log: (start: string, limit?: number) => this.log(repository, start, limit),
      close: async () => {},
    };
  });
  const checkpoint = (branch: string, commit: string): RuntimeGitCheckpoint => ({ checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: commit, branch, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: commit, worktreeTree: commit });
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint('parser', head)));
    if (!lib) return;
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
    state.storage.sql.exec('INSERT INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,1,?)', JSON.stringify({ lib: { path: 'vendor/lib', branch: 'lib-topic', head: libHead, checkpoint: checkpoint('lib-topic', libHead) } }));
  });
  const read = await readInspectorContext(env, env.ACCOUNT_ID, workspaceId, projectId);
  // A list stands in for the stored one: the snapshot is the checkout of the first repository, the state row the others'.
  const source = repositories ? { ...read, workspace: { ...read.workspace, repositories } } : read;
  return { base, head, libBase, libHead, build: (args: unknown) => cloudBlock(env, env.ACCOUNT_ID, source, RuntimeBlocksArgumentsSchema.parse(args)) };
}

describe('blocks from the cloud working copy', () => {
  it('diffs one file against its merge base with the project\'s base branch, with its real hunks', async () => {
    const { build } = await workspaceFixture();
    const built = await build({ op: 'diff', path: 'packages/config/src/parse.ts' });
    expect(built.component).toBe('Diff');
    expect(built.props).toMatchObject({ title: 'packages/config/src/parse.ts · against main (merge base bbbbbbb)' });
    const patch = String(Reflect.get(Object(built.props), 'patch'));
    expect(patch).toContain('diff --git a/packages/config/src/parse.ts b/packages/config/src/parse.ts');
    expect(patch).toContain('@@ -1,4 +1,5 @@');
    expect(patch).toContain('-  const [key, value] = line.split("=");\n+  const at = line.indexOf("=");\n+  const key = line.slice(0, at), value = line.slice(at + 1);');
    expect(validateMarkdownBlocks(built.fence)).toEqual([]);
    await expect(build({ op: 'diff', path: 'packages/config/package.json' })).rejects.toThrow('packages/config/package.json has no changes against main');
  });

  it('excerpts a file\'s exact lines, pinned to HEAD while unchanged, or at a given commit', async () => {
    const { base, head, build } = await workspaceFixture();
    expect((await build({ op: 'excerpt', path: 'packages/config/src/parse.ts', start: 2, end: 3, highlight: [3] })).props).toEqual({
      path: 'packages/config/src/parse.ts', startLine: 2, lines: ['  const at = line.indexOf("=");', '  const key = line.slice(0, at), value = line.slice(at + 1);'], commit: head, highlight: [3], note: null,
    });
    expect((await build({ op: 'excerpt', path: 'packages/config/src/parse.ts', start: 2, end: 2, commit: base })).props).toMatchObject({ lines: ['  const [key, value] = line.split("=");'], commit: base });
  });

  it('lists every changed file with its counts, grouped by its package or else its folder', async () => {
    const { build } = await workspaceFixture();
    const built = await build({ op: 'changeSet' });
    expect(built.props).toEqual({
      base: 'main (merge base bbbbbbb)', head: 'ccccccc',
      files: [
        { path: 'packages/config/src/parse.ts', added: 2, removed: 1, status: 'modified', binary: null },
        { path: 'packages/config/src/trim.ts', added: 1, removed: 0, status: 'added', binary: null },
        { path: 'README.md', added: 2, removed: 0, status: 'modified', binary: null },
      ],
      groups: [{ name: 'packages/config', paths: ['packages/config/src/parse.ts', 'packages/config/src/trim.ts'] }, { name: '(root)', paths: ['README.md'] }],
    });
    expect(validateMarkdownBlocks(built.fence)).toEqual([]);
  });

  it('reads a path under the first repository\'s folder in its checkout and maps the results back', async () => {
    const { head, build } = await workspaceFixture([{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }]);
    const diff = await build({ op: 'diff', path: 'app/packages/config/src/parse.ts' });
    expect(String(Reflect.get(Object(diff.props), 'patch'))).toContain('diff --git a/app/packages/config/src/parse.ts b/app/packages/config/src/parse.ts');
    expect((await build({ op: 'excerpt', path: 'app/packages/config/src/parse.ts', start: 2, end: 2 })).props).toMatchObject({ lines: ['  const at = line.indexOf("=");'], commit: head });
    await expect(build({ op: 'excerpt', path: 'vendor/lib/README.md', start: 1, end: 1 })).rejects.toThrow('Repository lib at vendor/lib has no cloud checkout');
    await expect(build({ op: 'excerpt', path: 'vendor/README.md', start: 1, end: 1 })).rejects.toThrow('vendor/README.md is in no repository of the workspace');
    // The whole workspace includes the second repository, which has no checkout.
    await expect(build({ op: 'changeSet' })).rejects.toThrow('Repository lib at vendor/lib has no cloud checkout');
  });

  it('lists a subfolder repository\'s changes at their workspace paths', async () => {
    const { build } = await workspaceFixture([{ repoId: 'origin', path: 'app' }]);
    expect((await build({ op: 'changeSet' })).props).toMatchObject({
      files: [
        { path: 'app/packages/config/src/parse.ts', added: 2, removed: 1, status: 'modified', binary: null },
        { path: 'app/packages/config/src/trim.ts', added: 1, removed: 0, status: 'added', binary: null },
        { path: 'app/README.md', added: 2, removed: 0, status: 'modified', binary: null },
      ],
    });
  });

  it('reads every repository in the workspace state from its own cloud repository, at its mount', async () => {
    const { libBase, build } = await workspaceFixture([{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }], { lib: true });
    expect((await build({ op: 'changeSet' })).props).toMatchObject({
      files: [
        { path: 'app/packages/config/src/parse.ts', added: 2, removed: 1, status: 'modified', binary: null },
        { path: 'app/packages/config/src/trim.ts', added: 1, removed: 0, status: 'added', binary: null },
        { path: 'app/README.md', added: 2, removed: 0, status: 'modified', binary: null },
        { path: 'vendor/lib/src/index.ts', added: 1, removed: 1, status: 'modified', binary: null },
      ],
      groups: expect.arrayContaining([{ name: 'vendor/lib', paths: ['vendor/lib/src/index.ts'] }]),
    });
    // Against the merge base with `main` in the lib repository.
    expect(String(Reflect.get(Object((await build({ op: 'diff', path: 'vendor/lib/src/index.ts' })).props), 'patch')))
      .toContain('diff --git a/vendor/lib/src/index.ts b/vendor/lib/src/index.ts');
    expect((await build({ op: 'excerpt', path: 'vendor/lib/src/index.ts', start: 1, end: 1 })).props).toMatchObject({ lines: ['export const one = 2;'] });
    expect((await build({ op: 'excerpt', path: 'vendor/lib/src/index.ts', start: 1, end: 1, commit: libBase })).props).toMatchObject({ lines: ['export const one = 1;'], commit: libBase });
  });
});
