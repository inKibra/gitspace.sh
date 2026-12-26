import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { artifactsRepositoryOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { cloudCheckoutOf, CloudFileStore } from '../src/cloud-files.js';
import { readAgentDefinitionFiles } from '../src/agent-definition-files.js';
import type { WriteSnapshotInput } from '../src/artifacts.js';

const workspace = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/cloud/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) });
const library = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/cache-m/checkpoints/1', branch: 'main', headCommit: 'a'.repeat(40), indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'd'.repeat(40), indexTree: 'e'.repeat(40), worktreeTree: 'f'.repeat(40) });
const libraryNext = RuntimeGitCheckpointSchema.parse({ ...library, checkpointRef: 'refs/gitspace/spaces/cache-m/checkpoints/2', worktreeCommit: '7'.repeat(40) });

/** A workspace of two repositories, `app` and `vendor/lib`, each with its own Artifacts repository and checkpoint. */
export class CloudFilesRepositoriesProof extends DurableObject {
  async fetch(): Promise<Response> {
    await this.ctx.storage.deleteAll();
    const list = workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }] });
    const libRepository = artifactsRepositoryOf(list, 'cloud', 'lib');
    // Each repository's files by the commit they are read at.
    const trees = new Map<string, Map<string, string>>([
      [`workspace-cloud:${workspace.worktreeCommit}`, new Map([['main.txt', 'app main']])],
      [`workspace-cloud:${workspace.headCommit}`, new Map()],
      [`${libRepository}:${library.worktreeCommit}`, new Map([['util.txt', 'lib util'], ['big.bin', 'not a pointer']])],
      [`${libRepository}:${library.headCommit}`, new Map([['.gitattributes', '*.bin filter=lfs']])],
    ]);
    const listed: string[] = [];
    const writes: WriteSnapshotInput[] = [];
    const merges: string[] = [];
    const code = {
      readFile: async (repository: string, commit: string, path: string) => {
        const text = trees.get(`${repository}:${commit}`)?.get(path);
        return text === undefined ? null : new Blob([text]);
      },
      listSnapshotPaths: async (repository: string, tree: string) => {
        listed.push(repository);
        return tree === library.worktreeTree ? ['util.txt', 'big.bin'] : ['main.txt'];
      },
      changedSnapshotPaths: async () => null,
      mergeSnapshot: async (input: { repository: string; machine: typeof workspace }) => { merges.push(input.repository); return Result.ok(input.machine); },
      // Each write is a new commit; a write that settles conflicts leaves the list it names.
      writeSnapshot: async (input: WriteSnapshotInput) => { writes.push(input); return Result.ok({ ...input.previous, worktreeCommit: writes.length.toString(16).padStart(40, '9'), ...(input.conflicts ? { conflicts: input.conflicts } : {}) }); },
    };
    const store = new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'cloud', () => {}, { has: async () => false, get: async () => null, put: async () => {} }, async () => {}, undefined, undefined, () => list);
    const invoke = (tool: 'read' | 'write' | 'find' | 'apply_patch' | 'resolve_head', args: unknown) => { const id = crypto.randomUUID(); return store.execute({ tool, args, requestId: id, attemptId: id }); };
    const text = (result: RuntimeToolResult) => result.content.map(part => part.type === 'text' ? part.text : '').join('');
    await this.ctx.storage.put('runtime.code', workspace);

    // Before its first publication the second repository has no cloud checkout.
    const before = await store.state();
    assert.equal(before.version, 0);
    assert.throws(() => cloudCheckoutOf(list, 'cloud')(list[1]!, before.repositories), /Repository lib at vendor\/lib has no cloud checkout/u);
    const unpublished = await invoke('read', { path: 'vendor/lib/util.txt' });
    assert.equal(unpublished.status, 'failed');
    assert.match(text(unpublished), /has no cloud checkout/u);
    // A repository outside the list is refused.
    await assert.rejects(store.commitMachine(library, null, 'machine', undefined, 'docs'), /Repository docs is not in the workspace/u);

    // A machine's first publication of `lib` lands in its own Artifacts repository as its own checkpoint: the first
    // repository's is left alone, and the state moves one version.
    assert.deepEqual(await store.commitMachine(library, null, 'machine', undefined, 'lib'), library);
    assert.deepEqual(merges, [libRepository]);
    let state = await store.state();
    assert.equal(state.version, 1);
    assert.deepEqual(state.repositories.lib, { path: 'vendor/lib', branch: 'main', head: library.headCommit, checkpoint: library });
    assert.deepEqual(state.repositories.origin?.checkpoint, workspace);
    assert.deepEqual(await store.snapshot(), workspace);

    // A path under each mount is read from that repository's tree at its path there.
    assert.equal(text(await invoke('read', { path: 'vendor/lib/util.txt' })), 'lib util');
    assert.equal(text(await invoke('read', { path: 'app/main.txt' })), 'app main');
    const outside = await invoke('read', { path: 'README.md' });
    assert.equal(outside.status, 'failed');
    assert.match(text(outside), /in no repository/u);
    // `.gitattributes` comes from the second repository's own head.
    const lfs = await invoke('read', { path: 'vendor/lib/big.bin' });
    assert.equal(lfs.status, 'failed');
    assert.match(text(lfs), /LFS file vendor\/lib\/big\.bin needs a machine/u);
    // Paths map back to workspace paths, from every repository under the root; each repository's list is kept.
    assert.equal(text(await invoke('find', { path: '.', pattern: '**/*' })), 'app/main.txt\nvendor/lib/big.bin\nvendor/lib/util.txt');
    assert.equal(text(await invoke('find', { path: 'vendor', pattern: '**/*.txt' })), 'vendor/lib/util.txt');
    assert.deepEqual(listed, ['workspace-cloud', libRepository]);

    // Agent definitions are read from each repository's root tree at its checkpoint, named under its mount.
    const tree = (...entries: [string, string, 'tree' | 'blob'][]): ArtifactsTreeEntry[] => entries.map(([name, hash, type]) => ({ name, hash, type, mode: type === 'tree' ? '40000' : '100644' }));
    const definitionTrees = new Map<string, ArtifactsTreeEntry[]>([
      [`workspace-cloud:${workspace.worktreeTree}`, tree(['.agents', 'app-agents', 'tree'])], ['workspace-cloud:app-agents', tree(['agents', 'app-list', 'tree'])], ['workspace-cloud:app-list', tree(['review.md', 'app-review', 'blob'])],
      [`${libRepository}:${library.worktreeTree}`, tree(['.omp', 'lib-omp', 'tree'])], [`${libRepository}:lib-omp`, tree(['agents', 'lib-list', 'tree'])], [`${libRepository}:lib-list`, tree(['scout.md', 'lib-scout', 'blob'], ['notes.txt', 'lib-notes', 'blob'])],
    ]);
    const definitionBlobs = new Map([['workspace-cloud:app-review', '---\nname: Review\n---\nApp.'], [`${libRepository}:lib-scout`, '---\nname: Scout\n---\nLib.']]);
    const readers = { reader: (repository: string) => ({
      readTree: async (oid: string) => definitionTrees.get(`${repository}:${oid}`) ?? null,
      readBlob: async (oid: string) => { const content = definitionBlobs.get(`${repository}:${oid}`); return content === undefined ? null : new Blob([content]); },
      close: async () => {},
    }) };
    assert.deepEqual((await store.checkouts()).map(({ repo, repository }) => [repo.repoId, repository]), [['origin', 'workspace-cloud'], ['lib', libRepository]]);
    assert.deepEqual(await readAgentDefinitionFiles(readers, await store.checkouts()), [
      { path: 'app/.agents/agents/review.md', content: '---\nname: Review\n---\nApp.' },
      { path: 'vendor/lib/.omp/agents/scout.md', content: '---\nname: Scout\n---\nLib.' },
    ]);

    // A stale predecessor for `lib` is refused: none, or a snapshot of another repository. Nothing moves.
    await assert.rejects(store.commitMachine(libraryNext, null, 'machine', undefined, 'lib'), /unknown predecessor/u);
    await assert.rejects(store.commitMachine(libraryNext, workspace.worktreeCommit, 'machine', undefined, 'lib'), /unknown predecessor/u);
    assert.equal((await store.state()).version, 1);
    // The first repository's commits are not checked against `lib`'s history.
    await assert.rejects(store.commitMachine(libraryNext, library.worktreeCommit, 'machine'), /unknown predecessor/u);
    // A commit from `lib`'s own predecessor lands, again leaving the first repository's checkpoint alone.
    assert.deepEqual(await store.commitMachine(libraryNext, library.worktreeCommit, 'machine', undefined, 'lib'), libraryNext);
    state = await store.state();
    assert.equal(state.version, 2);
    assert.deepEqual(state.repositories.lib?.checkpoint, libraryNext);
    assert.deepEqual(state.repositories.origin?.checkpoint, workspace);

    // A write reaches the repository holding its path, at the path in that repository, and moves only that repository's
    // checkpoint by one version.
    const libWrite = await invoke('write', { path: 'vendor/lib/util.txt', content: 'changed' });
    assert.equal(libWrite.status, 'completed');
    assert.equal(text(libWrite), 'Wrote vendor/lib/util.txt');
    assert.deepEqual(writes.map(write => [write.repository, write.previous.worktreeCommit, write.mutations.map(mutation => mutation.path)]), [[libRepository, libraryNext.worktreeCommit, ['util.txt']]]);
    state = await store.state();
    assert.equal(state.version, 3);
    const libWritten = state.repositories.lib?.checkpoint;
    assert.equal(libWritten?.worktreeCommit, '9'.repeat(39) + '1');
    assert.deepEqual(state.repositories.origin?.checkpoint, workspace);
    assert.equal((await invoke('write', { path: 'app/new.txt', content: 'new' })).status, 'completed');
    assert.deepEqual(writes.slice(1).map(write => [write.repository, write.mutations.map(mutation => mutation.path)]), [['workspace-cloud', ['new.txt']]]);
    state = await store.state();
    assert.equal(state.version, 4);
    assert.deepEqual(state.repositories.lib?.checkpoint, libWritten);
    // A patch is one commit, so it may not span repositories.
    const spanning = await invoke('apply_patch', { patch: '*** Begin Patch\n*** Add File: app/a.txt\n+a\n*** Add File: vendor/lib/b.txt\n+b\n*** End Patch' });
    assert.equal(spanning.status, 'failed');
    assert.match(text(spanning), /A patch changes one repository/u);

    // A conflicted publication of `lib` lists its conflicts under `lib`, as workspace paths.
    if (!libWritten) throw new Error('lib has no checkpoint');
    const libConflicted = RuntimeGitCheckpointSchema.parse({ ...library, checkpointRef: 'refs/gitspace/spaces/cache-m/checkpoints/3', worktreeCommit: '8'.repeat(40), conflicts: ['HEAD', 'util.txt'] });
    await store.commitMachine(libConflicted, libWritten.worktreeCommit, 'machine', undefined, 'lib');
    assert.equal((await store.state()).version, 5);
    assert.deepEqual(await store.conflicts(), [{ repo: list[1], repository: libRepository, worktreeCommit: libConflicted.worktreeCommit, worktreeTree: libConflicted.worktreeTree, repoPaths: ['HEAD', 'util.txt'], paths: ['vendor/lib/HEAD', 'vendor/lib/util.txt'] }]);
    const located = await store.checkoutAt('vendor/lib/util.txt');
    assert.deepEqual([located.key, located.repoPath, located.repository, located.checkpoint.conflicts], ['lib', 'util.txt', libRepository, ['HEAD', 'util.txt']]);
    // The first repository syncs on, unaffected.
    const origin = (await store.state()).repositories.origin?.checkpoint;
    if (!origin) throw new Error('origin has no checkpoint');
    const originNext = RuntimeGitCheckpointSchema.parse({ ...workspace, checkpointRef: 'refs/gitspace/spaces/cache-m/checkpoints/4', worktreeCommit: '0'.repeat(40) });
    assert.deepEqual(await store.commitMachine(originNext, origin.worktreeCommit, 'machine'), originNext);
    state = await store.state();
    assert.equal(state.version, 6);
    assert.equal(state.repositories.origin?.checkpoint.conflicts, undefined);
    assert.deepEqual((await store.conflicts()).map(group => group.repo.repoId), ['lib']);
    // Settling `lib`'s HEAD conflict writes `lib`'s checkpoint once and leaves the first repository's.
    assert.equal((await invoke('resolve_head', {})).status, 'failed');
    const resolved = await invoke('resolve_head', { repoId: 'lib' });
    assert.equal(resolved.status, 'completed');
    assert.deepEqual([writes.at(-1)?.repository, writes.at(-1)?.previous.worktreeCommit, writes.at(-1)?.conflicts], [libRepository, libConflicted.worktreeCommit, ['util.txt']]);
    state = await store.state();
    assert.equal(state.version, 7);
    assert.deepEqual(state.repositories.lib?.checkpoint.conflicts, ['util.txt']);
    assert.deepEqual(state.repositories.origin?.checkpoint, originNext);
    assert.deepEqual((await store.conflicts()).flatMap(group => group.paths), ['vendor/lib/util.txt']);
    return Response.json({ passed: true });
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CloudFilesRepositoriesProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
