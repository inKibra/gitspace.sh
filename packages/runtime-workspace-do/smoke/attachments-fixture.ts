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
    // GitSpace on the machine changes releases (503), or its connection drops after the call was sent (502): what each
    // tool's call is answered with, and how often it is sent.
    const changing503 = () => Response.json({ error: 'Executor unavailable' }, { status: 503 }), dropped = () => Response.json({ error: { code: 'TUNNEL_TRANSPORT_FAILED', message: 'Machine disconnected' } }, { status: 502 });
    const done = () => Response.json({ requestId: 'r', attemptId: 'a', status: 'completed', content: [{ type: 'text', text: 'baked' }] });
    const lost = 'GitSpace on machine m changed releases during this call, so its result is lost. The call may have happened. Check whether it did before you make it again.';
    const call = async (tool: string, replay: 'safe' | 'unsafe', answers: Array<() => Response>, deadlineMs = 60_000) => {
      let sent = 0;
      const store = new AttachmentStore(this.ctx.storage, { ...services, dispatch: async () => { const answer = answers[sent++]; if (!answer) throw new Error('Sent once too often'); return answer(); } });
      store.presence(attachment.machineId, true);
      const result = await store.execute(RuntimeToolDispatchSchema.parse({
        version: 1, projectId: 'p', workspaceId: 'w', machineId: 'm', attachmentId: attachment.attachmentId, generation: 1, conversationId: '1', conversationKind: 'main', taskId: 't', attemptId: 'a', requestId: 'r', tool, args: { command: 'bake' }, deadlineAt: new Date(Date.now() + deadlineMs).toISOString(), replay,
      }), new AbortController().signal);
      return [result.status, result.content.map(item => item.type === 'text' ? item.text : '').join(''), sent];
    };
    const cases = await Promise.all([
      // Nothing had started: the release that takes over runs it, whatever the tool, however often it is still busy.
      call('bash', 'unsafe', [changing503, done]),
      call('mcp_invoke', 'unsafe', [changing503, changing503, done]),
      // It may have started: only a command's process is found again, and a read does no harm twice.
      call('bash', 'unsafe', [dropped, changing503, done]),
      call('mcp_invoke', 'unsafe', [dropped, changing503, done]),
      call('browser', 'unsafe', [changing503, dropped, changing503, done]),
      call('grep', 'safe', [dropped, changing503, done]),
      // The same process still runs: it answers with the result of the one run.
      call('mcp_invoke', 'unsafe', [dropped, done]),
      // The time is up.
      call('mcp_invoke', 'unsafe', [changing503], 1_000),
      call('bash', 'unsafe', [dropped], 1_000),
    ]);
    assert.deepEqual(cases, [
      ['completed', 'baked', 2], ['completed', 'baked', 3], ['completed', 'baked', 3], ['interrupted', lost, 2], ['interrupted', lost, 3], ['completed', 'baked', 3], ['completed', 'baked', 2],
      ['failed', 'GitSpace on machine m is changing releases and took no calls for too long. This call did not run; make it again later or use another machine', 1],
      ['interrupted', 'Machine m stopped answering during this call, so its result is lost. The call may have happened. Check whether it did before you make it again.', 1],
    ]);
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
