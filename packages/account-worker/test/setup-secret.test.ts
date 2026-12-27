// Setup that stopped for want of a secret goes on once somebody saves it, in every workspace it stopped, whoever holds
// them; and a failed setup step somebody runs again shows that run, so what waited for a person goes.
import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { executionHash, type LifecycleActor } from '@gitspace/protocol-environment';
import { RuntimeAttachmentSchema, RuntimeLifecycleDispatchArgumentsSchema, type RuntimeCacheObservation } from '@gitspace/protocol-runtime';
import { RuntimeHeartbeatInputSchema } from '@gitspace/protocol-runtime/machine-controls';
import { beforeAll, expect, it, vi } from 'vitest';
import { client, project, rpc } from './assistant-fixtures.js';
import { index, workspaces } from './board-fixtures.js';

beforeAll(async () => {
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
});

const checkpoint = { checkpointRef: 'refs/gitspace/checkpoints', headCommit: '1'.repeat(40), branch: 'main', indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) };
type Step = RuntimeCacheObservation['setup'][number];

/** A workspace attached to a machine whose `workspace/materialize` failed with `error`; the machine claims each run it is
 * sent on that attachment, as its lifecycle tool does. */
async function stopped(projectId: string, workspaceId: string, error: string) {
  const identity = { projectId, workspaceId }, machineId = 'desk', attachmentId = crypto.randomUUID();
  const runId = `attachment:${attachmentId}:1:workspace/materialize`;
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putArtifactScope({ id: `artifacts-${workspaceId}`, workspaceId, expectedGeneration: 0, generation: 0, manifestHash: null, committedAt: new Date().toISOString() });
  await space.runtimeSnapshot(identity);
  const machine: LifecycleActor = { actorId: machineId, machineId, kind: 'machine', lifecycleControl: false, attachment: { attachmentId, generation: 1 } };
  const script = 'npm ci\n', hash = await executionHash({ kind: 'script', command: script });
  await space.mutateLifecycleState(identity, { op: 'configure', bundleJson: JSON.stringify({ version: 1, profiles: { base: {} } }), executions: [{ id: 'install', kind: 'script', label: 'Install', command: script, hash, phase: 'workspace/materialize', fileName: 'install.sh', content: script }] }, machine);
  await space.mutateLifecycleState(identity, { op: 'approval', scope: 'workspace', executionHash: hash, approved: true }, { actorId: 'browser', machineId: 'browser', kind: 'browser', lifecycleControl: true });
  const failed: Step = { phase: 'workspace/materialize', state: 'failed', runId, error };
  const cache: RuntimeCacheObservation = { state: 'live', platform: 'linux', lastSyncAt: null, unsent: 0, syncProblem: null, setup: [failed] };
  const attachment = RuntimeAttachmentSchema.parse({ ...identity, attachmentId, machineId, generation: 1, state: 'ready', checkout: { kind: 'shared', branch: 'main' }, capabilities: [], updatedAt: new Date().toISOString(), online: true, cache });
  const sent: string[] = [];
  await runInDurableObject(space, async (instance, state) => {
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', attachmentId, JSON.stringify(attachment), 'fixture');
    const runtime = await instance['runtime'];
    if (!runtime) throw new Error('Workspace runtime did not open');
    vi.spyOn(runtime.cloudFiles, 'initializeSnapshot').mockResolvedValue(checkpoint);
    vi.spyOn(runtime.attachments, 'execute').mockImplementation(async (dispatch) => {
      const request = RuntimeLifecycleDispatchArgumentsSchema.parse(dispatch.args);
      sent.push(request.runId);
      const claimed = await instance.mutateLifecycleState(identity, { op: 'claim', runId: request.runId, phase: request.phase, profile: 'base', executionHashes: [hash], generation: null, rerun: true, attachment: { attachmentId, generation: 1 } }, machine);
      if (claimed.status === 'error') throw new Error(claimed.failure.message);
      return { status: 'completed', requestId: dispatch.requestId, attemptId: dispatch.attemptId, content: [{ type: 'text', text: JSON.stringify(claimed.state.runs.find((run) => run.id === request.runId)) }] };
    });
    runtime.publish();
  });
  return {
    runId, sent: () => [...sent],
    waits: async () => (await index().projectWorkspaceStatuses(projectId))[workspaceId]?.waiting.items.map((item) => item.title) ?? [],
    run: async (id: string) => { expect(await space.runtimeEnvironmentRun({ ...identity, machineId, principalId: null, request: { runId: id, phase: 'workspace/materialize', rerun: true } })).toMatchObject({ status: 'ok' }); },
    finish: (id: string, status: 'succeeded' | 'failed') => runInDurableObject(space, async (instance) => {
      await instance.mutateLifecycleState(identity, { op: 'start', runId: id }, machine);
      await instance.mutateLifecycleState(identity, { op: 'finish', runId: id, status, exitCode: status === 'succeeded' ? 0 : 1, results: [], output: '', bindings: {}, ...(status === 'failed' ? { failure: { code: 'ExecutionFailed' as const, message: 'npm ci ended with 1', context: {} } } : {}) }, machine);
    }),
    /** The machine's next heartbeat: the setup as it saw it. */
    heartbeat: () => runInDurableObject(space, async (instance) => {
      const runtime = await instance['runtime'];
      runtime?.attachments.observe(RuntimeHeartbeatInputSchema.parse({ ...identity, machineId, attachmentId, generation: 1, executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString() }, cache }));
    }),
  };
}

