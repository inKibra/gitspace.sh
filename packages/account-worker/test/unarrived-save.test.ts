import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { MemoryArtifacts } from '../../runtime-workspace-do/smoke/memory-artifacts.js';
import { SpaceAuthorityDO } from '../src/index.js';

/** A machine's save whose commits Artifacts does not have, with the real workspace object and its runtime over an
 * Artifacts that unpacks what it is sent. */
const machineId = 'counter-laptop', projectId = 'unarrived-project';
const menu = { 'hours.txt': 'Mon to Sat\n', 'menu.txt': 'Bread\n' };

beforeEach(async () => {
  const repository = { id: 'unarrived', name: 'unarrived', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/work.git' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(49)) });
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({
    id: machineId, label: 'Counter laptop', state: 'offline', rpcEndpoint: `/tunnel/${machineId}/rpc`, kind: 'physical', provider: 'physical',
    notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
  });
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await project.bootstrap({ id: projectId, name: 'Oven Ops', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
  await project.setProjectLifecycle(created.revision, 'active');
});
afterEach(() => { vi.restoreAllMocks(); });

const UNARRIVED = 'MachinePublicationRejected: The files did not reach the cloud: Artifacts does not hold the commits of this snapshot';
const refusal = (saving: Promise<unknown>) => saving.then(() => null, (error: unknown) => String(error));

/** A new workspace of the project, its object opened as often as `use` asks: each time as after a restart. */
async function withWorkspace(workspaceId: string, use: (at: {
  artifacts: MemoryArtifacts; start: RuntimeGitCheckpoint; open: () => SpaceAuthorityDO; pending: () => number;
  attach: (workspace: SpaceAuthorityDO) => Promise<(checkpoint: RuntimeGitCheckpoint, workspace?: SpaceAuthorityDO) => Promise<{ checkpoint: RuntimeGitCheckpoint }>>;
}) => Promise<void>): Promise<void> {
  const identity = { projectId, workspaceId };
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const artifacts = await MemoryArtifacts.open(), start = await artifacts.start(workspaceId, menu);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(start);
  const reach = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => String(input).startsWith('https://artifacts.invalid/') ? artifacts.request(String(input), init) : reach(input, init));
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), async (_instance: SpaceAuthorityDO, state) => use({
    artifacts, start,
    open: () => new SpaceAuthorityDO(state, { ...env, ARTIFACTS: artifacts.binding }),
    pending: () => state.storage.sql.exec('SELECT id FROM runtime_machine_publications WHERE pending IS NOT NULL').toArray().length,
    attach: async opened => {
      const { attachment } = await opened.runtimeCacheAttachmentRequest({ ...identity, machineId }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null });
      return (checkpoint, workspace = opened) => workspace.runtimeSnapshotCommit({ ...identity, attachmentId: attachment.attachmentId, generation: attachment.generation, checkpoint, previousWorktreeCommit: start.worktreeCommit });
    },
  }));
}

describe('a machine\'s save whose commits did not arrive', () => {
  for (const [name, stops, restarts] of [
    ['is refused', false, false],
    ['is refused, and the workspace restarts', false, true],
    ['is cut off by a restart before it is refused', true, true],
  ] as const) it(`${name}: it holds up neither the agent nor the machine, and goes through once they arrived`, async () => {
    const workspaceId = `unarrived-${stops ? 'cut' : restarts ? 'again' : 'once'}`;
    await withWorkspace(workspaceId, async ({ artifacts, open, pending, attach }) => {
      let workspace = open();
      const first = await attach(workspace), save = (checkpoint: RuntimeGitCheckpoint) => first(checkpoint, workspace);
      const lost = await artifacts.machine(menu, { ...menu, 'soup.txt': 'Leek\n' }, 'lost');

      if (stops) {
        artifacts.silent = true;
        // Never answered: the object it was asked of is gone.
        void save(lost.checkpoint);
        await vi.waitFor(() => { expect(pending()).toBe(1); });
      } else {
        expect.soft(await refusal(save(lost.checkpoint))).toBe(UNARRIVED);
        expect.soft(pending()).toBe(0);
      }
      if (restarts) {
        // The first start is a minute old: a second one is no crash.
        workspace['starts'].settled();
        workspace = open();
        artifacts.silent = false;
      }

      // The agent's next edit, made without the machine.
      const runtime = await workspace['getRuntime']({ projectId, workspaceId });
      const edit = await runtime.cloudFiles.execute({ tool: 'write', args: { path: 'hours.txt', content: 'Every day\n' }, requestId: 'edit', attemptId: 'edit' });
      expect.soft(edit.status).toBe('completed');
      // The machine's next save, of other files, still made from the version it has.
      const next = await artifacts.machine(menu, { ...menu, 'tables.txt': 'Six\n' }, 'next');
      await next.arrive();
      const saved = await save(next.checkpoint);
      expect.soft(await artifacts.files(saved.checkpoint.worktreeCommit)).toEqual({ 'hours.txt': 'Every day\n', 'menu.txt': 'Bread\n', 'tables.txt': 'Six\n' });
      // The same save again: still missing, then there.
      expect.soft(await refusal(save(lost.checkpoint))).toBe(UNARRIVED);
      expect.soft(pending()).toBe(0);
      await lost.arrive();
      const late = await save(lost.checkpoint);
      expect.soft(await artifacts.files(late.checkpoint.worktreeCommit)).toEqual({ 'hours.txt': 'Every day\n', 'menu.txt': 'Bread\n', 'soup.txt': 'Leek\n', 'tables.txt': 'Six\n' });
      expect.soft(late.checkpoint.conflicts ?? []).toEqual([]);
      expect.soft(pending()).toBe(0);
    });
  });

  it('stays uncertain when an earlier attempt was sent: that one may have landed, and stands once it is known', async () => {
    await withWorkspace('unarrived-landed', async ({ artifacts, start, open, pending, attach }) => {
      const save = await attach(open()), sent = await artifacts.machine(menu, { ...menu, 'soup.txt': 'Leek\n' }, 'sent');
      await sent.arrive();
      artifacts.losesAnswer = true;
      expect(await refusal(save(sent.checkpoint))).toContain('CloudPublicationUncertain');
      artifacts.losesAnswer = false;
      artifacts.lacks = sent.checkpoint.worktreeCommit;
      expect(await refusal(save(sent.checkpoint))).toContain('CloudPublicationUncertain');
      expect(pending()).toBe(1);
      artifacts.lacks = undefined;
      const landed = await save(sent.checkpoint);
      expect(await artifacts.files(landed.checkpoint.worktreeCommit)).toEqual({ ...menu, 'soup.txt': 'Leek\n' });
      expect(landed.checkpoint.worktreeCommit).not.toBe(start.worktreeCommit);
      expect(pending()).toBe(0);
    });
  });
});
