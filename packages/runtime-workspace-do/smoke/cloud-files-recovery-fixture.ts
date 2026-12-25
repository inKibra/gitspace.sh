import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import type { GitLfsStore } from '@gitspace/protocol-workspace';
import { CloudFileStore } from '../src/cloud-files.js';
import { ArtifactsSnapshotError, type ArtifactsCodeStore, type RuntimeGitCheckpoint } from '../src/artifacts.js';

const named = new Map<string, string>();
/** The object id standing for `parts`, the same each time. */
const oid = (...parts: string[]) => {
  const name = parts.join('\n'), known = named.get(name) ?? (named.size + 1).toString(16).padStart(40, '0');
  named.set(name, known);
  return known;
};
const start = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/shop/checkpoints', branch: 'main', headCommit: oid('head'), indexCommit: oid('index'), trackedWorktreeCommit: oid('tracked'), worktreeCommit: oid('worktree'), indexTree: oid('index tree'), worktreeTree: oid('worktree tree') });
const checkpointer = { name: 'GitSpace Checkpoint', email: 'checkpoint@gitspace.invalid' }, mina = { name: 'Mina', email: 'mina@example.invalid' };

/** The workspace's checkpoint ref in Artifacts moved and the workspace stopped before recording it: whatever moved it,
 * the next write goes on from there (specs/checkpoint-publication.qnt). */
