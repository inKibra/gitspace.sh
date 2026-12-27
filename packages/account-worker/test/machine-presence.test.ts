import { ed25519 } from '@noble/curves/ed25519.js';
import { env, exports } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RELAY_HEARTBEAT_LEASE_MS,
  RELAY_HEARTBEAT_MODE,
  RELAY_NOTICE_MODE,
  RELAY_PING_MESSAGE,
  RELAY_PONG_MESSAGE,
  createRelayAuthorization,
  createSignedControlRequest,
  credentialProtocolBase64,
  signCredentialAuthorityGrant,
} from '@gitspace/protocol';
import { filesLeftText, RuntimeAssignmentsResultSchema, RuntimeAttachInputSchema, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, RuntimeMachineIdSchema, RuntimeSnapshotSchema, RuntimeWorkspaceStatusSchema } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore } from '@gitspace/runtime-workspace-do';
import { archiveCloudWorkspace, completedOperation, restoreCloudWorkspace } from '../src/cloud-workspace-lifecycle.js';
import { computer } from './machines.js';
import { Result } from 'better-result';
import { z } from 'zod';
import worker, { SpaceAuthorityDO, UserRelayDO } from '../src/index.js';

const rootKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const machineKey = Uint8Array.from({ length: 32 }, (_, index) => 100 + index);
const machineId = 'desktop';
const projectId = 'presence-project';
function grantFor(id: string) {
  return signCredentialAuthorityGrant({
    version: 1, userId: env.ACCOUNT_ID, machineId: id, generation: 1, capabilities: ['storage.access', 'space.control'],
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
    exchangePublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
  }, rootKey);
}
const grant = grantFor(machineId);
const repository = { id: 'presence-repo', name: 'presence-repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/presence.git' };
const fleet = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const space = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);

beforeEach(async () => {
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(49)) });
  await vault.registerDevice(grant);
  await fleet().putMachine({
    id: machineId, label: 'Desktop', state: 'offline', rpcEndpoint: `/tunnel/${machineId}/rpc`, kind: 'physical', provider: 'physical',
    notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
  });
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await project.bootstrap({ id: projectId, name: 'Presence', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
  await project.setProjectLifecycle(created.revision, 'active');
});

afterEach(async () => {
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
  vi.restoreAllMocks();
});

/** A worktree whose stored attachment of the machine is indexed by the fleet, as a cache request leaves it. */
async function attachedWorkspace(workspaceId: string, indexed = true) {
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await project.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const identity = { projectId, workspaceId };
  await space(workspaceId).runtimeSnapshot(identity);
  const connected = indexed && (await fleet().attachMachineWorkspace(machineId, identity)).connected;
  await runInDurableObject(space(workspaceId), async (_instance, state) => {
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const store = new AttachmentStore(state.storage, { seal: (secret, scope) => vault.sealRuntimeGrant(secret, scope), open: (ciphertext, scope) => vault.openRuntimeGrant(ciphertext, scope), dispatch: async () => { throw new Error('No dispatch in presence tests'); } });
    await store.attach(RuntimeAttachInputSchema.parse({ ...identity, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), connected);
  });
  return identity;
}

async function connect(query: Record<string, string> = { heartbeat: RELAY_HEARTBEAT_MODE, notices: RELAY_NOTICE_MODE }, id = machineId): Promise<WebSocket> {
  const url = new URL(`https://relay.test/ws?${new URLSearchParams({ role: 'machine', id, ...query })}`);
  const response = await exports.default.fetch(new Request(url, { headers: {
    upgrade: 'websocket',
    authorization: createRelayAuthorization(machineKey, `${url.pathname}${url.search}`),
    'x-gitspace-machine-grant': btoa(JSON.stringify(id === machineId ? grant : grantFor(id))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, ''),
  } }));
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error('Expected relay WebSocket');
  response.webSocket.accept();
  return response.webSocket;
}

/** Presence is pushed from the relay's background work (`waitUntil`), which exposes no completion signal. */
async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Condition was not reached');
}

const relayAlarm = () => runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), (_instance, state) => state.storage.getAlarm());

