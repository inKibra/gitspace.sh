import { DurableObject } from 'cloudflare:workers';
import { strict as assert } from 'node:assert';
import { RuntimeAttachInputSchema, RuntimeHeartbeatInputSchema, type RuntimeCacheObservation } from '@gitspace/protocol-runtime';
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
    store.detach({ ...attachment });
    assert.equal(this.ctx.storage.sql.exec('SELECT run_id FROM runtime_setup_runs').toArray().length, 0);
    return Response.json({ passed: true });
  }
}

export default { fetch(request: Request, env: { PROOF: DurableObjectNamespace<AttachmentsProof> }) { return env.PROOF.getByName('proof').fetch(request); } };
