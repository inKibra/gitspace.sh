import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, SELF, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  BROWSER_GRANT_CAPABILITIES, createDeviceBinding, createSignedControlRequest, credentialAuthorityGrantPayload, credentialProtocolBase64, signDeviceInvite, signRpcRequest,
  verifyCredentialAuthorityGrant, type CredentialAuthorityGrant, type DeviceGrantRecord, type SignedCredentialAuthorityGrant, type SignedDeviceInvite,
} from '@gitspace/protocol';
import { TEAM_INVITE_TTL_MS } from '@gitspace/protocol/teams';
import { domainsFromSettings, relayUrl } from '@gitspace/protocol-environment/domains';
import { RuntimeAttachInputSchema } from '@gitspace/protocol-runtime';
import { AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import { parse, stringify } from 'devalue';
import { z } from 'zod';
import worker, { CredentialVaultDO, SpaceAuthorityDO } from '../src/index.js';
import { recoveryProof } from './fixtures/passkeys.js';
import { tenantRootPrivateKey as rootKey } from './setup.js';
import { delegatedClient } from './fixtures/delegated-client.js';

afterEach(() => vi.restoreAllMocks());

/** A browser of the account: the Owner's, enrolled by the root key, or a person's who joined through a team invitation. */
interface TestAccount {
  userId: string;
  deviceId: string;
  key: Uint8Array;
  vault: DurableObjectStub<CredentialVaultDO>;
}
interface CreatedPairing { pairingId: string; token: string; expiresAt: number }

const browserKey = new Uint8Array(32).fill(22);
const machineKey = new Uint8Array(32).fill(33);
const otherKey = new Uint8Array(32).fill(44);
const base = 'https://auth.test/v1/machine-pairings/';

/** The Owner's browser, enrolled by the root key; its grant lasts `grantTtlMs` (null: until revoked). */
async function account(settingsHandle = true, grantTtlMs: number | null = 3_600_000): Promise<TestAccount> {
  const userId = env.ACCOUNT_ID;
  const handle = env.TENANT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(rootKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(55)) });
  const settings = env.USER_SETTINGS.getByName(userId);
  const current = await settings.get('pairing-test');
  if (settingsHandle) await settings.setHandle('pairing-test', current.revision, handle);
  const invite = signDeviceInvite({
    version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: 'Browser', scope: { kind: 'user' },
    capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control', 'devices.manage', 'deployment.control'],
    canDelegate: true, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs, enrollUrl: 'https://auth.test/v1/devices/enroll',
  }, rootKey);
  const deviceId = crypto.randomUUID();
  await vault.enrollDevice({ invite, binding: createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId, signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: browserKey }) });
  return { userId, vault, deviceId, key: browserKey };
}