/** The relay after its first start's presence check (one heartbeat lease after it starts) has run. */
async function settledRelay(): Promise<void> {
  const relay = env.RELAY.getByName(env.RELAY_NAME);
  await runInDurableObject(relay, () => {});
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + RELAY_HEARTBEAT_LEASE_MS + 1);
  try { await runDurableObjectAlarm(relay); } finally { clock.mockRestore(); }
  expect(await relayAlarm()).toBeNull();
}

const attachmentOnline = async (workspaceId: string) => (await space(workspaceId).runtimeAttachmentRecords({ projectId, workspaceId })).find(item => item.machineId === machineId)?.online;
const machineState = async () => (await fleet().getMachine(machineId))?.state;

describe('relay presence', () => {
  it('puts the machine and its attachments online on connect and offline when the socket closes; a replacement never flaps', async () => {
    const workspace = await attachedWorkspace('presence-a');
    expect(await attachmentOnline(workspace.workspaceId)).toBe(false);
    const first = await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    expect(await machineState()).toBe('online');
    const presence = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeMachinePresence');
    const closes = vi.spyOn(UserRelayDO.prototype, 'webSocketClose');
    const replaced = new Promise<CloseEvent>(resolve => first.addEventListener('close', resolve, { once: true }));
    const second = await connect();
    expect((await replaced).code).toBe(1000);
    // The relay has handled the replaced socket's close while the replacement stays connected.
    await eventually(async () => closes.mock.calls.length === 1);
    await closes.mock.results[0]?.value;
    expect(presence.mock.calls.filter(([, connected]) => connected === false)).toEqual([]);
    expect(await attachmentOnline(workspace.workspaceId)).toBe(true);
    second.close(1000, 'host stopped');
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === false);
    expect(await machineState()).toBe('offline');
    await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    expect(await machineState()).toBe('online');
  });

  it('a workspace that missed the report is put online by the next connection even if the relay already counts the machine connected', async () => {
    const workspace = await attachedWorkspace('presence-missed');
    // As after the deploy that introduced relay presence: the relay counts the machine connected, the attachment is offline.
    await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
      state.storage.sql.exec('INSERT OR IGNORE INTO machine_presence(machine_id) VALUES(?)', machineId);
    });
    expect(await attachmentOnline(workspace.workspaceId)).toBe(false);
    await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
  });

  it('a new attachment starts with the presence the relay reported', async () => {
    await connect();
    await eventually(async () => await machineState() === 'online');
    const workspace = await attachedWorkspace('presence-late');
    expect(await attachmentOnline(workspace.workspaceId)).toBe(true);
  });

  it('a machine whose pings stop reads offline once its heartbeat lease has passed, with no timer watching it', async () => {
    const workspace = await attachedWorkspace('presence-ping');
    const socket = await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    // The auto-response time comes from the platform clock, which mocking Date.now cannot move: real time must pass
    // between the connection's lease and the ping's.
    await new Promise<void>(resolve => setTimeout(resolve, 400));
    const pingedAt = Date.now();
    const pong = new Promise<string>(resolve => socket.addEventListener('message', event => resolve(String(event.data)), { once: true }));
    socket.send(RELAY_PING_MESSAGE);
    expect(await pong).toBe(RELAY_PONG_MESSAGE);
    const clock = vi.spyOn(Date, 'now');
    try {
      // Past the lease granted at connection, inside the one the answered ping renewed.
      clock.mockReturnValue(pingedAt + RELAY_HEARTBEAT_LEASE_MS - 100);
      expect(await machineState()).toBe('online');
      expect(socket.readyState).toBe(WebSocket.OPEN);
      const closed = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve, { once: true }));
      clock.mockReturnValue(pingedAt + RELAY_HEARTBEAT_LEASE_MS + 1_000);
      // The read itself finds the lapsed lease: no relay alarm runs. The workspace applies the report from its own alarm,
      // due at the mocked time, which real time has not reached.
      expect(await machineState()).toBe('offline');
      await runDurableObjectAlarm(space(workspace.workspaceId));
      expect(await attachmentOnline(workspace.workspaceId)).toBe(false);
      expect((await closed).code).toBe(1011);
    } finally { clock.mockRestore(); }
  });

  it('idle machines that keep pinging hold no relay wake', async () => {
    const ids = ['idle-a', 'idle-b', 'idle-c'];
    for (const id of ids) {
      await env.CREDENTIALS.getByName(env.ACCOUNT_ID).registerDevice(grantFor(id));
      await fleet().putMachine({ ...computer(id), state: 'offline' });
    }
    await settledRelay();
    const sockets = await Promise.all(ids.map(id => connect(undefined, id)));
    for (const socket of sockets) {
      const pong = new Promise<string>(resolve => socket.addEventListener('message', event => resolve(String(event.data)), { once: true }));
      socket.send(RELAY_PING_MESSAGE);
      expect(await pong).toBe(RELAY_PONG_MESSAGE);
    }
    await eventually(async () => await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), (_instance, state) => state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM machine_presence').one().count) === ids.length);
    // No alarm is armed, so none fires however long they stay connected.
    expect(await relayAlarm()).toBeNull();
    expect(await runDurableObjectAlarm(env.RELAY.getByName(env.RELAY_NAME))).toBe(false);
  });

  it('a closed socket reads offline at once and leaves no wake behind', async () => {
    await settledRelay();
    const workspace = await attachedWorkspace('presence-close');
    const socket = await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    socket.close(1000, 'host stopped');
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === false);
    expect(await machineState()).toBe('offline');
    expect(await relayAlarm()).toBeNull();
  });

  it('retries a presence report no workspace took with doubling backoff, then gives up into a GitSpace tooling post in Chatter, and tries afresh on the next connection', async () => {
    await settledRelay();
    const workspace = await attachedWorkspace('presence-retry');
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    const retries = () => runInDurableObject(relay, (_instance, state) => state.storage.sql.exec<{ failures: number; due_at: number }>('SELECT failures, due_at FROM presence_retries').toArray());
    const refused = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeMachinePresence').mockRejectedValue(new Error('Workspace unavailable'));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Without pings the socket has no heartbeat lease, so moving the clock leaves it connected.
      await connect({ notices: RELAY_NOTICE_MODE });
      await eventually(async () => (await retries()).length === 1);
      const delays: number[] = [];
      for (let failures = 1; failures <= 7; failures++) {
        const [retry] = await retries();
        expect(retry?.failures).toBe(failures);
        expect(await relayAlarm()).toBe(retry?.due_at);
        delays.push((retry?.due_at ?? 0) - now);
        now = retry?.due_at ?? now;
        expect(await runDurableObjectAlarm(relay)).toBe(true);
      }
      expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000]);
      // The eighth failure gives up: no wake is left, and the project's Chatter has an issue for the workspace saying so.
      expect(await retries()).toEqual([]);
      expect(await relayAlarm()).toBeNull();
      const { posts } = await env.PROJECT_CHATTER.getByName(`${env.ACCOUNT_ID}:${workspace.projectId}`).issues(workspace.workspaceId);
      expect(posts.map(post => [post.author.kind, post.spot?.tool, post.text])).toEqual([['gitspace', 'machine presence', `GitSpace could not record that machine ${machineId} is online in this workspace after 8 tries over about 10 minutes (A workspace did not record the machine presence). It shows the old state until the machine next connects or disconnects.`]]);
    } finally { clock.mockRestore(); }
    refused.mockRestore();
    await connect({ notices: RELAY_NOTICE_MODE });
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
  });

  it('counts a paused workspace as told, so its machine\'s presence is recorded and no retry is left', async () => {
    await settledRelay();
    const workspace = await attachedWorkspace('presence-paused');
    await space(workspace.workspaceId).pauseStorage('Paused for the presence test');
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    try {
      await connect({ notices: RELAY_NOTICE_MODE });
      await eventually(async () => await runInDurableObject(relay, (_instance, state) => state.storage.sql.exec('SELECT 1 FROM machine_presence WHERE machine_id=?', machineId).toArray().length) === 1);
      expect(await runInDurableObject(relay, (_instance, state) => state.storage.sql.exec('SELECT machine_id FROM presence_retries').toArray())).toEqual([]);
    } finally { await space(workspace.workspaceId).resumeStorage(); }
  });
});

