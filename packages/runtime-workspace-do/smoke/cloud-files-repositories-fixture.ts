import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { cloudCheckoutOf, CloudFileStore, type CloudCheckout } from '../src/cloud-files.js';
import type { WriteSnapshotInput } from '../src/artifacts.js';

const workspace = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/cloud/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) });
const library = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/lib/checkpoints', branch: 'main', headCommit: 'a'.repeat(40), indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'd'.repeat(40), indexTree: 'e'.repeat(40), worktreeTree: 'f'.repeat(40) });

/** A workspace of two repositories, `app` and `vendor/lib`, each with its own Artifacts repository and checkpoint. */
export class CloudFilesRepositoriesProof extends DurableObject {
  async fetch(): Promise<Response> {
    await this.ctx.storage.deleteAll();
    const list = workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }] });
    // Each repository's files by the commit they are read at.
    const trees = new Map<string, Map<string, string>>([
      [`workspace-cloud:${workspace.worktreeCommit}`, new Map([['main.txt', 'app main']])],
      [`workspace-cloud:${workspace.headCommit}`, new Map()],
      [`lib-repo:${library.worktreeCommit}`, new Map([['util.txt', 'lib util'], ['big.bin', 'not a pointer']])],
      [`lib-repo:${library.headCommit}`, new Map([['.gitattributes', '*.bin filter=lfs']])],
    ]);
    const listed: string[] = [];
    const writes: WriteSnapshotInput[] = [];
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
      mergeSnapshot: async () => { throw new Error('No machine publishes here'); },
      writeSnapshot: async (input: WriteSnapshotInput) => { writes.push(input); return Result.ok({ ...input.previous, worktreeCommit: '9'.repeat(40) }); },
    };
    const origin = cloudCheckoutOf(list, 'cloud');
    const checkout = (repo: (typeof list)[number], current: typeof workspace): CloudCheckout => repo.repoId === 'lib' ? { repository: 'lib-repo', checkpoint: library } : origin(repo, current);
    const store = new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'cloud', () => {}, { has: async () => false, get: async () => null, put: async () => {} }, async () => {}, undefined, undefined, { list, checkout });
    const invoke = (tool: 'read' | 'write' | 'find', args: unknown) => { const id = crypto.randomUUID(); return store.execute({ tool, args, requestId: id, attemptId: id }); };
    const text = (result: RuntimeToolResult) => result.content.map(part => part.type === 'text' ? part.text : '').join('');
    await this.ctx.storage.put('runtime.code', workspace);

    // Only the first repository has a cloud checkout by default.
    assert.throws(() => origin(list[1]!, workspace), /Repository lib at vendor\/lib has no cloud checkout/u);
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
    // Paths map back to workspace paths, from every repository under the root.
    assert.equal(text(await invoke('find', { path: '.', pattern: '**/*' })), 'app/main.txt\nvendor/lib/big.bin\nvendor/lib/util.txt');
    assert.equal(text(await invoke('find', { path: 'vendor', pattern: '**/*.txt' })), 'vendor/lib/util.txt');
    assert.deepEqual(listed, ['workspace-cloud', 'lib-repo', 'lib-repo']);
    // A write reaches the workspace's checkpoint at the path in its repository; another repository refuses it.
    const refused = await invoke('write', { path: 'vendor/lib/util.txt', content: 'changed' });
    assert.equal(refused.status, 'failed');
    assert.match(text(refused), /do not reach repository lib/u);
    assert.equal((await invoke('write', { path: 'app/new.txt', content: 'new' })).status, 'completed');
    assert.deepEqual(writes.map(write => [write.repository, write.mutations.map(mutation => mutation.path)]), [['workspace-cloud', ['new.txt']]]);
    return Response.json({ passed: true });
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CloudFilesRepositoriesProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
