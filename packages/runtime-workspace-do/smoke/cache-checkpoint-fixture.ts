import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { createModels } from '@earendil-works/pi-ai';
import { RuntimeAttachmentSchema, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, RuntimeSnapshotCommitInputSchema, RuntimeTranscriptSchema } from '@gitspace/protocol-runtime';
import { GitLfsObjectSchema } from '@gitspace/protocol-workspace';
import { SpaceAuthorityDO } from '../../account-worker/src/space-authority.js';
export { UserSettingsDO } from '../../account-worker/src/user-settings.js';
import { createWorkspaceRuntime } from '../src/runtime.js';
import { CloudFileStore } from '../src/cloud-files.js';
import { GitLfsRetention } from '../../account-worker/src/git-lfs-retention.js';
import { Result } from 'better-result';
import { emptyLifecycleState } from '../../protocol-environment/src/lifecycle.js';
import { LifecycleRunSchema } from '../../protocol-environment/src/schema.js';

const identity = RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' });
const unsupported = async (): Promise<never> => { throw new Error('External service forbidden in checkpoint proof'); };
export class CacheCheckpointProof extends SpaceAuthorityDO {
  async fetch(request: Request): Promise<Response> {
    const supplied = RuntimeGitCheckpointSchema.parse(await request.json());
    const empty = new URL(request.url).pathname === '/empty';
    const object = GitLfsObjectSchema.parse({ oid: '1'.repeat(64), size: 17 });
    const otherObject = GitLfsObjectSchema.parse({ oid: '2'.repeat(64), size: 23 });
    const checkpoint = empty ? RuntimeGitCheckpointSchema.parse({ ...supplied, lfs: { objects: [{ ...object, source: 'r2' }], heldBack: [] } }) : supplied;
    let sourceReads = 0;
    let retentionCalls = 0, rejectRetention = false, rejectRelease = false;
    const background: Promise<unknown>[] = [];
    const ledger = new GitLfsRetention(this.ctx.storage);
    const uploader = `machine:${checkpoint.checkpointRef}`;
    if (empty) {
      ledger.retain(`publication:${uploader}`, [object]);
      ledger.retain(`publication:other-machine:${checkpoint.checkpointRef}`, [otherObject]);
    }
    const retainLfs = async (value: typeof checkpoint, publicationId?: string) => {
      retentionCalls++;
      if (rejectRetention) throw new Error('Retention temporarily unavailable');
      ledger.snapshot({ snapshotId: `runtime:${identity.workspaceId}:${value.worktreeCommit}`, workspaceId: identity.workspaceId, kind: 'runtime', objects: value.lfs?.objects ?? [] });
      if (rejectRelease) throw new Error('Publication release temporarily unavailable');
      ledger.release(`publication:${publicationId ?? `runtime:${identity.workspaceId}`}`);
    };
    const models = createModels();
    models.setProvider({
      id: 'fixture', name: 'Checkpoint proof', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture-only' } }) } },
      getModels: () => [{ id: 'fixture', name: 'Checkpoint proof', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 8192, maxTokens: 1024 }],
      stream: () => { throw new Error('Inference forbidden in checkpoint proof'); },
      streamSimple: () => { throw new Error('Inference forbidden in checkpoint proof'); },
    });
    const code = { readFile: unsupported, writeSnapshot: unsupported, mergeSnapshot: async (input: { machine: typeof checkpoint }) => Result.ok(input.machine), listSnapshotPaths: async () => [], changedSnapshotPaths: unsupported, reader: () => ({ readTree: async () => [], readBlob: unsupported, close: async () => {} }) };
    // A search state from before it was keyed by repository becomes the first repository's.
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS code_search_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL, served_commit TEXT, served_tree TEXT, target_commit TEXT, target_tree TEXT, build_queued INTEGER NOT NULL DEFAULT 0, build_indexed INTEGER NOT NULL DEFAULT 0, failure TEXT, failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, running_since INTEGER)');
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO code_search_state(singleton,generation,served_commit) VALUES(1,3,'served')");
    const runtime = await createWorkspaceRuntime({
      storage: this.ctx.storage, identity, models, model: { provider: 'fixture', modelId: 'fixture' },
      code,
      lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs,
      initialCheckpoint: async () => { sourceReads++; return empty ? null : checkpoint; },
      tools: { images: { store: async image => image, load: async image => image }, invoke: unsupported, prepareBrowser: unsupported, takeoverTab: unsupported, lifecycleApproval: unsupported, instructions: async () => '', preflight: unsupported },
      operations: { execute: unsupported, reconcile: unsupported, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: unsupported },
      retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
      onReport: error => { throw error; }, admitInference: unsupported, bindInferenceConversation: async () => undefined, refuseRequest: unsupported,
      session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported },
      attachments: { seal: async secret => secret, open: async secret => secret, dispatch: unsupported },
      waitUntil: promise => { background.push(promise); this.ctx.waitUntil(promise); }, schedule: async () => {},
    });
    assert.deepEqual(this.ctx.storage.sql.exec('SELECT repo,singleton,generation,served_commit FROM code_search_state').toArray(), [{ repo: '', singleton: 1, generation: 3, served_commit: 'served' }]);
    // Use the real durable runtime without bootstrapping provider/inference adapters.
    Object.defineProperty(this, 'runtime', { value: Promise.resolve(runtime) });
    await this.runtimeSnapshot(identity);
    await this.runtimeCodeCheckpoint(identity);
    assert.equal(sourceReads, 0, 'Read-only runtime access must not consult Artifacts');
    const repository: ArtifactsRepo = {
      [Symbol.dispose]() {}, createToken: unsupported, revokeToken: unsupported, listTokens: unsupported, fork: unsupported, readBlob: unsupported, readFile: unsupported, log: async () => [],
      info: async () => ({ id: 'proof', name: 'proof', description: null, defaultBranch: 'main', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/workspace.git' }),
      readCommit: async hash => ({ hash, treeHash: checkpoint.worktreeTree, parents: [], message: 'proof', author: { name: 'Proof', email: 'proof@example.invalid' }, committer: { name: 'Proof', email: 'proof@example.invalid' }, authoredAt: 1, committedAt: 1 }),
      readTree: async () => [],
    };
    this.env.ARTIFACTS = { get: async () => repository, create: unsupported, import: unsupported, list: unsupported, delete: unsupported };
    const result = await this.runtimeCacheAttachmentRequest({ ...identity, machineId: 'machine', requestId: 'first-cache' }, { principalId: this.env.ACCOUNT_ID, via: null, deviceId: null });
    const assignment = (await this.runtimeAssignments({ ...identity, machineId: 'machine' })).assignments[0];
    assert(assignment);
    if (empty) {
      assert.equal(assignment.checkpoint, null);
      const publication = RuntimeSnapshotCommitInputSchema.parse({ ...identity, attachmentId: result.attachment.attachmentId, generation: result.attachment.generation, checkpoint, previousWorktreeCommit: null });
      await assert.rejects(runtime.snapshotCommit({ ...publication, generation: publication.generation + 1 }));
      await assert.rejects(runtime.snapshotCommit({ ...publication, previousWorktreeCommit: checkpoint.worktreeCommit }));
      assert.equal(retentionCalls, 0, 'Rejected generations and predecessors must not retain inventory');
      rejectRetention = true;
      await assert.rejects(runtime.snapshotCommit(publication), /Retention temporarily unavailable/u);
      assert.deepEqual(await runtime.cloudFiles.snapshot(), checkpoint, 'Acceptance survives retention failure');
      rejectRetention = false;
      rejectRelease = true;
      const recover = () => new CloudFileStore(this.ctx.storage, runtime.attachments, code, identity.workspaceId, () => {}, { has: unsupported, get: unsupported, put: unsupported }, retainLfs);
      await assert.rejects(recover().flushRetention(), /Publication release temporarily unavailable/u);
      rejectRelease = false;
      // Reconstruct without a machine retry: acceptance followed by response loss must drain on its own.
      await recover().flushRetention();
      await runtime.snapshotCommit(publication);
      await runtime.snapshotCommit(publication);
      // A commit naming a repository outside the workspace is refused, through the workspace object too.
      for (const target of [(commit: typeof publication) => this.runtimeSnapshotCommit(commit), (commit: typeof publication) => runtime.snapshotCommit(commit)]) await assert.rejects(target({ ...publication, repoId: 'lib' }), /Repository lib is not in the workspace/u);
      // The first repository's last retained LFS set is its row under the empty key.
      assert.deepEqual(this.ctx.storage.sql.exec<{ repo: string; singleton: number | null; lfs: string }>('SELECT repo,singleton,lfs FROM runtime_lfs_retention_last').toArray().map(row => [row.repo, row.singleton, JSON.parse(row.lfs).objects.length]), [['', 1, 1]]);
      ledger.retain(`publication:second-machine:${checkpoint.checkpointRef}`, [object]);
      const duplicate = recover();
      await duplicate.commitMachine(checkpoint, checkpoint.worktreeCommit, 'second-machine');
      await duplicate.commitMachine(checkpoint, checkpoint.worktreeCommit, 'second-machine');
      await recover().flushRetention();
      await assert.rejects(runtime.snapshotCommit({ ...publication, checkpoint: { ...checkpoint, checkpointRef: 'refs/gitspace/unknown' }, previousWorktreeCommit: 'f'.repeat(40) }), /unknown predecessor/u);
    } else assert.deepEqual(assignment.checkpoint, checkpoint, 'First assignment must restore canonical source without prior cloud file execution');
    const lfsRestored = [{ path: 'modified.bin', outcome: 'committed' as const }, { path: 'added.bin', outcome: 'omitted' as const }];
    const ready = { ...identity, machineId: 'machine', attachmentId: result.attachment.attachmentId, generation: result.attachment.generation, commit: checkpoint.worktreeCommit, prerequisitesComplete: true, capabilities: result.attachment.capabilities, lfsRestored };
    assert.equal((await this.runtimeAttachmentReady(ready)).attachment.state, 'ready');
    assert.deepEqual(await runtime.cloudFiles.snapshot(), checkpoint);
    const root = (await runtime.snapshot()).conversations.find(item => item.parentId === null); assert(root);
    await this.runtimeAttachmentReady(ready);
    const messages = RuntimeTranscriptSchema.parse(await (await runtime.transcript(root.id)).json()).filter(event => JSON.stringify(event.payload).includes('LFS handoff'));
    assert.equal(messages.length, 1);
    assert.match(JSON.stringify(messages[0]!.payload), /modified\.bin: restored committed content/u);
    assert.match(JSON.stringify(messages[0]!.payload), /added\.bin: omitted/u);
    assert.match(JSON.stringify(messages[0]!.payload), /remain on the previous machine/u);
    const lease = { ...identity, machineId: result.attachment.machineId, attachmentId: result.attachment.attachmentId, generation: result.attachment.generation };
    // A snapshot without LFS objects is answered with its release still to be told; the workspace tells it by itself.
    const { lfs: _lfs, ...plain } = supplied, told = retentionCalls, underway = background.length;
    await runtime.snapshotCommit(RuntimeSnapshotCommitInputSchema.parse({ ...identity, attachmentId: lease.attachmentId, generation: lease.generation, checkpoint: { ...plain, worktreeCommit: 'd'.repeat(40) }, previousWorktreeCommit: checkpoint.worktreeCommit }));
    await Promise.all(background.slice(underway));
    assert.equal(retentionCalls, told + 1, 'The release is told once');
    assert.equal(this.ctx.storage.sql.exec('SELECT commit_id FROM runtime_lfs_retention_outbox').toArray().length, 0, 'Nothing is left to tell');
    runtime.attachments.detach(lease);
    assert.equal((await runtime.attachments.assignments(lease.machineId)).length, 0, 'Detached cache disappears from assignments');
    return Response.json({ passed: true });
  }
}
export class CheckpointMetadata extends DurableObject {
  getProject() { return { id: identity.projectId, lifecycle: 'active', baseBranch: 'main', repositoryReference: null }; }
  listWorkspaces() { return [{ id: identity.workspaceId, projectId: identity.projectId, branch: 'main', lifecycle: 'active' }]; }
  getWorkspace(workspaceId: string) { return this.listWorkspaces().find(workspace => workspace.id === workspaceId) ?? null; }
  workspaceSeed(workspaceId: string) {
    const workspace = this.getWorkspace(workspaceId);
    return { project: { ...this.getProject(), revision: 1 }, workspace: workspace ? { ...workspace, kind: 'worktree', phase: 'plan', revision: 1 } : null };
  }
  attachMachineWorkspace() { return { connected: true }; }
  detachMachineWorkspace() {}
  getMachine() { return { id: 'machine', desiredState: 'online' }; }
  machineAdmission() { return { label: 'machine', owner: null, workspaces: [], tasks: [] }; }
  machineReports() { return {}; }
  async fetch(request: Request) {
    const attachment = RuntimeAttachmentSchema.parse(await request.json());
    await this.ctx.storage.put('attachment', attachment);
    return new Response('saved');
  }
  async getLifecycleState() {
    const state = emptyLifecycleState(identity.projectId, identity.workspaceId);
    const stored = await this.ctx.storage.get('attachment');
    if (stored === undefined) return state;
    const attachment = RuntimeAttachmentSchema.parse(stored);
    state.runs = ['machine/prepare', 'checks', 'workspace/materialize'].map(phase => LifecycleRunSchema.parse({
      id: `attachment:${attachment.attachmentId}:${attachment.generation}:${phase}`,
      projectId: identity.projectId, spaceId: identity.workspaceId, phase, status: 'succeeded', profile: 'default', machineId: attachment.machineId,
      generation: null, attachment: { attachmentId: attachment.attachmentId, generation: attachment.generation }, executionHashes: [], terminalName: null,
      results: [], output: '', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), cancelRequestedAt: null, failure: null, incidents: [],
    }));
    return state;
  }
}
export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<CacheCheckpointProof> }) { return env.PROOF.getByName(new URL(request.url).pathname).fetch(request); } };