describe('relay notices', () => {
  it('reach only machines that negotiated them, and carry no state', async () => {
    const legacy = await connect({ heartbeat: RELAY_HEARTBEAT_MODE });
    const legacyMessages: string[] = [];
    legacy.addEventListener('message', event => legacyMessages.push(String(event.data)));
    await env.RELAY.getByName(env.RELAY_NAME).notifyMachines([machineId], { topics: ['assignments'], workspaceId: 'presence-a' });
    const current = await connect();
    const notice = new Promise<string>(resolve => current.addEventListener('message', event => resolve(String(event.data)), { once: true }));
    await env.RELAY.getByName(env.RELAY_NAME).notifyMachines('all', { topics: ['release', 'devices'] });
    expect(JSON.parse(await notice)).toEqual({ version: 1, type: 'notice', topics: ['release', 'devices'] });
    expect(legacyMessages).toEqual([]);
  });
});

describe('relay live notices', () => {
  it('forwards only notices for the sending machine\'s own resources, and reports one nobody watched', async () => {
    const socket = await connect();
    // Live-notice replies only: the account also announces releases to every connected machine.
    const messages: unknown[] = [];
    socket.addEventListener('message', event => {
      const message: unknown = JSON.parse(String(event.data));
      if (message !== null && typeof message === 'object' && 'type' in message && message.type !== 'notice') messages.push(message);
    });
    socket.send(JSON.stringify({ version: 1, type: 'live.notice', workspace: 'presence-a', resource: 'terminals:presence-a:other-machine:', cursor: 3 }));
    socket.send(JSON.stringify({ version: 1, type: 'live.notice', workspace: 'presence-a', resource: `terminals:presence-a:${machineId}:`, cursor: 4 }));
    await eventually(async () => messages.length > 0);
    expect(messages).toEqual([{ version: 1, type: 'live.unwatched', workspace: 'presence-a', resource: `terminals:presence-a:${machineId}:`, cursor: 4 }]);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('machine-wide assignments', () => {
  const checkpoint = RuntimeGitCheckpointSchema.parse({
    checkpointRef: 'refs/gitspace/spaces/presence/native/1', branch: 'main',
    headCommit: '1'.repeat(40), indexCommit: '1'.repeat(40), trackedWorktreeCommit: '1'.repeat(40),
    worktreeCommit: '1'.repeat(40), indexTree: '2'.repeat(40), worktreeTree: '2'.repeat(40),
  });
  beforeEach(() => {
    // Only the external Artifacts service is replaced: every workspace starts from `checkpoint`.
    vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(checkpoint);
    vi.spyOn(ArtifactsCodeStore.prototype, 'info').mockResolvedValue(repository);
    vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_repository, commit) => ({
      hash: commit, treeHash: '2'.repeat(40), parents: [], message: 'Checkpoint',
      author: { name: 'Fixture', email: 'fixture@example.invalid' }, committer: { name: 'Fixture', email: 'fixture@example.invalid' }, authoredAt: 0, committedAt: 0,
    }));
    vi.spyOn(ArtifactsCodeStore.prototype, 'readTree').mockResolvedValue([]);
  });

  /** A worktree the machine is attached to through the cloud's cache request, as a person's attach makes it. */
  async function cachedWorkspace(workspaceId: string) {
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    return (await space(workspaceId).runtimeCacheAttachmentRequest({ projectId, workspaceId, machineId }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null })).attachment;
  }

  async function machineWideRead() {
    const response = await worker.fetch(new Request('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId, operation: 'runtime.assignments', payload: { machineId }, signingPrivateKey: machineKey })),
    }), env);
    expect(response.status, await response.clone().text()).toBe(200);
    return RuntimeAssignmentsResultSchema.parse(z.object({ value: z.unknown() }).parse(await response.json()).value);
  }

  it('answer every attachment of the machine from the fleet catalog, reading no workspace object, so one that never answers holds none back', async () => {
    const attached = [await cachedWorkspace('busy-a'), await cachedWorkspace('idle-b')];
    const own = await Promise.all(attached.map(({ workspaceId }) => space(workspaceId).runtimeAssignments({ projectId, workspaceId, machineId })));
    // A workspace object indexing code answers nothing for minutes.
    const reads = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAssignments').mockImplementation(() => Promise.withResolvers<never>().promise);
    const read = await machineWideRead();
    expect(reads).not.toHaveBeenCalled();
    expect(read).toEqual(RuntimeAssignmentsResultSchema.parse({ assignments: own.flatMap(item => item.assignments), unavailable: [] }));
  });

  it('offer the checkpoint a machine\'s sync made current from the next read', async () => {
    const attachment = await cachedWorkspace('synced-a');
    const next = RuntimeGitCheckpointSchema.parse({ ...checkpoint, checkpointRef: 'refs/gitspace/spaces/presence/native/2', headCommit: '3'.repeat(40), indexCommit: '3'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '3'.repeat(40) });
    vi.spyOn(ArtifactsCodeStore.prototype, 'mergeSnapshot').mockResolvedValue(Result.ok(next));
    await space('synced-a').runtimeSnapshotCommit({ projectId, workspaceId: 'synced-a', attachmentId: attachment.attachmentId, generation: attachment.generation, checkpoint: next, previousWorktreeCommit: checkpoint.worktreeCommit });
    const { assignments } = await machineWideRead();
    expect(assignments.map(item => [item.checkpoint?.worktreeCommit, item.source?.commit, item.source?.ref])).toEqual([[next.worktreeCommit, next.worktreeCommit, next.checkpointRef]]);
  });

  it('time a machine\'s save from its arrival to its answer, a refused one too, and tell the team how long saves take', async () => {
    const workspaceId = 'timed-a', attachment = await cachedWorkspace(workspaceId);
    const next = RuntimeGitCheckpointSchema.parse({ ...checkpoint, checkpointRef: 'refs/gitspace/spaces/presence/native/3', headCommit: '4'.repeat(40), indexCommit: '4'.repeat(40), trackedWorktreeCommit: '4'.repeat(40), worktreeCommit: '4'.repeat(40) });
    vi.spyOn(ArtifactsCodeStore.prototype, 'mergeSnapshot').mockResolvedValue(Result.ok(next));
    const input = { projectId, workspaceId, attachmentId: attachment.attachmentId, generation: attachment.generation, checkpoint: next, previousWorktreeCommit: checkpoint.worktreeCommit };
    await space(workspaceId).runtimeSnapshotCommit(input);
    await runInDurableObject(space(workspaceId), async (instance: SpaceAuthorityDO) => {
      await expect(instance.runtimeSnapshotCommit({ ...input, generation: attachment.generation + 1 })).rejects.toThrow('authorized cache');
    });
    const [refused, saved] = await space(workspaceId).runtimeSaveTimes();
    expect(refused).toMatchObject({ by: 'machine', ok: false });
    expect(saved).toMatchObject({ by: 'machine', ok: true });
    expect(saved?.steps.map(step => step.step)).toEqual(['openRuntime', 'verify', 'queue', 'pendingSync', 'commitSync', 'retention', 'publish', 'assignments']);
    expect(saved?.steps.reduce((sum, step) => sum + step.ms, 0)).toBeLessThanOrEqual(saved?.totalMs ?? 0);
    // The report is background work of the save.
    await eventually(async () => (await env.ACCOUNT_STATE.getByName('account').listSaveSpeeds()).some(speed => speed.workspaceId === workspaceId && speed.projectId === projectId && !speed.slow));
  });

  it('stop listing an attachment the workspace\'s agent detached with the machines tool', async () => {
    const kept = await cachedWorkspace('kept-a');
    const detached = await cachedWorkspace('tool-detached-b');
    const identity = { projectId, workspaceId: 'tool-detached-b' };
    // Its own read stores the capabilities the machine offers, so machine-wide reads ask nothing of it.
    await space('tool-detached-b').runtimeAssignments({ ...identity, machineId });
    // The machines tool's detach: the runtime's attachment store, then a publication; the fleet index is not touched.
    await runInDurableObject(space('tool-detached-b'), async (instance: SpaceAuthorityDO) => {
      const runtime = await instance['getRuntime'](identity);
      runtime.attachments.detach(detached);
      runtime.publish();
    });
    // The publication's write runs in the workspace's background work.
    await eventually(async () => JSON.stringify((await machineWideRead()).assignments.map(item => item.grant.attachment.attachmentId)) === JSON.stringify([kept.attachmentId]));
  });

  it('report a workspace whose attachment predates the fleet index and its records unavailable, then list it once it has written them', async () => {
    await attachedWorkspace('recorded-before', false);
    expect(await machineWideRead()).toEqual({ assignments: [], unavailable: ['recorded-before'] });
    await eventually(async () => {
      const read = await machineWideRead();
      return read.unavailable.length === 0 && read.assignments.map(item => item.grant.attachment.workspaceId).join() === 'recorded-before';
    });
  });
});

