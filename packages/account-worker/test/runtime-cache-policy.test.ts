import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64, signCredentialAuthorityGrant } from '@gitspace/protocol';
import { ArtifactsCodeStore, ArtifactsSnapshotError } from '@gitspace/runtime-workspace-do';
import { RuntimeAssignmentsResultSchema, RuntimeGitCheckpointSchema, type RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { Result } from 'better-result';
import { afterEach, expect, it, vi } from 'vitest';
import { tenantRootPrivateKey } from './setup.js';

afterEach(() => vi.restoreAllMocks());

/** `repositories`: the workspace's list (one at `.` when omitted); `features`: what the machine reports before it asks
 * for its attachment. */
async function cacheFixture(initial: RuntimeGitCheckpoint | null = null, repositories?: WorkspaceRepository[], features?: string[]) {
  const userId = env.ACCOUNT_ID;
  const projectId = 'cache-policy-project';
  const workspaceId = 'cache-policy-workspace';
  const machineId = 'cache-machine';
  const repository = { id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/workspace.git' };
  // Only the external Artifacts service is replaced; the workspace has not published code yet.
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  // `initial` is the first repository's checkpoint; any other repository has none to start from.
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockImplementation(async name => name === `workspace-${workspaceId}` ? initial : null);
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(19)) });
  await vault.registerDevice(signCredentialAuthorityGrant({
    version: 1, userId, machineId, generation: 1, capabilities: ['space.control'],
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(new Uint8Array(32).fill(41))),
    exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(new Uint8Array(32).fill(37))),
  }, tenantRootPrivateKey));
  await env.FLEET_CATALOG.getByName(userId).putMachine({ id: machineId, label: 'Cache machine', kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
  const project = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const created = await project.bootstrap({ id: projectId, name: 'Cache policy', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
  await project.setProjectLifecycle(created.revision, 'active');
  await project.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Cached', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0, ...(repositories ? { repositories } : {}) });
  if (features) await env.TENANT_RELEASES.getByName(userId).machineProtocol(machineId, { version: null, platform: 'linux-x64', features });
  const authority = env.SPACE_AUTHORITY.getByName(`${userId}:${workspaceId}`);
  const { attachment } = await authority.runtimeCacheAttachmentRequest({ projectId, workspaceId, machineId, requestId: 'attach-cache' }, { principalId: userId, via: null, deviceId: null });
  return { userId, projectId, workspaceId, machineId, authority, attachment };
}

it('lists an existing cache after a failed publication', async () => {
  const { projectId, workspaceId, machineId, authority, attachment } = await cacheFixture();
  const checkpoint = RuntimeGitCheckpointSchema.parse({
    checkpointRef: 'refs/gitspace/spaces/cache-policy-workspace/native/1', branch: 'main',
    headCommit: '1'.repeat(40), indexCommit: '1'.repeat(40), trackedWorktreeCommit: '1'.repeat(40),
    worktreeCommit: '1'.repeat(40), indexTree: '2'.repeat(40), worktreeTree: '2'.repeat(40),
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockResolvedValue({
    hash: checkpoint.worktreeCommit, treeHash: checkpoint.worktreeTree, parents: [], message: 'Initial cache',
    author: { name: 'Fixture', email: 'fixture@example.invalid' }, committer: { name: 'Fixture', email: 'fixture@example.invalid' }, authoredAt: 0, committedAt: 0,
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'mergeSnapshot').mockResolvedValue(Result.err(new ArtifactsSnapshotError({
    operation: 'writeSnapshot', certainty: 'not-published', message: 'Snapshot provider unavailable',
  })));
  await runInDurableObject(authority, async instance => {
    await expect(instance.runtimeSnapshotCommit({ projectId, workspaceId, attachmentId: attachment.attachmentId, generation: attachment.generation, checkpoint, previousWorktreeCommit: null })).rejects.toThrow('Snapshot provider unavailable');
  });
  const assignments = await authority.runtimeAssignments({ projectId, workspaceId, machineId });
  expect(assignments.assignments.map(item => item.grant.attachment.attachmentId)).toEqual([attachment.attachmentId]);
});

it('an attachment offers its machine\'s platform to a tool\'s needs once the machine reports it, from the next assignment read', async () => {
  const { projectId, workspaceId, machineId, authority, attachment } = await cacheFixture();
  expect(attachment.capabilities).not.toContain('darwin');
  await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineProtocol(machineId, { version: null, platform: 'darwin-arm64' });
  const { assignments } = await authority.runtimeAssignments({ projectId, workspaceId, machineId });
  expect(assignments[0]?.grant.attachment.capabilities).toEqual(expect.arrayContaining(['bash', 'darwin-arm64', 'darwin', 'macos', 'arm64']));
});

it('answers a machine\'s assignment read for an idle workspace without opening its runtime', async () => {
  const checkpoint = RuntimeGitCheckpointSchema.parse({
    checkpointRef: 'refs/gitspace/spaces/cache-policy-workspace/native/1', branch: 'main',
    headCommit: '1'.repeat(40), indexCommit: '1'.repeat(40), trackedWorktreeCommit: '1'.repeat(40),
    worktreeCommit: '1'.repeat(40), indexTree: '2'.repeat(40), worktreeTree: '2'.repeat(40),
  });
  const { projectId, workspaceId, machineId, authority, attachment } = await cacheFixture(checkpoint);
  vi.spyOn(ArtifactsCodeStore.prototype, 'info').mockResolvedValue({ id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/workspace.git' });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockResolvedValue({
    hash: checkpoint.worktreeCommit, treeHash: checkpoint.worktreeTree, parents: [], message: 'Checkpoint',
    author: { name: 'Fixture', email: 'fixture@example.invalid' }, committer: { name: 'Fixture', email: 'fixture@example.invalid' }, authoredAt: 0, committedAt: 0,
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readTree').mockResolvedValue([]);
  // The object restarts, as an idle workspace's does: nothing has opened its runtime since.
  await runInDurableObject(authority, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
  const restarted = env.SPACE_AUTHORITY.get(authority.id);
  const { assignments } = await restarted.runtimeAssignments({ projectId, workspaceId, machineId });
  expect(assignments.map(item => [item.grant.attachment.attachmentId, item.source?.commit])).toEqual([[attachment.attachmentId, checkpoint.worktreeCommit]]);
  expect(assignments[0]?.grant.executionSecret).toBeTruthy();
  await runInDurableObject(restarted, instance => { expect(instance['runtime']).toBeUndefined(); });
});

it('assigns a workspace of subfolder repositories only to a machine reporting repositories, from its own read and the machine-wide one', async () => {
  const checkpoint = RuntimeGitCheckpointSchema.parse({
    checkpointRef: 'refs/gitspace/spaces/cache-policy-workspace/native/1', branch: 'main',
    headCommit: '1'.repeat(40), indexCommit: '1'.repeat(40), trackedWorktreeCommit: '1'.repeat(40),
    worktreeCommit: '1'.repeat(40), indexTree: '2'.repeat(40), worktreeTree: '2'.repeat(40),
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'info').mockResolvedValue({ id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/workspace.git' });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockResolvedValue({
    hash: checkpoint.worktreeCommit, treeHash: checkpoint.worktreeTree, parents: [], message: 'Checkpoint',
    author: { name: 'Fixture', email: 'fixture@example.invalid' }, committer: { name: 'Fixture', email: 'fixture@example.invalid' }, authoredAt: 0, committedAt: 0,
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readTree').mockResolvedValue([]);
  const repositories = [{ repoId: 'api', path: 'api' }, { repoId: 'web', path: 'web' }];
  const { userId, projectId, workspaceId, machineId, authority, attachment } = await cacheFixture(checkpoint, repositories, ['repositories']);
  const fleet = env.FLEET_CATALOG.getByName(userId);
  const assigned = async () => ({
    workspace: (await authority.runtimeAssignments({ projectId, workspaceId, machineId })).assignments.map(item => item.grant.attachment.attachmentId),
    machine: (await fleet.machineAssignments(machineId)).assignments.filter(item => item.grant.attachment.workspaceId === workspaceId).map(item => item.grant.attachment.attachmentId),
  });
  expect(await assigned()).toEqual({ workspace: [attachment.attachmentId], machine: [attachment.attachmentId] });
  // The machine reports no features now, as one running an older release does.
  await env.TENANT_RELEASES.getByName(userId).machineProtocol(machineId, { version: null, platform: 'linux-x64' });
  expect(await assigned()).toEqual({ workspace: [], machine: [] });
  await runInDurableObject(authority, async instance => {
    await expect(instance.runtimeCacheAttachmentRequest({ projectId, workspaceId, machineId, requestId: 'attach-again' }, { principalId: userId, via: null, deviceId: null })).rejects.toThrow(`Machine ${machineId} does not offer repositories, which this workspace's repository layout needs; update GitSpace on it`);
  });
});

it('sends a second repository that could not be read at the first try: from where its creation left it, else with the machine\'s next read', async () => {
  const at = (digit: string) => RuntimeGitCheckpointSchema.parse({
    checkpointRef: 'refs/gitspace/spaces/cache-policy-workspace/checkpoints', branch: 'main',
    headCommit: digit.repeat(40), indexCommit: digit.repeat(40), trackedWorktreeCommit: digit.repeat(40), worktreeCommit: digit.repeat(40), indexTree: '9'.repeat(40), worktreeTree: '9'.repeat(40),
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'info').mockResolvedValue({ id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/workspace.git' });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'readTree').mockResolvedValue([]);
  const { projectId, workspaceId, machineId, authority } = await cacheFixture(at('1'), [{ repoId: 'api', path: 'api' }, { repoId: 'web', path: 'web' }], ['repositories']);
  const sent = async () => RuntimeAssignmentsResultSchema.parse(await authority.runtimeAssignments({ projectId, workspaceId, machineId })).assignments[0]?.source?.checkouts?.map(item => [item.repoId, item.commit]);
  // Neither its branch nor its checkpoint ref answers.
  expect(await sent()).toEqual([['api', '1'.repeat(40)]]);
  // Its branch still doesn't, but the checkpoint ref its creation wrote does.
  const read = vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockImplementation(async (_name, _workspaceId, _branch, _source, recovery) => recovery?.recoverFromCheckpointRef ? at('2') : null);
  expect(await sent()).toEqual([['api', '1'.repeat(40)], ['web', '2'.repeat(40)]]);
  // The first repository's source commit is no commit of this one.
  expect(read.mock.calls.every(([, , , , recovery]) => !recovery?.fallbackCommit)).toBe(true);
  read.mockClear();
  await sent();
  expect(read).not.toHaveBeenCalled();
});