const MISSING = 'Required environment secret MAPS_KEY is missing';

it('saving a missing secret once starts the setup of every workspace it stopped, each once, and nothing else', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['vans', 'stops', 'tills']);
  // Somebody else holds one of them.
  await index().claimHandle({ workspaceId: id('stops'), principalId: 'p-theo', via: 'claim' });
  const [vans, stops, tills] = [await stopped(projectId, id('vans'), MISSING), await stopped(projectId, id('stops'), MISSING), await stopped(projectId, id('tills'), 'npm ci ended with 1')];
  await vi.waitFor(async () => expect([await vans.waits(), await stops.waits(), await tills.waits()]).toEqual([[MISSING], [MISSING], ['npm ci ended with 1']]));

  expect(await rpc(maya, 'secrets.put', { projectId, name: 'OTHER_KEY', value: 'x' })).toMatchObject({ body: { status: 'ok' } });
  expect(await rpc(maya, 'secrets.put', { projectId, name: 'MAPS_KEY', value: 'x' })).toMatchObject({ body: { status: 'ok' } });
  await vi.waitFor(() => expect([vans.sent(), stops.sent()]).toEqual([[vans.runId], [stops.runId]]));
  expect(tills.sent()).toEqual([]);
  // They run: nothing waits for a person, also after the machine repeats what it saw before.
  await vans.heartbeat();
  await vi.waitFor(async () => expect([await vans.waits(), await stops.waits()]).toEqual([[], []]));
  await vans.finish(vans.runId, 'succeeded');
  await stops.finish(stops.runId, 'failed');
  await vi.waitFor(async () => expect([await vans.waits(), await stops.waits()]).toEqual([[], ['npm ci ended with 1']]));
});

it('a failed setup step that somebody runs again shows that run: what waited goes once it succeeds', async () => {
  const maya = await client(['rpc.read', 'rpc.write']);
  const { projectId } = await project(maya.principalId);
  const id = await workspaces(projectId, ['tills']);
  const tills = await stopped(projectId, id('tills'), 'npm ci ended with 1');
  await vi.waitFor(async () => expect(await tills.waits()).toEqual(['npm ci ended with 1']));
  await tills.run('again');
  await tills.finish('again', 'failed');
  await tills.heartbeat();
  await vi.waitFor(async () => expect(await tills.waits()).toEqual(['npm ci ended with 1']));
  await tills.run('once-more');
  await vi.waitFor(async () => expect(await tills.waits()).toEqual([]));
  await tills.finish('once-more', 'succeeded');
  await tills.heartbeat();
  await vi.waitFor(async () => expect(await tills.waits()).toEqual([]));
});