describe('machine notices', () => {
  /** The notices in the workspace's main conversation, as its transcript shows them. */
  async function notices(workspaceId: string): Promise<string[]> {
    const response = await space(workspaceId).runtimeTranscript({ projectId, workspaceId }, 'ndjson');
    return (await response.text()).split('\n').filter(Boolean).flatMap(line => {
      const message = JSON.parse(line)?.payload?.message;
      return message?.customType === 'gitspace.machine-notice' ? [String(message.content)] : [];
    });
  }

  it('tells the conversation of an absence only once it lasts a minute, then of the return', async () => {
    const workspace = await attachedWorkspace('notice-offline');
    /** The relay's report, once the workspace's alarm has applied it. */
    const report = async (connected: boolean) => {
      await space(workspace.workspaceId).runtimeMachinePresence(machineId, connected);
      await eventually(async () => await runInDurableObject(space(workspace.workspaceId), async (_instance, state) => await state.storage.get('presence.pending') === undefined));
    };
    await report(true);
    // A blip: offline and back within the minute says nothing.
    await report(false);
    await report(true);
    expect(await notices(workspace.workspaceId)).toEqual([]);
    await report(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await runDurableObjectAlarm(space(workspace.workspaceId));
    clock.mockRestore();
    await report(true);
    expect(await notices(workspace.workspaceId)).toEqual([
      'Machine Desktop went offline. Commands on it fail until it reconnects; attach another machine if this work cannot wait.',
      'Machine Desktop is back online; commands can run on it again.',
    ]);
  });

  it('a machine that returns through the relay after its absence was told is reported back, and fleet reads still answer', async () => {
    const workspace = await attachedWorkspace('notice-relay-return');
    const first = await connect();
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    first.close(1000, 'host stopped');
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await runDurableObjectAlarm(space(workspace.workspaceId));
    clock.mockRestore();
    await connect();
    // The workspace names the machine in its notice while the relay's presence pass waits for that workspace.
    await eventually(async () => (await notices(workspace.workspaceId)).includes('Machine Desktop is back online; commands can run on it again.'));
    expect(await machineState()).toBe('online');
  });

  it('holds no wake for a blip it will never tell', async () => {
    const workspace = await attachedWorkspace('notice-blip');
    await space(workspace.workspaceId).runtimeMachinePresence(machineId, true);
    await space(workspace.workspaceId).runtimeMachinePresence(machineId, false);
    await space(workspace.workspaceId).runtimeMachinePresence(machineId, true);
    expect(await runInDurableObject(space(workspace.workspaceId), (_instance, state) => state.storage.sql.exec("SELECT owner FROM runtime_alarms WHERE owner='presence-notice'").toArray())).toEqual([]);
  });

  it('applies a return the relay reports before the absence was applied', async () => {
    const workspace = await attachedWorkspace('presence-return-pending');
    await space(workspace.workspaceId).runtimeMachinePresence(machineId, true);
    await eventually(async () => await attachmentOnline(workspace.workspaceId) === true);
    // A one-second reconnect: both reports arrive before the workspace's alarm applies the first.
    await runInDurableObject(space(workspace.workspaceId), async instance => {
      await instance.runtimeMachinePresence(machineId, false);
      await instance.runtimeMachinePresence(machineId, true);
    });
    await eventually(async () => await runInDurableObject(space(workspace.workspaceId), async (_instance, state) => await state.storage.get('presence.pending') === undefined));
    expect(await attachmentOnline(workspace.workspaceId)).toBe(true);
  });

  it('tells the conversation of a failed setup step once', async () => {
    const workspace = await attachedWorkspace('notice-setup');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const report = () => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'setup', platform: 'linux', lastSyncAt: null, unsent: null, syncProblem: null, setup: [{ phase: 'workspace/materialize', state: 'failed', runId: 'run-1', error: '30-fail.sh exited 3' }] },
    });
    await report();
    await report();
    expect(await notices(workspace.workspaceId)).toEqual(['Setup on Desktop failed at workspace/materialize: 30-fail.sh exited 3. Commands that need it wait until setup runs again.']);
  });

  it('tells the conversation of a sync failure only once it lasts five minutes', async () => {
    const workspace = await attachedWorkspace('notice-sync');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const report = (syncProblem: string | null) => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: null, syncProblem, setup: [] },
    });
    // A failure the next retry clears says nothing, whatever its text.
    await report('internal error; reference = a');
    await report('internal error; reference = b');
    await report(null);
    expect(await notices(workspace.workspaceId)).toEqual([]);
    await report('internal error; reference = c');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1_000);
    try {
      await report('internal error; reference = d');
      await report('internal error; reference = e');
    } finally { clock.mockRestore(); }
    expect(await notices(workspace.workspaceId)).toEqual(['Sync with Desktop failed: internal error; reference = d']);
  });

  /** The workspace's one machine as its status document says it. */
  const machineStatus = async (workspace: { projectId: string; workspaceId: string }) => {
    const snapshot = RuntimeSnapshotSchema.parse(await (await space(workspace.workspaceId).runtimeSnapshot(workspace)).json());
    return RuntimeWorkspaceStatusSchema.parse(snapshot.documents['gitspace.status']).machines[0];
  };

  it('says a machine is out of step, since when and why, in the workspace status and the account directory until it syncs', async () => {
    const workspace = await attachedWorkspace('out-of-step');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const since = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const message = 'git apply: error: patch failed: prices.txt:1';
    const report = (failure: { operation: 'sync' | 'publish'; message: string; at: string; since?: string } | null) => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: null, syncProblem: failure?.message ?? null, setup: [] }, failure,
    });
    const status = async () => (await machineStatus(workspace))?.sync.outOfStep;
    const listed = async () => (await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).directorySnapshot()).workspaces.find(item => item.id === workspace.workspaceId)?.outOfStep;
    await report({ operation: 'sync', message, at: new Date().toISOString(), since });
    await eventually(async () => await status() !== null);
    expect(await status()).toEqual({ since, direction: 'receiving', message });
    await eventually(async () => await listed() !== undefined);
    expect(await listed()).toEqual([{ machineId, since, direction: 'receiving', message }]);
    // Failing for 40 days already, its one report after a restart is enough to tell the conversation, once.
    expect(await notices(workspace.workspaceId)).toEqual([`Sync with Desktop failed: ${message}`]);
    await report({ operation: 'sync', message, at: new Date(Date.now() + 1_000).toISOString(), since });
    expect(await notices(workspace.workspaceId)).toHaveLength(1);
    // A machine on an earlier release says neither since when nor which way.
    const at = new Date().toISOString();
    await report({ operation: 'sync', message: 'Could not read a commit', at });
    await eventually(async () => (await status())?.direction === null);
    expect(await status()).toEqual({ since: at, direction: null, message: 'Could not read a commit' });
    await report(null);
    await eventually(async () => await status() === null);
    await eventually(async () => await listed() === undefined);
  });

  it('tells the conversation once where a machine keeps its own files, and lists them in the workspace status', async () => {
    const workspace = await attachedWorkspace('kept-files');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const kept = { files: [{ path: 'settings.env', kept: 'settings.env.gitspace-kept-1' }], more: 0 };
    const report = () => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: null, syncProblem: null, setup: [], kept },
    });
    await report();
    await report();
    expect(await notices(workspace.workspaceId)).toEqual([expect.stringContaining('on that machine only: `settings.env` is now `settings.env.gitspace-kept-1`. They stay until')]);
    await eventually(async () => (await machineStatus(workspace))?.kept !== null);
    expect((await machineStatus(workspace))?.kept).toEqual(kept);
  });

  it('tells the conversation once which files a machine has not sent because the workspace stopped ignoring them, and lists them', async () => {
    const workspace = await attachedWorkspace('waiting-files');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const waiting = { files: [{ path: 'settings.env', named: false }, { path: 'oven.env', named: true }], more: 0 };
    const report = (files: typeof waiting | undefined) => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: null, syncProblem: null, setup: [], waiting: files },
    });
    await report(waiting);
    await report(waiting);
    expect(await notices(workspace.workspaceId)).toEqual([expect.stringContaining('Desktop has not sent files it was ignoring until someone else changed `.gitignore`: `settings.env`, `oven.env` (`.gitignore` names it, so `git add -A` on Desktop sends it too). To send one, run `git add -f` on it on Desktop; to keep it there, ignore it again.')]);
    await eventually(async () => (await machineStatus(workspace))?.waiting !== null);
    expect((await machineStatus(workspace))?.waiting).toEqual(waiting);
    await report(undefined);
    await eventually(async () => (await machineStatus(workspace))?.waiting === null);
  });

  it('lists the large files that are only on a machine in the workspace status, without a word in the conversation', async () => {
    const workspace = await attachedWorkspace('only-here-files');
    const [attachment] = await space(workspace.workspaceId).runtimeAttachmentRecords(workspace);
    const onlyHere = { files: ['art/sign.psd'], more: 2 };
    const report = (files: typeof onlyHere | undefined) => space(workspace.workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: attachment!.attachmentId, generation: attachment!.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: 0, syncProblem: null, setup: [], onlyHere: files },
    });
    await report(onlyHere);
    await eventually(async () => (await machineStatus(workspace))?.onlyHere !== null);
    expect(await machineStatus(workspace)).toMatchObject({ onlyHere, sync: { unsent: 0, problem: null } });
    expect(await notices(workspace.workspaceId)).toEqual([]);
    await report(undefined);
    await eventually(async () => (await machineStatus(workspace))?.onlyHere === null);
  });

  it('says which large files stay on which computer when a workspace is archived, and to the computer that has it next', async () => {
    const workspace = await attachedWorkspace('left-files');
    const { workspaceId } = workspace;
    const [desktop] = await space(workspaceId).runtimeAttachmentRecords(workspace);
    if (!desktop) throw new Error('Desktop is not attached');
    const report = (onlyHere: { files: string[]; more: number; folder?: string }) => space(workspaceId).runtimeHeartbeat({
      ...workspace, machineId, attachmentId: desktop.attachmentId, generation: desktop.generation,
      executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString(), materializedCommit: null },
      cache: { state: 'live', platform: 'linux', lastSyncAt: null, unsent: 0, syncProblem: null, setup: [], onlyHere },
    });
    const archive = async () => {
      const operation = await archiveCloudWorkspace(env, env.ACCOUNT_ID, { projectId, spaceId: workspaceId, expectedGeneration: 0 });
      await completedOperation(env, operation);
      return operation.stays;
    };
    const restore = async () => completedOperation(env, await restoreCloudWorkspace(env, env.ACCOUNT_ID, { spaceId: workspaceId, expectedGeneration: 0 }));
    await report({ files: ['art/sign.psd'], more: 0, folder: '~/gitspace/spaces/oven-ops/left-files' });
    const sentence = 'art/sign.psd is in no commit and stays on Desktop, in ~/gitspace/spaces/oven-ops/left-files.';
    expect(await archive()).toBe(sentence);
    await restore();
    // Archived again without having been used, the file is still there.
    expect(await archive()).toBe(sentence);
    await restore();
    await fleet().putMachine({ ...computer('laptop'), label: 'Laptop' });
    const laptop = await runInDurableObject(space(workspaceId), async (_instance, state) => {
      const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
      const store = new AttachmentStore(state.storage, { seal: (secret, scope) => vault.sealRuntimeGrant(secret, scope), open: (ciphertext, scope) => vault.openRuntimeGrant(ciphertext, scope), dispatch: async () => { throw new Error('No dispatch in presence tests'); } });
      return (await store.requestCache(RuntimeAttachInputSchema.omit({ generation: true }).parse({ ...workspace, machineId: 'laptop', checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true)).attachment;
    });
    const ready = () => space(workspaceId).runtimeAttachmentReady({ ...workspace, machineId: 'laptop', attachmentId: laptop.attachmentId, generation: laptop.generation, commit: 'a'.repeat(40), prerequisitesComplete: true, capabilities: [] });
    await ready();
    await ready();
    const told = (await (await space(workspaceId).runtimeTranscript(workspace, 'ndjson')).text()).split('\n').filter(line => line.includes('is in no commit'));
    expect(told).toEqual([expect.stringContaining(sentence)]);
  });

  it('names three of many files that stay, and the machine alone when it does not say its folder', () => {
    expect(filesLeftText({ files: ['a.psd', 'b.psd', 'c.psd', 'd.psd'], more: 2 }, 'Darktop')).toBe('a.psd, b.psd, c.psd and 3 more are in no commit and stay on Darktop.');
  });
});
