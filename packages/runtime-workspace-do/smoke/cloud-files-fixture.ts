import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { Result } from 'better-result';
import { canonicalJson, RuntimeAttachInputSchema, RuntimeAttachmentSchema, RuntimeGitCheckpointSchema, type RuntimeAttachment } from '@gitspace/protocol-runtime';
import { CloudFileStore } from '../src/cloud-files.js';
import { AttachmentStore } from '../src/attachments.js';
import { ArtifactsSnapshotError, type WriteSnapshotInput } from '../src/artifacts.js';
import { collectBytes, GitLfsObjectSchema, type GitLfsStore } from '@gitspace/protocol-workspace';

const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/cloud/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) });
export class CloudFilesProof extends DurableObject {
  async fetch(): Promise<Response> {
    await this.ctx.storage.deleteAll();
    let caches: RuntimeAttachment[] = [], failPush = false, pushes = 0;
    const messages: Array<string | undefined> = [];
    let pause: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
    let loseResponse = false, rejectWrite = false;
    let mergedCheckpoint: typeof checkpoint | undefined, observedMergeBase: typeof checkpoint | undefined;
    const published = new Map<string, typeof checkpoint>();
    const files = new Map<string, string>([['file.txt', 'one\ntwo\nthree'], ['repeat.txt', 'same same']]);
    // Each head commit's `.gitattributes` files; a commit's files never change, so new attributes come with a new head.
    const headAttributes = new Map<string, Map<string, string>>([[checkpoint.headCommit!, new Map()]]);
    const blobs = new Map<string, Blob>();
    let blobReads = 0;
    class UnreadBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> { blobReads++; throw new Error('Unexpected Blob materialization'); }
      override async text(): Promise<string> { blobReads++; throw new Error('Unexpected Blob materialization'); }
    }
    const payloads = new Map<string, Uint8Array>();
    let payloadGets = 0;
    let payloadStream: (() => AsyncIterable<Uint8Array>) | undefined;
    async function* chunks(bytes: Uint8Array) {
      yield bytes.subarray(0, Math.floor(bytes.byteLength / 2));
      yield bytes.subarray(Math.floor(bytes.byteLength / 2));
    }
    const lfs: GitLfsStore = {
      has: async object => payloads.has(object.oid),
      get: async object => {
        payloadGets++;
        if (payloadStream) return payloadStream();
        const bytes = payloads.get(object.oid);
        return bytes ? chunks(bytes) : null;
      },
      put: async (object, source) => { payloads.set(object.oid, await collectBytes(source, object.size)); },
    };
    const retained = new Map<string, typeof checkpoint>();
    let retentionUnavailable = false, retentionCalls = 0;
    const retainLfs = async (value: typeof checkpoint) => {
      retentionCalls++;
      if (retentionUnavailable) throw new Error('Retention unavailable');
      retained.set(value.worktreeCommit, value);
    };
    // Full tree walks and tree diffs of the path list; the changes a machine publication brings, as a diff reports them.
    let pathWalks = 0;
    const pathDiffs: Array<[string, string]> = [];
    let machineChanges: Array<{ path: string; present: boolean }> = [];
    const code = {
      listSnapshotPaths: async () => { pathWalks++; return [...files.keys()].sort(); },
      changedSnapshotPaths: async (_repository: string, before: string, after: string) => { pathDiffs.push([before, after]); return machineChanges; },
      mergeSnapshot: async (input: { machine: typeof checkpoint; base: typeof checkpoint; previous: typeof checkpoint }) => {
        observedMergeBase = input.base;
        if (failPush) return Result.err(new ArtifactsSnapshotError({ operation: 'mergeSnapshot', message: 'lost merge response', certainty: 'unknown' }));
        // Like the provider's checkpoint ref: a write must start from the version the cloud last accepted.
        const recorded = this.ctx.storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
        if (recorded && RuntimeGitCheckpointSchema.parse(JSON.parse(recorded.checkpoint)).worktreeCommit !== input.previous.worktreeCommit) {
          return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'Snapshot conflict: checkpoint ref has advanced', certainty: 'not-published' }));
        }
        return Result.ok(mergedCheckpoint ?? input.machine);
      },
      readFile: async (_repository: string, commit: string, path: string) => {
        const blob = blobs.get(path);
        if (blob) return blob;
        const source = path.endsWith('.gitattributes') ? headAttributes.get(commit) ?? files : files;
        return source.has(path) ? new Blob([source.get(path)!]) : null;
      },
      writeSnapshot: async (input: WriteSnapshotInput) => {
        if (pause) { pause.entered.resolve(); await pause.release.promise; }
        const key = JSON.stringify([input.previous, input.mutations]);
        const existing = published.get(key);
        if (existing) return Result.ok(existing);
        if (rejectWrite) return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'invalid tree entry', certainty: 'not-published' }));
        if (failPush) return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'lost response', certainty: 'unknown' }));
        if (input.mutations.every(mutation => mutation.content !== null && files.get(mutation.path) === new TextDecoder().decode(mutation.content))) {
          if (loseResponse) { loseResponse = false; return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'unchanged response lost', certainty: 'unknown' })); }
          return Result.ok(input.previous);
        }
        pushes++;
        messages.push(input.message);
        for (const mutation of input.mutations) { if (mutation.content === null) files.delete(mutation.path); else files.set(mutation.path, new TextDecoder().decode(mutation.content)); }
        const next = { ...input.previous, worktreeCommit: pushes.toString(16).padStart(40, '0'), worktreeTree: '7'.repeat(40) };
        published.set(key, next);
        if (loseResponse) { loseResponse = false; return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'response lost after push', certainty: 'unknown' })); }
        return Result.ok(next);
      },
    };
    const open = () => new CloudFileStore(this.ctx.storage, { list: () => caches }, code, 'cloud', () => {}, lfs, retainLfs);
    let store = open();
    const invoke = (tool: 'read' | 'write' | 'edit' | 'find' | 'apply_patch', args: unknown, id: string = crypto.randomUUID()) => store.execute({ tool, args, requestId: id, attemptId: id });
    assert.equal((await invoke('read', { path: 'file.txt' })).status, 'failed');
    await this.ctx.storage.put('runtime.code', checkpoint);
    assert.deepEqual((await invoke('read', { path: 'file.txt', offset: 2, limit: 1 })).content, [{ type: 'text', text: 'two\n\n[1 more lines; read again with offset 3]' }]);
    assert.equal((await invoke('read', { path: 'absent' })).status, 'failed');
    assert.equal((await invoke('edit', { path: 'repeat.txt', edits: [{ oldText: 'same', newText: 'other' }] })).status, 'failed');
    assert.equal((await invoke('edit', { path: 'file.txt', edits: [{ oldText: 'one\ntwo', newText: 'other' }, { oldText: 'two', newText: 'overlap' }] })).status, 'failed');
    assert.equal((await invoke('write', { path: '../escape', content: 'bad' })).status, 'failed');
    // The environment definition is validated against its schema before it can land in the working copy.
    const invalidBundle = await invoke('write', { path: '.gitspace/bundle.json', content: JSON.stringify({ version: 1, profiles: 'not-a-record' }) });
    assert.equal(invalidBundle.status, 'failed');
    assert.match(JSON.stringify(invalidBundle.content), /profiles/u);
    assert.equal(files.has('.gitspace/bundle.json'), false);
    const written = await invoke('write', { path: 'new.txt', content: 'written', message: 'Add the new greeting file' }, 'write-once');
    assert.equal(written.status, 'completed');
    assert.deepEqual(await invoke('write', { path: 'new.txt', content: 'written', message: 'Add the new greeting file' }, 'write-once'), written);
    assert.equal(pushes, 1);
    assert.deepEqual(messages, ['Add the new greeting file\n\nGitSpace-Tool: write\n']);
    await assert.rejects(invoke('write', { path: 'new.txt', content: 'different' }, 'write-once'));
    const first = await store.snapshot(); assert(first);
    assert.equal(first.headCommit, checkpoint.headCommit); assert.equal(first.indexCommit, checkpoint.indexCommit);
    await assert.rejects(store.commitMachine(checkpoint, 'f'.repeat(40), 'machine'), /unknown predecessor/);
    const ancestry = () => this.ctx.storage.sql.exec('SELECT * FROM runtime_code_commits ORDER BY commit_id').toArray();
    const beforeNoop = ancestry();
    for (const [tool, args] of [
      ['write', { path: 'new.txt', content: 'written' }],
      ['edit', { path: 'new.txt', edits: [{ oldText: 'written', newText: 'written' }] }],
    ] as const) {
      assert.equal((await invoke(tool, args)).status, 'completed');
      assert.deepEqual(await store.snapshot(), first);
      assert.deepEqual(ancestry(), beforeNoop);
    }
    loseResponse = true;
    await assert.rejects(invoke('write', { path: 'new.txt', content: 'written' }, 'noop-recover'));
    store = open();
    assert.equal((await invoke('write', { path: 'new.txt', content: 'written' }, 'noop-recover')).status, 'completed');
    assert.deepEqual(await store.snapshot(), first);
    assert.deepEqual(ancestry(), beforeNoop);
    assert.equal((await invoke('edit', { path: 'file.txt', edits: [{ oldText: 'two', newText: 'changed' }] })).status, 'completed');
    assert.equal(files.get('file.txt'), 'one\nchanged\nthree');
    assert.equal(messages.at(-1), 'edit file.txt\n\nGitSpace-Tool: edit\n');
    failPush = true;
    await assert.rejects(invoke('write', { path: 'retry.txt', content: 'durable' }, 'retry'));
    const attachments = new AttachmentStore(this.ctx.storage, { seal: async secret => secret, open: async secret => secret, dispatch: async () => { throw new Error('No machine transport in fixture'); } });
    const admission = RuntimeAttachInputSchema.parse({ projectId: 'p', workspaceId: 'cloud', machineId: 'm', generation: 0, checkout: { kind: 'shared', branch: 'main' }, capabilities: ['read', 'write', 'edit'] });
    store = open(); failPush = false;
    // A later wake finishes an uncertain write with the commit it planned; nothing waits for it meanwhile.
    assert.equal(store.hasPendingWrites(), true);
    assert.deepEqual((await store.finishPendingWrites()).map(result => result.status), ['completed']);
    assert.equal(files.get('retry.txt'), 'durable');
    assert.equal(store.hasPendingWrites(), false);
    assert.equal((await invoke('write', { path: 'retry.txt', content: 'durable' }, 'retry')).status, 'completed');
    loseResponse = true;
    await assert.rejects(invoke('write', { path: 'published.txt', content: 'persisted before response' }, 'published'));
    const pushedBeforeRecovery = pushes;
    store = open();
    assert.equal((await invoke('write', { path: 'published.txt', content: 'persisted before response' }, 'published')).status, 'completed');
    assert.equal(pushes, pushedBeforeRecovery);
    rejectWrite = true;
    assert.equal((await invoke('write', { path: 'bad-tree.txt', content: 'reject' })).status, 'failed');
    rejectWrite = false;
    assert.equal((await invoke('write', { path: 'unblocked.txt', content: 'lease released' })).status, 'completed');
    // A snapshot without LFS objects retains nothing: an edit neither waits for nor depends on the project's retention.
    retentionUnavailable = true;
    const retentionCallsBefore = retentionCalls;
    assert.equal((await invoke('write', { path: 'retention-free.txt', content: 'no LFS objects' }, 'retention-free')).status, 'completed');
    assert.equal(retentionCalls, retentionCallsBefore);
    assert.equal(this.ctx.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox').toArray().length, 0);
    retentionUnavailable = false;
    const interrupted: Parameters<CloudFileStore['execute']>[0] = { tool: 'write', args: { path: 'before-prepare.txt', content: 'recovered' }, requestId: 'before-prepare', attemptId: 'before-prepare' };
    this.ctx.storage.sql.exec('INSERT INTO runtime_cloud_files(id,input) VALUES(?,?)', interrupted.attemptId, canonicalJson(interrupted));
    store = open();
    assert.equal((await store.execute(interrupted)).status, 'completed');
    assert.equal(files.get('before-prepare.txt'), 'recovered');
    pause = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const concurrent = invoke('write', { path: 'concurrent.txt', content: 'first' });
    await pause.entered.promise;
    const secondConcurrent = invoke('write', { path: 'concurrent-other.txt', content: 'second' });
    let readSettled = false;
    const readAfterWrite = invoke('read', { path: 'concurrent.txt' }).finally(() => { readSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(readSettled, false, 'A read waits for the writes admitted before it');
    pause.release.resolve(); pause = undefined;
    assert.deepEqual((await Promise.all([concurrent, secondConcurrent])).map(result => result.status), ['completed', 'completed']);
    assert.deepEqual((await readAfterWrite).content, [{ type: 'text', text: 'first' }], 'A read returns the write admitted before it');
    assert.equal(files.get('concurrent.txt'), 'first');
    assert.equal(files.get('concurrent-other.txt'), 'second');
    const attached = (await attachments.attach(admission, true)).attachment;
    const ready = { projectId: attached.projectId, workspaceId: attached.workspaceId, machineId: attached.machineId, attachmentId: attached.attachmentId, generation: attached.generation, commit: checkpoint.worktreeCommit, prerequisitesComplete: true as const, capabilities: attached.capabilities };
    attachments.ready(ready);
    caches = attachments.list();
    assert.equal((await invoke('write', { path: 'owned.txt', content: 'with ready cache' })).status, 'completed');
    const replayPushes = pushes;
    assert.deepEqual(await invoke('write', { path: 'new.txt', content: 'written', message: 'Add the new greeting file' }, 'write-once'), written);
    assert.equal(pushes, replayPushes);
    attachments.detach(attached); caches = attachments.list();
    assert.equal((await invoke('write', { path: 'detached.txt', content: 'with detached cache' })).status, 'completed');
    const afterDetach = await invoke('write', { path: 'after-detach.txt', content: 'resumed' }, 'after-detach');
    assert.equal(afterDetach.status, 'completed');
    assert.deepEqual((await invoke('read', { path: 'after-detach.txt' })).content, [{ type: 'text', text: 'resumed' }]);
    const nextCache = (await attachments.attach(RuntimeAttachInputSchema.parse({ ...admission, machineId: 'machine-b' }), true)).attachment;
    const cloudCheckpoint = await store.snapshot(); assert(cloudCheckpoint);
    attachments.ready({ ...ready, machineId: nextCache.machineId, attachmentId: nextCache.attachmentId, generation: nextCache.generation, commit: cloudCheckpoint.worktreeCommit });
    caches = attachments.list();
    const handoffPushes = pushes;
    assert.deepEqual(await invoke('write', { path: 'after-detach.txt', content: 'resumed' }, 'after-detach'), afterDetach);
    assert.equal(pushes, handoffPushes);
    assert.equal((await invoke('write', { path: 'after-b.txt', content: 'with replacement cache' })).status, 'completed');
    await assert.rejects(attachments.attach(admission, true), /stale/);
    caches = [RuntimeAttachmentSchema.parse({ ...attached, state: 'attaching' })];
    assert.equal((await invoke('write', { path: 'attaching.txt', content: 'with attaching cache' })).status, 'completed');
    caches = [];
    await this.ctx.storage.delete('runtime.code');
    this.ctx.storage.sql.exec('DELETE FROM runtime_code_snapshot');
    this.ctx.storage.sql.exec('DELETE FROM runtime_code_commits');
    const seedEntered = Promise.withResolvers<void>(), seedRelease = Promise.withResolvers<void>();
    const seedingStore = new CloudFileStore(this.ctx.storage, { list: () => caches }, code, 'cloud', () => {}, lfs, retainLfs, async () => { seedEntered.resolve(); await seedRelease.promise; return checkpoint; });
    assert.equal(await seedingStore.snapshot(), null, 'Reading runtime state must not initialize an Artifacts repository');
    const seed = seedingStore.execute({ tool: 'read', args: { path: 'file.txt' }, requestId: 'raced-seed', attemptId: 'raced-seed' });
    await seedEntered.promise;
    caches = [RuntimeAttachmentSchema.parse({ ...attached, state: 'attaching' })];
    seedRelease.resolve();
    assert.equal((await seed).status, 'completed');
    caches = [];
    store = new CloudFileStore(this.ctx.storage, { list: () => caches }, code, 'cloud', () => {}, lfs, retainLfs, async () => checkpoint);
    assert.equal((await invoke('read', { path: 'file.txt' })).status, 'completed');
    assert.equal((await store.snapshot())?.worktreeCommit, checkpoint.worktreeCommit);
    assert.equal((await invoke('write', { path: 'first-cloud.txt', content: 'without prior machine' })).status, 'completed');
    this.ctx.storage.sql.exec('DELETE FROM runtime_code_snapshot');
    this.ctx.storage.sql.exec('DELETE FROM runtime_code_commits');
    const unborn = { ...checkpoint, headCommit: null };
    store = new CloudFileStore(this.ctx.storage, { list: () => caches }, code, 'cloud', () => {}, lfs, retainLfs, async () => unborn);
    assert.equal((await invoke('write', { path: 'unborn.txt', content: 'cloud before attachment' })).status, 'completed');
    const unbornCloud = await store.snapshot(); assert(unbornCloud);
    assert.equal(unbornCloud.headCommit, null);
    assert.equal(unbornCloud.indexCommit, unborn.indexCommit);
    assert.deepEqual((await invoke('read', { path: 'unborn.txt' })).content, [{ type: 'text', text: 'cloud before attachment' }]);
    // A machine's snapshot without LFS objects only releases that machine's pins: it is answered while the project cannot
    // be asked, and the release waits in the outbox.
    retentionUnavailable = true;
    const unattended = retentionCalls;
    await store.commitMachine({ ...unbornCloud, headCommit: 'a'.repeat(40), worktreeCommit: 'b'.repeat(40) }, unbornCloud.worktreeCommit, 'machine');
    assert.equal(retentionCalls, unattended);
    assert.equal(this.ctx.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox').toArray().length, 1);
    retentionUnavailable = false;
    await store.flushRetention();
    assert.equal(retentionCalls, unattended + 1);
    assert.equal(this.ctx.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox').toArray().length, 0);
    assert.equal((await invoke('edit', { path: 'unborn.txt', edits: [{ oldText: 'before', newText: 'after' }] })).status, 'completed');
    assert.equal((await store.snapshot())?.headCommit, 'a'.repeat(40));
    const payload = new TextEncoder().encode('real LFS content\nsecond line');
    const oid = [...new Uint8Array(await crypto.subtle.digest('SHA-256', payload))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const object = GitLfsObjectSchema.parse({ oid, size: payload.length });
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${payload.length}\n`;
    files.set('asset.dat', pointer);
    payloads.set(oid, payload);
    const current = await store.snapshot(); assert(current);
    const lfsHead = 'e1'.repeat(20);
    headAttributes.set(lfsHead, new Map([
      ['.gitattributes', '*.dat filter=lfs\n[attr]large filter=lfs\n*.large large\n"space name.bin" filter=lfs\nliteral\\*.bin filter=lfs\ndeep/**/object.bin filter=lfs\n'],
      ['nested/.gitattributes', '*.bin filter=lfs\nplain.dat -filter\n'],
    ]));
    await store.commitMachine({ ...current, headCommit: lfsHead, worktreeCommit: 'c'.repeat(40), lfs: { objects: [{ ...object, source: 'r2' }], heldBack: [{ path: 'asset.dat', kind: 'modified' }] } }, current.worktreeCommit, 'machine');
    assert.deepEqual((await invoke('read', { path: 'asset.dat' })).content, [{ type: 'text', text: 'real LFS content\nsecond line' }]);
    assert.deepEqual((await invoke('read', { path: 'asset.dat', offset: 2 })).content, [{ type: 'text', text: 'second line' }]);
    files.set('oversized.dat', `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${8 * 1024 * 1024 + 1}\n`);
    const getsBeforeOversized = payloadGets;
    const oversized = await invoke('read', { path: 'oversized.dat' });
    assert.equal(oversized.status, 'failed');
    assert.match(JSON.stringify(oversized.content), /8 MiB.*machine/u);
    assert.equal(payloadGets, getsBeforeOversized, 'Declared oversize must fail before asking the LFS store for a payload');
    let streamedChunks = 0, streamClosed = false;
    payloadStream = async function* () {
      try {
        streamedChunks++; yield payload;
        streamedChunks++; yield new Uint8Array([1]);
        streamedChunks++; yield payload;
      } finally { streamClosed = true; }
    };
    const overflow = await invoke('read', { path: 'asset.dat' });
    assert.equal(overflow.status, 'failed');
    assert.match(JSON.stringify(overflow.content), /verification failed/u);
    assert.doesNotMatch(JSON.stringify(overflow.content), /real LFS content/u);
    assert.equal(streamedChunks, 2, 'Size violation must stop consumption before later payload chunks');
    assert.equal(streamClosed, true, 'Size violation must close the source');
    payloadStream = undefined;
    assert.deepEqual((await invoke('read', { path: 'asset.dat' })).content, [{ type: 'text', text: 'real LFS content\nsecond line' }]);
    const oversizedBlob = new UnreadBlob([new Uint8Array(8 * 1024 * 1024 + 1)]);
    blobs.set('large.txt', oversizedBlob);
    const largeArtifact = await invoke('read', { path: 'large.txt' });
    assert.equal(largeArtifact.status, 'failed');
    assert.match(JSON.stringify(largeArtifact.content), /8 MiB.*machine/u);
    blobs.set('not-a-pointer.txt', new UnreadBlob([new Uint8Array(1025)]));
    assert.equal((await invoke('write', { path: 'not-a-pointer.txt', content: 'replacement' })).status, 'completed');
    // A head commit's files never change, so replaced attributes come with a new head.
    blobs.set('.gitattributes', oversizedBlob);
    const beforeLarge = await store.snapshot(); assert(beforeLarge);
    await store.commitMachine({ ...beforeLarge, headCommit: 'e4'.repeat(20), worktreeCommit: 'e5'.repeat(20) }, beforeLarge.worktreeCommit, 'machine');
    const largeAttributes = await invoke('read', { path: 'asset.dat' });
    assert.equal(largeAttributes.status, 'failed');
    assert.match(JSON.stringify(largeAttributes.content), /8 MiB.*machine/u);
    assert.equal(blobReads, 0, 'Oversized Artifacts and non-candidate pointers must not be materialized');
    blobs.clear();
    const afterLarge = await store.snapshot(); assert(afterLarge);
    await store.commitMachine({ ...afterLarge, headCommit: lfsHead, worktreeCommit: 'e6'.repeat(20) }, afterLarge.worktreeCommit, 'machine');
    payloads.delete(oid);
    const unavailable = await invoke('read', { path: 'asset.dat' });
    assert.equal(unavailable.status, 'failed');
    assert.match(JSON.stringify(unavailable.content), new RegExp(`asset\\.dat.*${payload.length} bytes.*machine.*origin`, 'u'));
    assert.doesNotMatch(JSON.stringify(unavailable.content), /oid sha256/u);
    payloads.set(oid, new TextEncoder().encode('corrupt'));
    assert.match(JSON.stringify((await invoke('read', { path: 'asset.dat' })).content), /verification failed/u);
    payloads.set(oid, payload);
    for (const path of ['asset.dat', 'new.dat', 'nested/new.bin', 'new.large', 'space name.bin', 'literal*.bin', 'deep/a/b/object.bin']) {
      for (const tool of ['write', 'edit'] as const) {
        const result = await invoke(tool, tool === 'write' ? { path, content: 'changed' } : { path, edits: [{ oldText: 'version', newText: 'changed' }] });
        assert.equal(result.status, 'failed');
        assert.match(JSON.stringify(result.content), /machine and commit/u);
      }
    }
    assert.equal((await invoke('write', { path: 'nested/plain.dat', content: 'ordinary' })).status, 'completed');
    assert.equal((await invoke('write', { path: '.gitattributes', content: '*.dat -filter\n*.txt filter=lfs' })).status, 'completed');
    assert.equal((await invoke('write', { path: 'still-lfs.dat', content: 'blocked' })).status, 'failed');
    assert.equal((await invoke('write', { path: 'still-normal.txt', content: 'allowed' })).status, 'completed');
    const beforeFailure = await store.snapshot(); assert(beforeFailure?.lfs);
    assert.deepEqual(beforeFailure.lfs.heldBack, [{ path: 'asset.dat', kind: 'modified' }]);
    failPush = true;
    await assert.rejects(invoke('write', { path: 'pending-retention.txt', content: 'pending' }, 'pending-retention'));
    assert.deepEqual([...retained.values()].at(-1)?.lfs, beforeFailure.lfs);
    assert.deepEqual((await store.snapshot())?.lfs, beforeFailure.lfs);
    failPush = false;
    assert.equal((await invoke('write', { path: 'pending-retention.txt', content: 'pending' }, 'pending-retention')).status, 'completed');
    retentionUnavailable = true;
    // A write keeping the LFS set already retained neither waits for nor depends on the project's retention.
    assert.equal((await invoke('write', { path: 'same-lfs.txt', content: 'same set' }, 'same-lfs')).status, 'completed');
    assert.equal(this.ctx.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox').toArray().length, 0);
    // Objects moving to the origin change the set: the next write is accepted with its retention pending, and a later
    // transition rewrites the pending row.
    await store.reconcileLfsSources([{ ...object, location: { origin: 'https://stale.example/repository.git', endpoint: 'https://stale.example/repository.git/info/lfs' } }]);
    await assert.rejects(invoke('write', { path: 'origin-outbox.txt', content: 'accepted with retention pending' }, 'origin-outbox'), /Retention unavailable/u);
    const location = { origin: 'https://origin.example/repository.git', endpoint: 'https://origin.example/repository.git/info/lfs' };
    await store.reconcileLfsSources([{ ...object, location }]);
    const transitioned = await store.snapshot(); assert(transitioned);
    assert.equal(transitioned.lfs?.objects[0]?.source, 'origin');
    assert.deepEqual(transitioned.lfs?.objects[0]?.location, location);
    const pendingOrigin = this.ctx.storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_lfs_retention_outbox WHERE commit_id=?', transitioned.worktreeCommit).toArray()[0]; assert(pendingOrigin);
    assert.deepEqual(RuntimeGitCheckpointSchema.parse(JSON.parse(pendingOrigin.checkpoint)).lfs?.objects[0], { ...object, source: 'origin', location });
    retentionUnavailable = false;
    const pushesBeforeRetentionRecovery = pushes;
    store = open(); await store.flushRetention();
    assert.deepEqual(retained.get(transitioned.worktreeCommit)?.lfs?.objects[0], { ...object, source: 'origin', location });
    assert.equal((await invoke('write', { path: 'origin-outbox.txt', content: 'accepted with retention pending' }, 'origin-outbox')).status, 'completed');
    assert.equal(pushes, pushesBeforeRetentionRecovery, 'Cold recovery retries retention without republishing');
    assert.equal((await invoke('write', { path: 'after-origin-transition.txt', content: 'retains origin source' })).status, 'completed');
    assert.equal((await store.snapshot())?.lfs?.objects[0]?.source, 'origin');
    assert.deepEqual((await store.snapshot())?.lfs?.objects[0], { ...object, source: 'origin', location });
    const patch = '*** Begin Patch\n*** Add File: indexed/deep.txt\n+indexed\n*** End Patch';
    assert.equal((await invoke('apply_patch', { patch })).status, 'completed');
    assert.deepEqual((await invoke('find', { path: 'indexed', pattern: '**/*.txt' })).content, [{ type: 'text', text: 'indexed/deep.txt' }]);
    store = open();
    assert.deepEqual((await invoke('find', { path: '.', pattern: '**/deep.txt' })).content, [{ type: 'text', text: 'indexed/deep.txt' }]);
    assert.equal((await invoke('apply_patch', { patch: '*** Begin Patch\n*** Delete File: indexed/deep.txt\n*** End Patch' })).status, 'completed');
    assert.deepEqual((await invoke('find', { path: 'indexed', pattern: '*' })).content, [{ type: 'text', text: '' }]);
    // One walk built the list; writes moved it by their own mutations, without walking or diffing the tree.
    assert.equal(pathWalks, 1);
    assert.deepEqual(pathDiffs, []);
    assert.equal((await invoke('apply_patch', { patch: '*** Begin Patch\n*** Update File: asset.dat\n@@\n-version https://git-lfs.github.com/spec/v1\n+changed\n*** End Patch' })).status, 'failed');
    const beforeMergeRecovery = await store.snapshot(); assert(beforeMergeRecovery);
    const uploaded = { ...beforeMergeRecovery, worktreeCommit: 'd'.repeat(40) };
    failPush = true;
    await assert.rejects(store.commitMachine(uploaded, beforeMergeRecovery.worktreeCommit, 'machine'));
    assert(store.lfsRoots().some(root => root.worktreeCommit === uploaded.worktreeCommit));
    failPush = false;
    store = open();
    // The machine retrying the same publication finishes it; durable acceptance needs no second authorization.
    assert.deepEqual(await store.commitMachine(uploaded, beforeMergeRecovery.worktreeCommit, 'machine', () => { throw new Error('Revoked after durable acceptance'); }), uploaded);
    assert.equal((await store.snapshot())?.worktreeCommit, uploaded.worktreeCommit);
    // A machine publication leaves the list behind; the next reader moves it by one diff, not a walk.
    machineChanges = [{ path: 'from-machine.txt', present: true }, { path: 'after-origin-transition.txt', present: false }];
    assert.deepEqual((await invoke('find', { path: '.', pattern: 'from-machine.txt' })).content, [{ type: 'text', text: 'from-machine.txt' }]);
    assert.deepEqual((await invoke('find', { path: '.', pattern: 'after-origin-transition.txt' })).content, [{ type: 'text', text: '' }]);
    assert.equal(pathWalks, 1);
    assert.deepEqual(pathDiffs, [[beforeMergeRecovery.worktreeTree, uploaded.worktreeTree]]);
    machineChanges = [];
    const noncanonical = { ...uploaded, worktreeCommit: 'e'.repeat(40), indexTree: '8'.repeat(40), indexCommit: '9'.repeat(40) };
    mergedCheckpoint = { ...uploaded, worktreeCommit: 'f'.repeat(40) };
    assert.deepEqual(await store.commitMachine(noncanonical, uploaded.worktreeCommit, 'machine'), mergedCheckpoint);
    const followup = { ...noncanonical, worktreeCommit: 'a1'.repeat(20) };
    mergedCheckpoint = undefined;
    await store.commitMachine(followup, noncanonical.worktreeCommit, 'machine');
    assert.deepEqual(observedMergeBase, noncanonical, 'A human edit after upload must merge from the uploaded HEAD/index metadata, not the never-installed accepted snapshot');
    const parallelA = { ...followup, worktreeCommit: 'a2'.repeat(20) }, parallelB = { ...followup, worktreeCommit: 'a3'.repeat(20) };
    const concurrentPublications = await Promise.all([
      store.commitMachine(parallelA, followup.worktreeCommit, 'machine-a'),
      store.commitMachine(parallelB, followup.worktreeCommit, 'machine-b'),
    ]);
    assert.deepEqual(concurrentPublications.map(value => value.worktreeCommit), [parallelA.worktreeCommit, parallelB.worktreeCommit]);
    assert.equal((await store.snapshot())?.worktreeCommit, parallelB.worktreeCommit);
    // A machine publication whose response was lost, then a cloud write: the stored plan is stale, so the machine's
    // retry merges onto the newer cloud version instead of resuming the old plan forever.
    const beforeStranded = await store.snapshot(); assert(beforeStranded);
    const stranded = { ...beforeStranded, worktreeCommit: 'a4'.repeat(20) };
    failPush = true;
    await assert.rejects(store.commitMachine(stranded, beforeStranded.worktreeCommit, 'machine'));
    failPush = false;
    store = open();
    assert.equal((await invoke('write', { path: 'after-stranded.txt', content: 'the cloud moved on' })).status, 'completed');
    const movedOn = await store.snapshot(); assert(movedOn && movedOn.worktreeCommit !== beforeStranded.worktreeCommit);
    mergedCheckpoint = { ...movedOn, worktreeCommit: 'a5'.repeat(20) };
    assert.deepEqual(await store.commitMachine(stranded, beforeStranded.worktreeCommit, 'machine'), mergedCheckpoint);
    assert.deepEqual(observedMergeBase, beforeStranded);
    assert.equal((await store.snapshot())?.worktreeCommit, mergedCheckpoint.worktreeCommit);
    mergedCheckpoint = undefined;
    const strictHead = 'e2'.repeat(20);
    headAttributes.set(strictHead, new Map([['.gitattributes', '[[:alpha:]].bin filter=lfs\n']]));
    const beforeStrict = await store.snapshot(); assert(beforeStrict);
    await store.commitMachine({ ...beforeStrict, headCommit: strictHead, worktreeCommit: 'e3'.repeat(20) }, beforeStrict.worktreeCommit, 'machine');
    const unsupportedPattern = await invoke('write', { path: 'a.bin', content: 'must not bypass LFS policy' });
    assert.equal(unsupportedPattern.status, 'failed');
    assert.match(JSON.stringify(unsupportedPattern.content), /Unsupported HEAD attribute.*machine/u);

    // Split-brain reconciliation (specs/checkpoint-publication.qnt):
    // Rule 1: an earlier machine publication moved the Artifacts ref to `orphanPending` and failed before DO commit;
    // a subsequent newer machine publication hits `Snapshot conflict: checkpoint ref has advanced`, drains the
    // pending publication, and merges cleanly on top of `orphanPending` instead of wedging forever.
    const beforeSplit = await store.snapshot(); assert(beforeSplit);
    let simulatedRef = beforeSplit.worktreeCommit;
    const orphanPending = { ...beforeSplit, headCommit: checkpoint.headCommit, worktreeCommit: 'b1'.repeat(20), worktreeTree: 'b2'.repeat(20) };
    const newerMachine = { ...beforeSplit, headCommit: checkpoint.headCommit, worktreeCommit: 'b3'.repeat(20), worktreeTree: 'b4'.repeat(20) };
    const mergedAfterDrain = { ...newerMachine, worktreeCommit: 'b5'.repeat(20), worktreeTree: 'b6'.repeat(20) };
    const orphanNoPending = { ...mergedAfterDrain, worktreeCommit: 'c1'.repeat(20), worktreeTree: 'c2'.repeat(20) };
    const foreignCommit = 'f9'.repeat(20);
    const splitCommits = new Map<string, { hash: string; treeHash: string; parents: string[]; message: string; author: { name: string; email: string }; committer: { name: string; email: string }; authoredAt: number; committedAt: number }>([
      [orphanNoPending.worktreeCommit, {
        hash: orphanNoPending.worktreeCommit,
        treeHash: orphanNoPending.worktreeTree,
        parents: [mergedAfterDrain.worktreeCommit, mergedAfterDrain.trackedWorktreeCommit, mergedAfterDrain.indexCommit],
        message: 'GitSpace cloud worktree snapshot\n',
        author: { name: 'GitSpace Agent', email: 'agent@gitspace.invalid' },
        committer: { name: 'GitSpace Checkpoint', email: 'checkpoint@gitspace.invalid' },
        authoredAt: 10,
        committedAt: 10,
      }],
      [mergedAfterDrain.indexCommit, {
        hash: mergedAfterDrain.indexCommit,
        treeHash: mergedAfterDrain.indexTree,
        parents: [],
        message: 'index\n',
        author: { name: 'GitSpace Checkpoint', email: 'checkpoint@gitspace.invalid' },
        committer: { name: 'GitSpace Checkpoint', email: 'checkpoint@gitspace.invalid' },
        authoredAt: 9,
        committedAt: 9,
      }],
      [foreignCommit, {
        hash: foreignCommit,
        treeHash: 'f8'.repeat(20),
        parents: [],
        message: 'foreign force push\n',
        author: { name: 'External', email: 'foreign@example.invalid' },
        committer: { name: 'External', email: 'foreign@example.invalid' },
        authoredAt: 11,
        committedAt: 11,
      }],
    ]);
    let failOnceAfterRefAdvance = true;
    const observedSplitPrevious: string[] = [];
    const splitCode = {
      ...code,
      readCommit: async (_repository: string, oid: string) => splitCommits.get(oid) ?? null,
      mergeSnapshot: async (input: { machine: typeof checkpoint; base: typeof checkpoint; previous: typeof checkpoint }) => {
        observedSplitPrevious.push(input.previous.worktreeCommit);
        if (input.machine.worktreeCommit === orphanPending.worktreeCommit) {
          if (simulatedRef === orphanPending.worktreeCommit) return Result.ok(orphanPending);
          simulatedRef = orphanPending.worktreeCommit;
          if (failOnceAfterRefAdvance) {
            failOnceAfterRefAdvance = false;
            return Result.err(new ArtifactsSnapshotError({ operation: 'writeSnapshot', message: 'storage used by invocation null while invocation 1 holds a transaction', certainty: 'unknown' }));
          }
          return Result.ok(orphanPending);
        }
        if (simulatedRef !== input.previous.worktreeCommit) {
          return Result.err(new ArtifactsSnapshotError({
            operation: 'writeSnapshot',
            message: `Snapshot conflict: checkpoint ref has advanced (${input.previous.checkpointRef} is at ${simulatedRef}; this write starts from ${input.previous.worktreeCommit} and publishes ${input.machine.worktreeCommit})`,
            certainty: 'not-published',
          }));
        }
        simulatedRef = mergedAfterDrain.worktreeCommit;
        return Result.ok(mergedAfterDrain);
      },
      writeSnapshot: async (input: WriteSnapshotInput) => {
        if (simulatedRef !== input.previous.worktreeCommit) {
          return Result.err(new ArtifactsSnapshotError({
            operation: 'writeSnapshot',
            message: `Snapshot conflict: checkpoint ref has advanced (${input.previous.checkpointRef} is at ${simulatedRef}; this write starts from ${input.previous.worktreeCommit} and publishes ${'d1'.repeat(20)})`,
            certainty: 'not-published',
          }));
        }
        const next = { ...input.previous, worktreeCommit: 'd2'.repeat(20), worktreeTree: 'd3'.repeat(20) };
        simulatedRef = next.worktreeCommit;
        return Result.ok(next);
      },
    };
    const splitStore = new CloudFileStore(this.ctx.storage, { list: () => caches }, splitCode, 'cloud', () => {}, lfs, retainLfs);
    // Step 1: orphanPending advances simulatedRef, then fails before DO commit.
    await assert.rejects(splitStore.commitMachine(orphanPending, beforeSplit.worktreeCommit, 'machine'));
    assert.equal(simulatedRef, orphanPending.worktreeCommit);
    assert.equal((await splitStore.snapshot())?.worktreeCommit, beforeSplit.worktreeCommit);
    // Step 2: a brand-new machine commit arrives; Rule 1 drains orphanPending and merges newerMachine on top!
    const healed = await splitStore.commitMachine(newerMachine, beforeSplit.worktreeCommit, 'machine');
    assert.equal(healed.worktreeCommit, mergedAfterDrain.worktreeCommit);
    assert.equal((await splitStore.snapshot())?.worktreeCommit, mergedAfterDrain.worktreeCommit);
    assert.equal(observedSplitPrevious.includes(orphanPending.worktreeCommit), true, 'Newer machine commit must merge on top of drained orphanPending');

    // Rule 2a: Artifacts ref advanced to a GitSpace-authored descendant with NO pending row -> adopt & succeed.
    simulatedRef = orphanNoPending.worktreeCommit;
    const afterAdopt = await splitStore.execute({ tool: 'write', args: { path: 'adopted.txt', content: 'after orphan adopt' }, requestId: 'adopt-1', attemptId: 'adopt-1' });
    assert.equal(afterAdopt.status, 'completed');
    assert.equal((await splitStore.snapshot())?.worktreeCommit, 'd2'.repeat(20));

    // Rule 2b: Artifacts ref moved to a FOREIGN commit -> refuse loudly, never clobber!
    const beforeForeign = (await splitStore.snapshot())!.worktreeCommit;
    simulatedRef = foreignCommit;
    const refusedForeign = await splitStore.execute({ tool: 'write', args: { path: 'foreign.txt', content: 'must refuse' }, requestId: 'foreign-1', attemptId: 'foreign-1' });
    assert.equal(refusedForeign.status, 'failed');
    assert.match(JSON.stringify(refusedForeign.content), /Snapshot conflict: checkpoint ref has advanced/u);
    assert.equal((await splitStore.snapshot())?.worktreeCommit, beforeForeign);
    assert.equal(simulatedRef, foreignCommit);
    return Response.json({ passed: true });
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CloudFilesProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
