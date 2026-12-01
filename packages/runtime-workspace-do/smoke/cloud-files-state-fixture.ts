import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import type { GitLfsStore } from '@gitspace/protocol-workspace';
import { CloudFileStore } from '../src/cloud-files.js';
import type { WriteSnapshotInput } from '../src/artifacts.js';
import { advanceWorkspaceState } from '../src/workspace-state.js';
import { workspaceRepositories } from '@gitspace/protocol/workspace-repositories';

const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/cloud/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) });
type Checkpoint = typeof checkpoint;
const commit = (n: number) => n.toString(16).padStart(40, '0');

export class CloudFilesStateProof extends DurableObject {
  async fetch(): Promise<Response> {
    await this.ctx.storage.deleteAll();
    const files = new Map<string, string>([['file.txt', 'one']]);
    let pushes = 0;
    const code = {
      listSnapshotPaths: async () => [...files.keys()].sort(),
      changedSnapshotPaths: async () => [],
      readFile: async (_repository: string, _commit: string, path: string) => files.has(path) ? new Blob([files.get(path)!]) : null,
      mergeSnapshot: async (input: { machine: Checkpoint }) => Result.ok(input.machine),
      writeSnapshot: async (input: WriteSnapshotInput) => {
        if (input.mutations.every(mutation => mutation.content !== null && files.get(mutation.path) === new TextDecoder().decode(mutation.content))) return Result.ok(input.previous);
        for (const mutation of input.mutations) { if (mutation.content === null) files.delete(mutation.path); else files.set(mutation.path, new TextDecoder().decode(mutation.content)); }
        return Result.ok({ ...input.previous, worktreeCommit: commit(++pushes), worktreeTree: '7'.repeat(40) });
      },
    };
    const lfs: GitLfsStore = { has: async () => false, get: async () => null, put: async () => {} };
    const open = (initial?: Checkpoint) => new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'cloud', () => {}, lfs, async () => {}, initial ? async () => initial : undefined);
    const write = (content: string) => store.execute({ tool: 'write', args: { path: 'file.txt', content }, requestId: crypto.randomUUID(), attemptId: crypto.randomUUID() });

    // A workspace's first snapshot is its first write.
    let store = open(checkpoint);
    assert.deepEqual(await store.state(), { version: 0, repositories: {} });
    await store.initializeSnapshot();
    assert.deepEqual(await store.state(), { version: 1, repositories: { origin: { path: '.', branch: 'main', head: checkpoint.headCommit, checkpoint } } });

    // A workspace from before the row is version 0, derived from its checkpoint; each write moves it by one.
    await this.ctx.storage.deleteAll();
    this.ctx.storage.sql.exec('CREATE TABLE runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
    store = open();
    assert.deepEqual(await store.state(), { version: 0, repositories: { origin: { path: '.', branch: 'main', head: checkpoint.headCommit, checkpoint } } });
    assert.equal((await write('two')).status, 'completed');
    let state = await store.state();
    assert.equal(state.version, 1);
    assert.equal(state.repositories.origin?.checkpoint.worktreeCommit, commit(1));
    assert.equal((await write('three')).status, 'completed');
    assert.equal((await store.state()).version, 2);
    // A write that changes nothing leaves the version.
    assert.equal((await write('three')).status, 'completed');
    assert.equal((await store.state()).version, 2);

    // A machine commit bumps once; republishing the accepted checkpoint bumps none.
    const current = await store.snapshot(); assert(current);
    const machine = { ...current, headCommit: 'a'.repeat(40), worktreeCommit: 'b'.repeat(40) };
    await store.commitMachine(machine, current.worktreeCommit, 'machine');
    state = await store.state();
    assert.equal(state.version, 3);
    assert.deepEqual(state.repositories.origin, { path: '.', branch: 'main', head: 'a'.repeat(40), checkpoint: machine });
    await store.commitMachine(machine, machine.worktreeCommit, 'machine-again');
    assert.equal((await store.state()).version, 3);

    // A branch change bumps once.
    const branched = { ...machine, branch: 'next', worktreeCommit: 'd'.repeat(40) };
    await store.changeBranch({ checkpoint: branched, validate: async () => {}, prepare: async () => {}, publish: async () => {}, commit: async () => {} });
    state = await store.state();
    assert.equal(state.version, 4);
    assert.equal(state.repositories.origin?.branch, 'next');

    // A checkpoint stored by a worker that does not write the row: the row is stale, read one version on and re-derived,
    // and the next write stores that version.
    const elsewhere = { ...branched, worktreeCommit: 'c'.repeat(40) };
    this.ctx.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify(elsewhere));
    state = await store.state();
    assert.equal(state.version, 5);
    assert.deepEqual(state.repositories.origin?.checkpoint, elsewhere);
    assert.equal((await write('four')).status, 'completed');
    state = await store.state();
    assert.equal(state.version, 5);
    assert.equal(state.repositories.origin?.checkpoint.worktreeCommit, commit(3));

    // Two advances from the same version: the second is refused and the row keeps the first's.
    const repositories = state.repositories;
    assert.equal(advanceWorkspaceState(this.ctx.storage, 5, repositories).version, 6);
    assert.throws(() => advanceWorkspaceState(this.ctx.storage, 5, { ...repositories, lib: { path: 'lib', branch: 'main', head: null, checkpoint } }), /no longer version 5/u);
    assert.deepEqual(await store.state(), { version: 6, repositories });

    // A workspace of two repositories: initialization stores the first's checkpoint, then the second's as its own state
    // entry once it has one to start from, each moving the version once; the first's checkpoint is left alone, and an
    // initialization with nothing missing stores nothing.
    await this.ctx.storage.deleteAll();
    const list = workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }] });
    const library = { ...checkpoint, headCommit: 'e'.repeat(40), worktreeCommit: 'f'.repeat(40) };
    let libraryReady = false;
    const two = new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'cloud', () => {}, lfs, async () => {}, async repo => repo.repoId === 'lib' ? libraryReady ? library : null : checkpoint, undefined, () => list);
    assert.deepEqual(await two.initializeSnapshot(), checkpoint);
    assert.deepEqual(await two.state(), { version: 1, repositories: { origin: { path: 'app', branch: 'main', head: checkpoint.headCommit, checkpoint } } });
    libraryReady = true;
    assert.deepEqual(await two.initializeSnapshot(), checkpoint);
    assert.deepEqual(await two.state(), { version: 2, repositories: {
      origin: { path: 'app', branch: 'main', head: checkpoint.headCommit, checkpoint },
      lib: { path: 'lib', branch: 'main', head: library.headCommit, checkpoint: library },
    } });
    assert.deepEqual(await two.snapshot(), checkpoint);
    await two.initializeSnapshot();
    assert.equal((await two.state()).version, 2);
    // Both in one initialization: one version each.
    await this.ctx.storage.deleteAll();
    const both = new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'cloud', () => {}, lfs, async () => {}, async repo => repo.repoId === 'lib' ? library : checkpoint, undefined, () => list);
    await both.initializeSnapshot();
    state = await both.state();
    assert.equal(state.version, 2);
    assert.deepEqual(state.repositories.lib?.checkpoint, library);
    assert.deepEqual(state.repositories.origin?.checkpoint, checkpoint);
    return Response.json({ passed: true });
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CloudFilesStateProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