export class CloudFilesRecoveryProof extends DurableObject {
  async fetch(): Promise<Response> {
    const lfs: GitLfsStore = { has: async () => false, get: async () => null, put: async () => {} };
    /** A store on fresh storage, with its repository. `release` stands for the code planning merges: another plans the
     * same merge as another commit. `losing`: the next move of the ref is made and its answer lost. */
    const open = async () => {
      await this.ctx.storage.deleteAll();
      const cloud = { ref: start.worktreeCommit, release: 'first', losing: false };
      const commits = new Map<string, ArtifactsCommitMetadata>();
      /** The ref moves to a commit `by` made. */
      const moveTo = (hash: string, parents: string[], by: typeof mina) => {
        cloud.ref = hash;
        commits.set(hash, { hash, treeHash: oid('tree', hash), parents, message: '', author: by, committer: by, authoredAt: 1, committedAt: 1 });
      };
      const move = (input: { previous: RuntimeGitCheckpoint; planned?(checkpoint: RuntimeGitCheckpoint): void }, next: RuntimeGitCheckpoint, from: string) => {
        input.planned?.(next);
        const refused = (message: string, certainty: ArtifactsSnapshotError['certainty']) => Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message, certainty }));
        if (cloud.ref !== next.worktreeCommit && cloud.ref !== input.previous.worktreeCommit) return refused(`Snapshot conflict: checkpoint ref has advanced (${start.checkpointRef} is at ${cloud.ref}; this write starts from ${input.previous.worktreeCommit} and publishes ${next.worktreeCommit})`, 'not-published');
        moveTo(next.worktreeCommit, [input.previous.worktreeCommit, next.trackedWorktreeCommit, next.indexCommit, from], checkpointer);
        if (!cloud.losing) return Result.ok(next);
        cloud.losing = false;
        return refused('The connection was lost', 'unknown');
      };
      const code: Pick<ArtifactsCodeStore, 'readFile' | 'writeSnapshot' | 'mergeSnapshot' | 'listSnapshotPaths' | 'changedSnapshotPaths' | 'readCommit'> = {
        listSnapshotPaths: async () => [], changedSnapshotPaths: async () => [], readFile: async () => null,
        readCommit: async (_repository, hash) => commits.get(hash) ?? null,
        writeSnapshot: async input => move(input, { ...input.previous, worktreeCommit: oid(cloud.release, input.previous.worktreeCommit, ...input.mutations.map(mutation => mutation.path)) }, ''),
        mergeSnapshot: async input => move(input, { ...input.machine, checkpointRef: start.checkpointRef, worktreeCommit: oid(cloud.release, input.previous.worktreeCommit, input.machine.worktreeCommit), conflicts: ['menu.txt'] }, input.machine.worktreeCommit),
      };
      const store = new CloudFileStore(this.ctx.storage, { list: () => [] }, code, 'shop', () => {}, lfs, async () => {}, async () => start);
      await store.initializeSnapshot();
      const write = async (path: string) => (await store.execute({ tool: 'write', args: { path, content: path }, requestId: path, attemptId: path })).status;
      /** A base-branch update that stops before it moves the ref, or once it has. */
      const update = (target: RuntimeGitCheckpoint, stops: 'before' | 'after') => store.changeBranch({
        checkpoint: target, validate: async () => {}, prepare: async () => {}, commit: async () => {},
        publish: async () => {
          if (stops === 'after') moveTo(target.worktreeCommit, [oid('head')], mina);
          throw new Error('The workspace stopped');
        },
      });
      return { store, cloud, moveTo, write, update };
    };
    const machine = { ...start, checkpointRef: 'refs/gitspace/snapshots/laptop', branch: 'orders', headCommit: oid('machine head'), worktreeCommit: oid('machine worktree'), worktreeTree: oid('machine tree') };

    // A machine's snapshot lands, the answer is lost, and a later release plans the same merge as another commit. The
    // machine is released before it could send again: its snapshot stands as it was planned.
    {
      const { store, cloud, write } = await open();
      cloud.losing = true;
      await assert.rejects(store.commitMachine(machine, start.worktreeCommit, 'laptop'));
      const landed = cloud.ref;
      cloud.release = 'second';
      assert.equal(await store.settleMachine('laptop'), null);
      const settled = await store.snapshot();
      assert.deepEqual([settled?.worktreeCommit, settled?.branch, settled?.headCommit, settled?.conflicts], [landed, 'orders', machine.headCommit, ['menu.txt']]);
      assert.equal(await write('hours.txt'), 'completed');
      const after = await store.snapshot();
      assert.deepEqual([after?.worktreeCommit === cloud.ref, after?.branch, after?.headCommit], [true, 'orders', machine.headCommit]);
    }
    // The next write finds it first, with the machine still attached.
    {
      const { store, cloud, write } = await open();
      cloud.losing = true;
      await assert.rejects(store.commitMachine(machine, start.worktreeCommit, 'laptop'));
      const landed = cloud.ref;
      cloud.release = 'second';
      assert.equal(await write('hours.txt'), 'completed');
      const after = await store.snapshot();
      assert.deepEqual([after?.worktreeCommit === cloud.ref, after?.branch, after?.headCommit], [true, 'orders', machine.headCommit]);
      // The machine sends again and is given the version its snapshot became.
      assert.equal((await store.commitMachine(machine, start.worktreeCommit, 'laptop')).worktreeCommit, landed);
    }
    // A cloud write that landed the same way is not made twice.
    {
      const { store, cloud, write } = await open();
      cloud.losing = true;
      await assert.rejects(write('hours.txt'));
      const landed = cloud.ref;
      cloud.release = 'second';
      assert.deepEqual((await store.finishPendingWrites()).map(result => result.status), ['completed']);
      assert.equal((await store.snapshot())?.worktreeCommit, landed);
    }

    // A base-branch update moves the ref to the branch's own commit, a person's, and stops there.
    const branchCommit = (name: string): RuntimeGitCheckpoint => { const head = oid(name); return { ...start, headCommit: head, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: oid('tree', head), worktreeTree: oid('tree', head) }; };
    {
      const { store, cloud, write, update } = await open(), first = branchCommit('update'), second = branchCommit('later update');
      await assert.rejects(update(first, 'after'));
      // A later update stops before it moves anything: the earlier one is still what the ref holds.
      await assert.rejects(update(second, 'before'));
      assert.equal(await write('hours.txt'), 'completed');
      const after = await store.snapshot();
      assert.deepEqual([after?.worktreeCommit === cloud.ref, after?.headCommit, after?.indexTree], [true, first.headCommit, first.indexTree]);
    }
    // One that stops before the ref moves changes nothing, and a commit nobody here recorded is still refused.
    {
      const { store, moveTo, write, update } = await open(), target = branchCommit('update');
      await assert.rejects(update(target, 'before'));
      assert.equal(await write('hours.txt'), 'completed');
      const kept = await store.snapshot();
      assert.equal(kept?.headCommit, start.headCommit);
      moveTo(target.worktreeCommit, [oid('head')], mina);
      assert.equal(await write('prices.txt'), 'failed');
      assert.equal((await store.snapshot())?.worktreeCommit, kept?.worktreeCommit);
    }
    // A recorded update that never moved the ref does not account for someone else's commit there.
    {
      const { store, moveTo, write, update } = await open();
      await assert.rejects(update(branchCommit('update'), 'before'));
      moveTo(oid('elsewhere'), [oid('head')], mina);
      assert.equal(await write('hours.txt'), 'failed');
      assert.equal((await store.snapshot())?.worktreeCommit, start.worktreeCommit);
    }
    return Response.json({ passed: true });
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CloudFilesRecoveryProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