function signedRequest(operation: string, body: Record<string, unknown>, deviceId: string, signingPrivateKey: Uint8Array) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const path = `/v1/machine-pairings/${operation}`;
  return new Request(`${base}${operation}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId, signingPrivateKey, method: 'POST', path, body: bytes }),
  }, body: bytes });
}

/** A pairing `from`'s browser creates; `whose` is the Add machine choice, none as an earlier tab sends. */
async function created(from: TestAccount, whose?: 'mine' | 'team'): Promise<CreatedPairing> {
  const response = await SELF.fetch(signedRequest('create', { userId: from.userId, ...(whose === undefined ? {} : { owner: whose }) }, from.deviceId, from.key));
  expect(response.status).toBe(200);
  return (await response.json() as { value: { pairingId: string; token: string; expiresAt: number } }).value;
}

function claimBody(userId: string, pairing: CreatedPairing, signingKey = machineKey) {
  return { userId, pairingId: pairing.pairingId, token: pairing.token, machineId: `physical-${pairing.pairingId}`, label: 'My laptop',
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingKey)), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(new Uint8Array(32).fill(66))) };
}

async function approved(owner: TestAccount, pairing: CreatedPairing) {
  expect((await SELF.fetch(signedRequest('claim', claimBody(owner.userId, pairing), pairing.pairingId, machineKey))).status).toBe(200);
  const inspected = await SELF.fetch(signedRequest('inspect', { userId: owner.userId, pairingId: pairing.pairingId }, owner.deviceId, owner.key));
  const { value } = await inspected.json() as { value: { grant: CredentialAuthorityGrant; issuerChain: DeviceGrantRecord[] } };
  const grant: SignedCredentialAuthorityGrant = { grant: value.grant, issuerChain: value.issuerChain, signature: credentialProtocolBase64.encode(ed25519.sign(credentialAuthorityGrantPayload(value.grant), owner.key)) };
  expect((await SELF.fetch(signedRequest('approve', { userId: owner.userId, pairingId: pairing.pairingId, grant }, owner.deviceId, owner.key))).status).toBe(200);
  return grant;
}

/** `POST /rpc` signed by `from`'s browser or client. */
function rpcResponse(from: TestAccount, path: string, input?: unknown): Promise<Response> {
  const body = stringify({ v: 1, path, input });
  const signature = signRpcRequest({ deviceId: from.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: from.key });
  return SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': from.userId, 'x-gitspace-device': signature } }));
}

/** `rpcResponse`'s parsed result. */
async function rpc(from: TestAccount, path: string, input?: unknown) {
  return parse(await (await rpcResponse(from, path, input)).text());
}

describe('browser-approved machine pairing', () => {
  it('requires authentic browser requests and rejects body substitution', async () => {
    const owner = await account();
    expect((await SELF.fetch(new Request(`${base}create`, { method: 'POST', body: JSON.stringify({ userId: owner.userId }) }))).status).toBe(403);
    expect((await SELF.fetch(signedRequest('create', { userId: owner.userId }, owner.deviceId, browserKey))).status).toBe(200);
    const altered = signedRequest('create', { userId: owner.userId }, owner.deviceId, browserKey);
    expect((await SELF.fetch(new Request(altered.url, { method: 'POST', headers: altered.headers, body: JSON.stringify({ userId: owner.userId, extra: 'not signed' }) }))).status).toBe(403);
  });

  it('binds the token once, permits exact signed retry, and discloses nothing before approval', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const body = claimBody(owner.userId, pairing);
    const forgedProof = signedRequest('claim', body, pairing.pairingId, otherKey);
    expect((await SELF.fetch(forgedProof)).status).toBe(403);
    expect((await SELF.fetch(signedRequest('claim', body, pairing.pairingId, machineKey))).status).toBe(200);
    expect((await SELF.fetch(signedRequest('claim', body, pairing.pairingId, machineKey))).status).toBe(200);
    expect((await SELF.fetch(signedRequest('claim', claimBody(owner.userId, pairing, otherKey), pairing.pairingId, otherKey))).status).toBe(403);
    const poll = { userId: owner.userId, pairingId: pairing.pairingId };
    expect(await (await SELF.fetch(signedRequest('poll', poll, pairing.pairingId, machineKey))).json()).toEqual({ status: 'ok', value: { state: 'pending' } });
    expect((await SELF.fetch(signedRequest('poll', poll, pairing.pairingId, otherKey))).status).toBe(403);
  });

  it('returns relay-compatible scoped config retryably and enforces canonical issuer revocation', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    expect(verifyCredentialAuthorityGrant(grant, ed25519.getPublicKey(rootKey))?.machineId).toBe(grant.grant.machineId);
    const body = { userId: owner.userId, pairingId: pairing.pairingId };
    const first = await SELF.fetch(signedRequest('poll', body, pairing.pairingId, machineKey));
    expect(first.status).toBe(200);
    const delivered = await first.json() as { value: Record<string, unknown> };
    expect(delivered.value).toMatchObject({ state: 'enrolled', machineId: grant.grant.machineId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(rootKey)), grant });
    expect(delivered.value).not.toHaveProperty('rootPrivateKey');
    expect(delivered.value).not.toHaveProperty('vaultKey');
    expect(delivered.value).not.toHaveProperty('artifactKey');
    expect(await (await SELF.fetch(signedRequest('poll', body, pairing.pairingId, machineKey))).json()).toEqual(delivered);
    const relayAuthority = () => SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant, capability: 'space.control' }) });
    expect((await relayAuthority()).status).toBe(200);
    await owner.vault.revokeDeviceGrant(owner.deviceId);
    expect((await SELF.fetch(signedRequest('poll', body, pairing.pairingId, machineKey))).status).toBe(403);
    expect((await relayAuthority()).status).toBe(401);
  });

  it('gives the enrolled machine the account relay URL when the settings profile has no handle', async () => {
    const owner = await account(false);
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    const polled = await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey));
    expect(polled.status).toBe(200);
    expect((await env.FLEET_CATALOG.getByName(owner.userId).getMachine(grant.grant.machineId))?.rpcEndpoint)
      .toBe(`${relayUrl(domainsFromSettings(env), env.TENANT_ID)}/tunnel/${encodeURIComponent(grant.grant.machineId)}/rpc`);
  });

  it('rejects cross-account, cancelled, expired and revoked-machine delivery', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const foreign = await SELF.fetch(signedRequest('inspect', { userId: `u-${'0'.repeat(32)}`, pairingId: pairing.pairingId }, owner.deviceId, browserKey));
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
    expect((await SELF.fetch(signedRequest('cancel', { userId: owner.userId, pairingId: pairing.pairingId }, owner.deviceId, browserKey))).status).toBe(200);
    expect((await SELF.fetch(signedRequest('claim', claimBody(owner.userId, pairing), pairing.pairingId, machineKey))).status).toBe(403);
    const expired = await created(owner);
    await runInDurableObject(owner.vault, async (_instance, state) => {
      state.storage.sql.exec('UPDATE machine_pairings SET expires_at = ? WHERE pairing_id = ?', Date.now() - 1, expired.pairingId);
    });
    expect((await SELF.fetch(signedRequest('claim', claimBody(owner.userId, expired), expired.pairingId, machineKey))).status).toBe(403);
    const revoked = await created(owner);
    const grant = await approved(owner, revoked);
    await owner.vault.removeManagedDevice(grant.grant.machineId);
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: revoked.pairingId }, revoked.pairingId, machineKey))).status).toBe(403);
  });
});

describe('removing a paired computer from the account', () => {
  const services: AttachmentServices = {
    seal: async () => 'test-sealed-execution-secret',
    open: async () => { throw new Error('This fixture does not recover execution secrets'); },
    dispatch: async () => { throw new Error('Removal must not dispatch tools'); },
  };

  it('detaches a paired machine, removes its device and catalog entry, and ends its relay authority', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    const machineId = grant.grant.machineId;
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    const projectId = 'removal-project';
    const workspaceId = 'removal-workspace';
    const authority = env.PROJECT_AUTHORITY.getByName(`${owner.userId}:${projectId}`);
    const project = await authority.bootstrap({ id: projectId, name: 'Removal', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
    await env.USER_PROJECTS.getByName(owner.userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const space = env.SPACE_AUTHORITY.getByName(`${owner.userId}:${workspaceId}`);
    await space.runtimeSnapshot({ projectId, workspaceId });
    await runInDurableObject(space, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    expect((await space.runtimeMachineAttachments(machineId)).some((item) => item.state !== 'detached')).toBe(true);
    const relayAuthority = () => SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant, capability: 'space.control' }) });
    expect((await relayAuthority()).status).toBe(200);

    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect((await space.runtimeMachineAttachments(machineId)).every((item) => item.state === 'detached')).toBe(true);
    expect(await env.FLEET_CATALOG.getByName(owner.userId).getMachine(machineId)).toBeNull();
    expect((await relayAuthority()).status).toBe(401);
    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: false } });
  });

  /** A paired machine of a new account whose one project holds `count` workspaces, attached to those at `attached` the
   * way `runtimeCacheAttachmentRequest` attaches one: indexed in the fleet catalog, then written in the workspace. */
  async function pairedAmong(count: number, attached: readonly number[]) {
    const owner = await account();
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    const machineId = grant.grant.machineId;
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    const projectId = 'fleet-project';
    const authority = env.PROJECT_AUTHORITY.getByName(`${owner.userId}:${projectId}`);
    const project = await authority.bootstrap({ id: projectId, name: 'Fleet', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
    await env.USER_PROJECTS.getByName(owner.userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
    const workspaceIds = Array.from({ length: count }, (_, index) => `fleet-workspace-${String(index).padStart(2, '0')}`);
    for (const workspaceId of workspaceIds) {
      await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    }
    const catalog = env.FLEET_CATALOG.getByName(owner.userId);
    // A live account built the catalog's one-time index of older attachments long ago.
    expect(await catalog.machineWorkspaces(machineId)).toEqual([]);
    const spaces = attached.map((index) => {
      const workspaceId = workspaceIds[index]!;
      return { workspaceId, space: env.SPACE_AUTHORITY.getByName(`${owner.userId}:${workspaceId}`) };
    });
    for (const { workspaceId, space } of spaces) {
      await catalog.attachMachineWorkspace(machineId, { projectId, workspaceId });
      await space.runtimeSnapshot({ projectId, workspaceId });
      await runInDurableObject(space, async (_instance, state) => {
        await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
      });
    }
    const relayAuthority = async () => (await SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant, capability: 'space.control' }) })).status;
    return { owner, machineId, projectId, workspaceIds, spaces, catalog, relayAuthority };
  }
  const ReleasedWorkspace = z.object({ workspaceId: z.string() });
  const attachedIn = async (space: DurableObjectStub<SpaceAuthorityDO>, machineId: string) => (await space.runtimeMachineAttachments(machineId)).some((item) => item.state !== 'detached');

  it('visits only the workspaces the computer is attached to and answers removed', async () => {
    const { owner, machineId, workspaceIds, spaces, catalog, relayAuthority } = await pairedAmong(50, [7, 41]);
    const removedFrom = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeRemoveMachine');
    const released = vi.spyOn(SpaceAuthorityDO.prototype, 'releaseLostLifecycleClaims');

    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(released.mock.calls.map(([identity]) => ReleasedWorkspace.parse(identity).workspaceId).sort()).toEqual([workspaceIds[7], workspaceIds[41]]);
    expect(removedFrom).toHaveBeenCalledTimes(2);
    for (const { space } of spaces) expect(await attachedIn(space, machineId)).toBe(false);
    expect(await catalog.getMachine(machineId)).toBeNull();
    expect(await relayAuthority()).toBe(401);
  });

  it('names the workspace a failed release left and keeps the computer; a retry finishes and the audit row reads done', async () => {
    const { owner, machineId, projectId, spaces, catalog, relayAuthority } = await pairedAmong(6, [1, 4]);
    const [kept, failing] = spaces;
    if (!kept || !failing) throw new Error('Two attached workspaces were set up');
    const release = SpaceAuthorityDO.prototype.releaseLostLifecycleClaims;
    let failures = 1;
    vi.spyOn(SpaceAuthorityDO.prototype, 'releaseLostLifecycleClaims').mockImplementation(function (this: SpaceAuthorityDO, identity, holder) {
      if (failures > 0 && ReleasedWorkspace.parse(identity).workspaceId === failing.workspaceId) {
        failures -= 1;
        return Promise.reject(new Error('Durable Object reset'));
      }
      return release.call(this, identity, holder);
    });

    const first = JSON.stringify(await rpc(owner, 'machine.remove', { machineId }));
    expect(first).toContain('"status":"error"');
    expect(first).toContain(failing.workspaceId);
    expect(first).not.toContain(kept.workspaceId);
    expect(await catalog.getMachine(machineId)).not.toBeNull();
    expect(await relayAuthority()).toBe(200);
    expect(await attachedIn(kept.space, machineId)).toBe(false);
    expect(await attachedIn(failing.space, machineId)).toBe(true);
    expect(await catalog.machineWorkspaces(machineId)).toEqual([{ projectId, workspaceId: failing.workspaceId }]);

    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(await attachedIn(failing.space, machineId)).toBe(false);
    expect(await catalog.getMachine(machineId)).toBeNull();
    expect(await relayAuthority()).toBe(401);
    // The failed call's row is deleted; the call that removed the computer confirms its own.
    const outcomes = await runInDurableObject(env.AUDIT_LOG.getByName(owner.userId), async (_instance, state) =>
      state.storage.sql.exec<{ outcome: string }>("SELECT outcome FROM audit WHERE action='machine.remove'").toArray().map((row) => row.outcome));
    expect(outcomes).toEqual(['done']);
  });

  it('answers and audits a removal whose in-process caller gave up while it ran', async () => {
    const { owner, machineId, catalog } = await pairedAmong(3, [1]);
    const caller = new AbortController();
    const release = SpaceAuthorityDO.prototype.releaseLostLifecycleClaims;
    // An MCP tool's call budget runs out while the removal runs; its dispatch to `/rpc` is in-process and runs on.
    vi.spyOn(SpaceAuthorityDO.prototype, 'releaseLostLifecycleClaims').mockImplementation(function (this: SpaceAuthorityDO, identity, holder) {
      caller.abort(new Error('MCP call budget spent'));
      return release.call(this, identity, holder);
    });
    const body = stringify({ v: 1, path: 'machine.remove', input: { machineId } });
    const signature = signRpcRequest({ deviceId: owner.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: owner.key });
    const response = await worker.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, {
      method: 'POST', body, signal: caller.signal, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': owner.userId, 'x-gitspace-device': signature },
    }), env);

    expect(caller.signal.aborted).toBe(true);
    expect(parse(await response.text())).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(await catalog.getMachine(machineId)).toBeNull();
    const outcomes = await runInDurableObject(env.AUDIT_LOG.getByName(owner.userId), async (_instance, state) =>
      state.storage.sql.exec<{ outcome: string }>("SELECT outcome FROM audit WHERE action='machine.remove'").toArray().map((row) => row.outcome));
    expect(outcomes).toEqual(['done']);
  });

  it('releases what the index did not know of from the catalog sweep after the removal', async () => {
    const { owner, machineId, projectId, workspaceIds, catalog } = await pairedAmong(25, [2]);
    // An attachment written without its index row, as one written while the removal read the index; the workspace's own
    // write of its assignments, which lists it, comes after the removal.
    vi.spyOn(SpaceAuthorityDO.prototype, 'publishMachineAssignments').mockResolvedValue();
    const unindexed = workspaceIds[20]!;
    const space = env.SPACE_AUTHORITY.getByName(`${owner.userId}:${unindexed}`);
    await space.runtimeSnapshot({ projectId, workspaceId: unindexed });
    await runInDurableObject(space, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId: unindexed, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(await attachedIn(space, machineId)).toBe(true);

    const released = vi.spyOn(SpaceAuthorityDO.prototype, 'releaseLostLifecycleClaims');
    // The sweep's delay has passed.
    await runInDurableObject(catalog, async (_instance, state) => {
      state.storage.sql.exec("UPDATE machine_sweeps SET due_at=0; UPDATE fleet_alarms SET timestamp=0 WHERE owner='sweeps'");
    });
    // Twenty workspaces a run; the next run is due at once, and the workerd alarm may fire it before this does.
    expect(await runDurableObjectAlarm(catalog)).toBe(true);
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(catalog);
      expect(await runInDurableObject(catalog, async (_instance, state) => state.storage.sql.exec('SELECT machine_id FROM machine_sweeps').toArray())).toEqual([]);
    });
    expect(released.mock.calls.map(([identity]) => ReleasedWorkspace.parse(identity).workspaceId).sort()).toEqual(workspaceIds);
    expect(await attachedIn(space, machineId)).toBe(false);
  });

  it('starts a fleet catalog holding only the tables from before machine sweeps, keeps its data and sweeps after a removal', async () => {
    const { owner, machineId, projectId, workspaceIds, spaces, catalog, relayAuthority } = await pairedAmong(4, [1]);
    await runInDurableObject(catalog, async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE machine_sweeps');
    });
    await runInDurableObject(catalog, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    const restarted = env.FLEET_CATALOG.get(catalog.id);

    expect(await restarted.getMachine(machineId)).toMatchObject({ id: machineId, provider: 'physical' });
    expect(await restarted.machineWorkspaces(machineId)).toEqual([{ projectId, workspaceId: workspaceIds[1] }]);
    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(await attachedIn(spaces[0]!.space, machineId)).toBe(false);
    expect(await relayAuthority()).toBe(401);
    expect(await runInDurableObject(restarted, async (_instance, state) =>
      state.storage.sql.exec<{ machine_id: string; reason: string }>('SELECT machine_id,reason FROM machine_sweeps').toArray())).toEqual([{ machine_id: machineId, reason: 'machine-revoked' }]);
  });

  it('refuses destroy, sleep and resume on a paired computer and changes nothing', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    const machineId = grant.grant.machineId;
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    const projectId = 'refusal-project';
    const workspaceId = 'refusal-workspace';
    const authority = env.PROJECT_AUTHORITY.getByName(`${owner.userId}:${projectId}`);
    const project = await authority.bootstrap({ id: projectId, name: 'Refusal', repositoryReference: null, baseBranch: 'main', createdBy: machineId });
    await env.USER_PROJECTS.getByName(owner.userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const space = env.SPACE_AUTHORITY.getByName(`${owner.userId}:${workspaceId}`);
    await space.runtimeSnapshot({ projectId, workspaceId });
    await runInDurableObject(space, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    const relayAuthority = () => SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant, capability: 'space.control' }) });
    const catalog = env.FLEET_CATALOG.getByName(owner.userId);
    const before = await catalog.getMachine(machineId);
    expect(before).toMatchObject({ provider: 'physical' });
    const attachmentsBefore = await space.runtimeMachineAttachments(machineId);
    const refusal = async (path: string) => {
      const result = await rpc(owner, path, { machineId });
      expect(result).toMatchObject({ status: 'error' });
      return JSON.stringify(result);
    };

    expect(await refusal('machine.destroy')).toContain('remove it with machine.remove');
    expect(await refusal('machine.sleep')).toContain("power isn't managed by GitSpace");
    expect(await refusal('machine.resume')).toContain("power isn't managed by GitSpace");

    expect(await catalog.getMachine(machineId)).toEqual(before);
    expect(await space.runtimeMachineAttachments(machineId)).toEqual(attachmentsBefore);
    expect(attachmentsBefore.some((item) => item.state !== 'detached')).toBe(true);
    expect((await relayAuthority()).status).toBe(200);
  });

  it('removes a paired computer left in error by an earlier destroy', async () => {
    const owner = await account();
    const pairing = await created(owner);
    const grant = await approved(owner, pairing);
    const machineId = grant.grant.machineId;
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    const catalog = env.FLEET_CATALOG.getByName(owner.userId);
    const stored = await catalog.getMachine(machineId);
    if (!stored) throw new Error('Approved pairing has no catalog entry');
    await catalog.putMachine({ ...stored, state: 'error', desiredState: 'removed', error: 'Physical machines must be unenrolled by their owner' });

    expect(await rpc(owner, 'machine.remove', { machineId })).toMatchObject({ status: 'ok', value: { machineId, removed: true } });
    expect(await catalog.getMachine(machineId)).toBeNull();
  });

  it('refuses a cloud machine and leaves it in the catalog', async () => {
    const owner = await account();
    const catalog = env.FLEET_CATALOG.getByName(owner.userId);
    await catalog.putMachine({ id: 'sandbox-kept', label: 'Cloud', state: 'online', rpcEndpoint: 'https://sandbox.invalid/rpc', kind: 'sandbox', provider: 'cloudflare-sandbox', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null });
    expect(await rpc(owner, 'machine.remove', { machineId: 'sandbox-kept' })).toMatchObject({ status: 'error' });
    expect(await catalog.getMachine('sandbox-kept')).not.toBeNull();
  });
});

describe('removing the person who paired a machine or invited people', () => {
  const DOMAIN = 'studio.crumbco.example';
  /** `from`, acting as `principalId`, invites `email` as `accountRole` with a recovery-key step-up, and a new browser
   * joins on the link: the People page and the join page. */
  async function joined(from: TestAccount, principalId: string, email: string, accountRole: 'admin' | 'member') {
    const issuedAt = Date.now();
    const invite = signDeviceInvite({
      version: 1, userId: from.userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
      canDelegate: true, issuedAt, expiresAt: issuedAt + TEAM_INVITE_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, from.key, { kind: 'device', deviceId: from.deviceId });
    const stepUp = await recoveryProof(from, { purpose: 'team.invite.create', targets: [invite.invite.inviteId] });
    const team = await from.vault.createTeamInvite({ invite, email, accountRole, projects: [], actor: { principalId, deviceId: from.deviceId, stepUp } });
    if (team.status !== 'ok') throw new Error(team.error.message);
    return { ...await redeemed(from, invite), principalId: team.value.principalId };
  }
  /** `from`'s own second browser: a browser invitation it registers (no passkey is enrolled, so it takes no step-up),
   * redeemed. */
  async function ownBrowser(from: TestAccount): Promise<TestAccount> {
    const issuedAt = Date.now();
    const invite = signDeviceInvite({
      version: 1, userId: from.userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
      canDelegate: true, issuedAt, expiresAt: issuedAt + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, from.key, { kind: 'device', deviceId: from.deviceId });
    const path = '/v1/devices/browser-invitations/create';
    const body = new TextEncoder().encode(JSON.stringify({ userId: from.userId, invite }));
    const registered = await SELF.fetch(new URL(path, env.ACCOUNT_URL), { method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-gitspace-user': from.userId,
      'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path, body }),
    } });
    expect(registered.status).toBe(200);
    return redeemed(from, invite);
  }
  /** A new browser enrolling on `invite`, as the join page does. */
  async function redeemed(from: TestAccount, invite: SignedDeviceInvite): Promise<TestAccount> {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Laptop', boundAt: Date.now(), signingPrivateKey: key });
    const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
    expect(response.status).toBe(200);
    return { userId: from.userId, vault: from.vault, deviceId: binding.deviceId, key };
  }
  /** An API client `from`'s browser issued before bots replaced them. */
  async function client(from: TestAccount): Promise<TestAccount> {
    return { userId: from.userId, vault: from.vault, ...await delegatedClient(from.vault, from, { label: 'Release script' }) };
  }
  /** A browser `from`'s browser signs, enrolling with no invitation registered and claiming binding time `boundAt`. */
  async function signedBrowser(from: TestAccount, boundAt: number) {
    const invite = signDeviceInvite({
      version: 1, userId: from.userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read'],
      canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, from.key, { kind: 'device', deviceId: from.deviceId });
    const key = crypto.getRandomValues(new Uint8Array(32));
    return from.vault.enrollDevice({ invite, binding: createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Laptop', boundAt, signingPrivateKey: key }) });
  }
  /** The HTTP status each of `devices` gets for one account read. */
  const answers = async (devices: Record<string, TestAccount>) => Object.fromEntries(await Promise.all(Object.entries(devices)
    .map(async ([name, device]) => [name, (await rpcResponse(device, 'people.list', {})).status])));

  /** An Owner; an Admin who joined on the Owner's link, has a second browser and an API client, and paired a machine;
   * Ada, a Member who joined on the Admin's link, with her own API client. */
  async function team() {
    const owner = await account(true, null);
    await owner.vault.addAllowedDomain({ domain: DOMAIN, actor: owner.userId });
    const admin = await joined(owner, owner.userId, `theo@${DOMAIN}`, 'admin');
    const ada = await joined(admin, admin.principalId, `ada@${DOMAIN}`, 'member');
    const pairing = await created(admin);
    const grant = await approved(admin, pairing);
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    const theirs = { admin, adminBrowser: await ownBrowser(admin), adminClient: await client(admin) };
    const others = { ada, adaClient: await client(ada) };
    const machine = async () => ({
      relay: (await SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant, capability: 'space.control' }) })).status,
      control: (await SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(createSignedControlRequest({ userId: owner.userId, machineId: grant.grant.machineId, operation: 'settings.get', payload: {}, signingPrivateKey: machineKey })) })).status,
    });
    expect(await machine()).toEqual({ relay: 200, control: 200 });
    expect(await answers({ ...theirs, ...others })).toEqual({ admin: 200, adminBrowser: 200, adminClient: 200, ada: 200, adaClient: 200 });
    return { owner, admin, ada, grant, theirs, others, machine };
  }

  it('keeps the machine the removed Admin paired and the people they invited, and ends the Admin\'s own browsers and clients', async () => {
    const { owner, admin, ada, grant, theirs, others, machine } = await team();
    expect(await rpc(owner, 'people.remove', { principalId: admin.principalId })).toMatchObject({ status: 'ok', value: { revokedDevices: 3 } });

    expect(await machine()).toEqual({ relay: 200, control: 200 });
    expect(await env.FLEET_CATALOG.getByName(owner.userId).getMachine(grant.grant.machineId)).not.toBeNull();
    expect(await answers(others)).toEqual({ ada: 200, adaClient: 200 });
    expect(await answers(theirs)).toEqual({ admin: 401, adminBrowser: 401, adminClient: 401 });
    // Ada's browser still vouches for what it signs (a browser it signs stops only at the missing invitation); the
    // removed Admin's browser vouches for nothing, whatever binding time it claims.
    expect(await signedBrowser(ada, Date.now())).toMatchObject({ status: 'error', error: { code: 'BROWSER_INVITATION_UNREGISTERED' } });
    expect(await signedBrowser(admin, Date.now() - 30_000)).toMatchObject({ status: 'error', error: { code: 'INVALID_DEVICE_INVITE' } });
    // Nor does it mint a machine grant the vault would register, or re-sign the paired machine's grant for the relay.
    const forged = { ...grant.grant, machineId: 'physical-forged', generation: 1 };
    expect(await owner.vault.registerDevice({ grant: forged, issuerChain: grant.issuerChain, signature: credentialProtocolBase64.encode(ed25519.sign(credentialAuthorityGrantPayload(forged), admin.key)) }))
      .toMatchObject({ status: 'error', error: { code: 'INVALID_DEVICE_GRANT' } });
    const resigned = { ...grant.grant, expiresAt: (grant.grant.expiresAt ?? 0) - 1 };
    const relayed = await SELF.fetch('https://auth.test/v1/relay/authorize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant: { grant: resigned, issuerChain: grant.issuerChain, signature: credentialProtocolBase64.encode(ed25519.sign(credentialAuthorityGrantPayload(resigned), admin.key)) }, capability: 'space.control' }) });
    expect(relayed.status).toBe(401);
  });

  it('ends everything issued through a browser that is revoked rather than its person removed', async () => {
    const { owner, admin, others, machine } = await team();
    expect(await owner.vault.revokeDeviceGrant(admin.deviceId, owner.userId)).toMatchObject({ status: 'ok' });
    expect(await machine()).toEqual({ relay: 401, control: 401 });
    expect(await answers(others)).toEqual({ ada: 401, adaClient: 401 });
  });

  it('pairs a Member\'s computer as theirs ("Mine") and refuses them a team machine; an Admin\'s pairing that names neither is the team\'s', async () => {
    const { owner, ada, grant } = await team();
    const catalog = env.FLEET_CATALOG.getByName(owner.userId);
    expect(await catalog.getMachine(grant.grant.machineId)).not.toHaveProperty('owner');
    for (const body of [{ userId: owner.userId, owner: 'team' }, { userId: owner.userId }]) {
      const refused = await SELF.fetch(signedRequest('create', body, ada.deviceId, ada.key));
      expect(await refused.json()).toMatchObject({ status: 'error', error: { code: 'PAIRING_FORBIDDEN', message: 'Your team role (Member) can\'t manage team machines and browsers: Owners and Admins pair team machines' } });
    }
    const pairing = await created(ada, 'mine');
    const mine = await approved(ada, pairing);
    expect((await SELF.fetch(signedRequest('poll', { userId: owner.userId, pairingId: pairing.pairingId }, pairing.pairingId, machineKey))).status).toBe(200);
    expect(await catalog.getMachine(mine.grant.machineId)).toMatchObject({ id: mine.grant.machineId, owner: ada.principalId });
  });
});
