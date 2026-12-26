import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { RuntimeAttachInputSchema, RuntimeHeartbeatInputSchema, RuntimeToolDispatchSchema, type RuntimeCacheObservation } from '@gitspace/protocol-runtime';
import { AttachmentStore } from '../src/attachments.js';

/** A workspace object whose attachments predate `runtime_setup_runs` starts, then records a setup step the cloud ran
 * again and keeps it over the machine's heartbeat. */
export class AttachmentsProof extends DurableObject {
  async fetch(): Promise<Response> {
    await this.ctx.storage.deleteAll();
    const services = { seal: async (secret: string) => secret, open: async (secret: string) => secret, dispatch: async (): Promise<Response> => { throw new Error('No machine transport in fixture'); } };
    const { attachment } = await new AttachmentStore(this.ctx.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId: 'p', workspaceId: 'w', machineId: 'm', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    const runId = `attachment:${attachment.attachmentId}:1:machine/prepare`;
    const waiting: RuntimeCacheObservation = { state: 'live', platform: 'darwin', lastSyncAt: null, unsent: 0, syncProblem: null, setup: [{ phase: 'machine/prepare', state: 'waiting-for-approval', runId, error: 'not approved for this machine' }] };
    const heartbeat = RuntimeHeartbeatInputSchema.parse({ projectId: 'p', workspaceId: 'w', machineId: 'm', attachmentId: attachment.attachmentId, generation: 1, executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString() }, cache: waiting });
    new AttachmentStore(this.ctx.storage, services).observe(heartbeat);
    // The object as a release before `runtime_setup_runs` left it: its attachment with setup parked, no such table.
    this.ctx.storage.sql.exec('DROP TABLE runtime_setup_runs');
    const store = new AttachmentStore(this.ctx.storage, services);
    assert.deepEqual(store.list().map(item => item.cache?.setup.map(step => step.state)), [['waiting-for-approval']]);
    store.recordSetupRun(attachment, { phase: 'machine/prepare', state: 'running', runId, error: null });
    assert.deepEqual(store.list().map(item => item.cache?.setup.map(step => step.state)), [['running']]);
    // The machine's heartbeat repeats the step waiting; the run's step stays.
    store.observe({ ...heartbeat, executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString() } });
    assert.deepEqual(store.list().map(item => item.cache?.setup.map(step => step.state)), [['running']]);
    // GitSpace on the machine changes releases while a command runs: the result comes from the release that takes over.
    const answers = [Response.json({ error: 'Executor unavailable' }, { status: 503 }), Response.json({ requestId: 'r', attemptId: 'a', status: 'completed', content: [{ type: 'text', text: 'baked' }] })];
    const changing = new AttachmentStore(this.ctx.storage, { ...services, dispatch: async () => answers.shift() ?? Response.error() });
    changing.presence(attachment.machineId, true);
    const ran = await changing.execute(RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'p', workspaceId: 'w', machineId: 'm', attachmentId: attachment.attachmentId, generation: 1, conversationId: '1', conversationKind: 'main', taskId: 't', attemptId: 'a', requestId: 'r', tool: 'bash', args: { command: 'bake' }, deadlineAt: new Date(Date.now() + 60_000).toISOString(), replay: 'unsafe',
    }), new AbortController().signal);
    assert.deepEqual([ran.status, answers.length], ['completed', 0]);
    store.detach({ ...attachment });
    assert.equal(this.ctx.storage.sql.exec('SELECT run_id FROM runtime_setup_runs').toArray().length, 0);

    // Concurrent requestCache calls racing across a slow `seal()` RPC must never insert duplicate live rows for
    // the same machineId or duplicate generations across different machines (specs/machine-attachment.qnt).
    let sealCalls = 0;
    const sealGate = Promise.withResolvers<void>();
    const slowServices = {
      seal: async (secret: string) => {
        sealCalls++;
        if (sealCalls === 1) await sealGate.promise;
        return secret;
      },
      open: async (secret: string) => secret,
      dispatch: async (): Promise<Response> => { throw new Error('No machine transport in fixture'); },
    };
    const concurrentStore = new AttachmentStore(this.ctx.storage, slowServices);
    const cacheOn = (machineId: string) => concurrentStore.requestCache(RuntimeAttachInputSchema.omit({ generation: true }).parse({ projectId: 'p', workspaceId: 'w', machineId, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    const sameMachineCalls = Promise.all([cacheOn('m-race'), cacheOn('m-race'), cacheOn('m-race')]);
    const otherMachineCall = cacheOn('m-other');
    sealGate.resolve();
    const [sameResults, otherResult] = await Promise.all([sameMachineCalls, otherMachineCall]);
    const uniqueSameIds = new Set(sameResults.map(r => r.attachment.attachmentId));
    assert.equal(uniqueSameIds.size, 1, 'Concurrent attach for the same machineId must converge to one attachmentId');
    const liveRace = concurrentStore.list().filter(item => item.machineId === 'm-race' && item.state !== 'detached');
    assert.equal(liveRace.length, 1, 'At most one live attachment row per machineId');
    assert.notEqual(sameResults[0]!.attachment.generation, otherResult.attachment.generation, 'Concurrent attaches on distinct machines must get strictly monotonic generations');
    return Response.json({ passed: true });
  }
}

export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<AttachmentsProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
