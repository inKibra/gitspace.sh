import { describe, expect, it, vi } from 'vitest';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  createDeviceBinding, createSignedControlRequest, credentialProtocolBase64, signDeviceInvite, signRpcRequest,
  SIGNED_UPLOAD_MAX_AGE_MS, type DeviceGrantRecord,
} from '@gitspace/protocol';
import { DeviceAuthorityCache, DeviceVerifier, type DeviceAuthoritySnapshot, type DevicePrincipalRecord, type DeviceRegistrySnapshot, type MachineCredential, type PrincipalRecord } from '../src/device-authority.js';
import { tenantRootPrivateKey as rootKey } from './setup.js';

const userId = 'u-device-authority';
const machineKey = ed25519.utils.randomSecretKey();
const deviceKey = ed25519.utils.randomSecretKey();
const machine: MachineCredential = {
  machineId: 'machine', generation: 1, grant: null, capabilities: ['storage.access'],
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
  exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(x25519.utils.randomSecretKey())),
};
const invite = signDeviceInvite({
  version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read'],
  canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://test.gitspace.sh',
}, rootKey);
const binding = createDeviceBinding({
  inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), label: 'Browser', boundAt: Date.now(),
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(deviceKey)), signingPrivateKey: deviceKey,
});
const device: DeviceGrantRecord = { invite, binding, generation: 1, revokedAt: null };

function registry(devices: DeviceGrantRecord[], machines: MachineCredential[] = [machine], people?: { principals: PrincipalRecord[]; devicePrincipals: DevicePrincipalRecord[] }): DeviceRegistrySnapshot {
  return { userId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(rootKey)), machines, devices, ...people };
}

function snapshot(value: DeviceRegistrySnapshot): DeviceAuthoritySnapshot {
  const now = Date.now();
  return {
    registry: value,
    account: {
      authorization: { status: 'active', checkedAt: now, refreshAt: now + 15_000, expiresAt: now + 60_000 },
      record: { userId, handle: 'test', status: 'active', reason: null, createdAt: now, updatedAt: now, tenantHostname: 'test.gitspace.sh', tenantRelease: null, tenantProvisionedAt: now, lastError: null },
    },
  };
}

function verifier(value: DeviceRegistrySnapshot): DeviceVerifier {
  return new DeviceVerifier({
    userId: value.userId,
    rootPublicKey: value.rootPublicKey,
    machine: (machineId) => value.machines.find((candidate) => candidate.machineId === machineId) ?? null,
    device: (deviceId) => value.devices.find((candidate) => candidate.binding.deviceId === deviceId) ?? null,
    devicePrincipal: (deviceId) => value.devicePrincipals?.find((row) => row.deviceId === deviceId)?.principalId ?? null,
  });
}

describe('signed request window', () => {
  const now = Date.now();
  const control = (offsetMs: number, signingPrivateKey = machineKey) => createSignedControlRequest({
    userId, machineId: machine.machineId, operation: 'settings.get', payload: {}, signingPrivateKey, timestamp: now + offsetMs,
  });

  it('admits machine controls within 60 seconds of the verifier clock in either direction', () => {
    const current = verifier(registry([device]));
    for (const offset of [-59_000, 59_000]) {
      expect(current.authorizeControl(control(offset), 'storage.access', 60_000, now)).toEqual({ status: 'ok', value: { machineId: 'machine', generation: 1 } });
    }
    for (const offset of [-61_000, 61_000]) {
      expect(current.authorizeControl(control(offset), 'storage.access', 60_000, now)).toMatchObject({ status: 'error', error: { code: 'REQUEST_EXPIRED', message: 'Signed request expired' } });
    }
    // Only a validly signed proof learns its clock is off.
    expect(current.authorizeControl(control(-61_000, ed25519.utils.randomSecretKey()), 'storage.access', 60_000, now)).toMatchObject({ error: { code: 'DEVICE_UNAUTHORIZED' } });
    // A buffered upload keeps its own longer window.
    const upload = createSignedControlRequest({ userId, machineId: 'machine', operation: 'data.put', payload: {}, signingPrivateKey: machineKey, timestamp: now - 10 * 60_000 });
    expect(current.authorizeControl(upload, 'storage.access', SIGNED_UPLOAD_MAX_AGE_MS, now)).toMatchObject({ status: 'ok' });
  });

  it('admits device requests within 60 seconds and reports only the clock as expired', () => {
    const current = verifier(registry([device]));
    const body = new TextEncoder().encode('{"v":1}');
    const request = (offsetMs: number) => current.authorizeRequest({
      header: signRpcRequest({ deviceId: binding.deviceId, signingPrivateKey: deviceKey, method: 'POST', path: '/rpc', body, timestamp: now + offsetMs }),
      method: 'POST', target: '/rpc', body, capabilities: ['rpc.read'], accountScope: true,
    }, now);
    expect(request(-59_000)).toMatchObject({ status: 'ok', value: { device: { deviceId: binding.deviceId, generation: 1 } } });
    expect(request(61_000)).toMatchObject({ status: 'error', error: { code: 'REQUEST_EXPIRED' } });
  });

  it('names a revoked device on a signed POST, so the browser holding it drops it', () => {
    const current = verifier(registry([{ ...device, generation: 2, revokedAt: now - 1_000 }]));
    const body = new TextEncoder().encode('{"v":1}');
    expect(current.authorizeRequest({
      header: signRpcRequest({ deviceId: binding.deviceId, signingPrivateKey: deviceKey, method: 'POST', path: '/rpc', body, timestamp: now }),
      method: 'POST', target: '/rpc', body, capabilities: ['rpc.read'], accountScope: true,
    }, now)).toMatchObject({ status: 'error', error: { code: 'RPC_DEVICE_UNKNOWN' } });
  });
});

describe('isolate device authority cache', () => {
  it('serves one load per refresh period and replaces it with one background load', async () => {
    let now = Date.now();
    let loads = 0;
    const cache = new DeviceAuthorityCache(async () => { loads++; return snapshot(registry([device])); }, { now: () => now });
    const first = await cache.current();
    expect(first).not.toBeNull();
    now += 29_000;
    expect(await cache.current()).toBe(first);
    expect(loads).toBe(1);
    now += 2_000;
    // A copy older than the refresh period is still served while a single load replaces it.
    expect(await Promise.all([cache.current(), cache.current(), cache.current()])).toEqual([first, first, first]);
    expect(loads).toBe(2);
    await vi.waitFor(async () => expect(await cache.current()).not.toBe(first));
    expect(loads).toBe(2);
  });

  it('applies a revocation once the cached registry refreshes', async () => {
    let now = Date.now();
    let current = registry([device]);
    const cache = new DeviceAuthorityCache(async () => snapshot(current), { now: () => now });
    expect((await cache.current())?.device(binding.deviceId, now)).toMatchObject({ deviceId: binding.deviceId });
    current = registry([{ ...device, generation: 2, revokedAt: now }]);
    now += 10_000;
    expect((await cache.current())?.device(binding.deviceId, now)).toMatchObject({ deviceId: binding.deviceId });
    now += 21_000;
    await cache.current();
    await vi.waitFor(async () => expect((await cache.current())?.device(binding.deviceId, now)).toBeNull());
  });

  it('fails closed once the last successful load is two minutes old, then recovers', async () => {
    let now = Date.now();
    let available = true;
    const cache = new DeviceAuthorityCache(async () => {
      if (!available) throw new Error('Vault unavailable');
      return snapshot(registry([device]));
    }, { now: () => now });
    expect(await cache.current()).not.toBeNull();
    available = false;
    now += 119_000;
    expect(await cache.current()).not.toBeNull();
    now += 1_000;
    expect(await cache.current()).toBeNull();
    available = true;
    expect(await cache.current()).not.toBeNull();
  });

  it('looks up a credential missing from the cache in a load that starts after the request', async () => {
    const now = Date.now();
    let current = registry([]);
    const cache = new DeviceAuthorityCache(async () => snapshot(current), { now: () => now });
    expect((await cache.current())?.device(binding.deviceId, now)).toBeNull();
    current = registry([device]);
    expect((await cache.refreshed())?.device(binding.deviceId, now)).toMatchObject({ deviceId: binding.deviceId });
  });

  it('never serves a view the vault invalidated, even when the reload fails', async () => {
    const now = Date.now();
    let available = true;
    const cache = new DeviceAuthorityCache(async () => {
      if (!available) throw new Error('Vault unavailable');
      return snapshot(registry([device]));
    }, { now: () => now });
    expect(await cache.current()).not.toBeNull();
    available = false;
    cache.invalidate();
    expect(await cache.current()).toBeNull();
  });

  it('carries the principal tables through a loaded snapshot', async () => {
    const people: { principals: PrincipalRecord[]; devicePrincipals: DevicePrincipalRecord[] } = {
      principals: [{ principalId: userId, kind: 'person', displayName: null, createdAt: 1 }, { principalId: 'helper', kind: 'bot', displayName: 'Helper', createdAt: 2 }],
      devicePrincipals: [{ deviceId: device.binding.deviceId, principalId: 'helper' }],
    };
    const view = await new DeviceAuthorityCache(async () => snapshot(registry([device], [machine], people))).current();
    expect(view?.registry?.principals).toEqual(people.principals);
    expect(view?.registry?.devicePrincipal(device.binding.deviceId)).toBe('helper');
  });

  it('loads a snapshot from a vault older than the principal tables', async () => {
    const view = await new DeviceAuthorityCache(async () => snapshot(registry([device]))).current();
    expect(view?.registry?.principals).toBeUndefined();
    expect(view?.registry?.devicePrincipal(device.binding.deviceId)).toBeNull();
    expect(view?.registry?.device(device.binding.deviceId)).toEqual(device);
  });
});

describe('request principal', () => {
  const parentKey = ed25519.utils.randomSecretKey();
  const parentInvite = signDeviceInvite({ ...invite.invite, inviteId: crypto.randomUUID(), canDelegate: true }, rootKey);
  const parent: DeviceGrantRecord = {
    invite: parentInvite, generation: 1, revokedAt: null,
    binding: createDeviceBinding({
      inviteId: parentInvite.invite.inviteId, deviceId: crypto.randomUUID(), label: 'Parent', boundAt: Date.now(),
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(parentKey)), signingPrivateKey: parentKey,
    }),
  };
  const childKey = ed25519.utils.randomSecretKey();
  const childInvite = signDeviceInvite({ ...invite.invite, inviteId: crypto.randomUUID(), kind: 'client' }, parentKey, { kind: 'device', deviceId: parent.binding.deviceId });
  const child: DeviceGrantRecord = {
    invite: childInvite, generation: 1, revokedAt: null,
    binding: createDeviceBinding({
      inviteId: childInvite.invite.inviteId, deviceId: crypto.randomUUID(), label: 'Child', boundAt: Date.now(),
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(childKey)), signingPrivateKey: childKey,
    }),
  };
  const owner: PrincipalRecord = { principalId: userId, kind: 'person', displayName: null, createdAt: 1 };
  const helper: PrincipalRecord = { principalId: 'helper', kind: 'bot', displayName: 'Helper', createdAt: 2 };
  const other: PrincipalRecord = { principalId: 'other', kind: 'person', displayName: 'Other', createdAt: 3 };

  /** The request's principal and account role, or the refusal's code. */
  async function admitted(value: DeviceRegistrySnapshot, deviceId: string, signingPrivateKey: Uint8Array) {
    const view = await new DeviceAuthorityCache(async () => snapshot(value)).current();
    const body = new TextEncoder().encode('{"v":1}');
    const now = Date.now();
    const authorized = view?.authorizeRequest({
      header: signRpcRequest({ deviceId, signingPrivateKey, method: 'POST', path: '/rpc', body, timestamp: now }),
      method: 'POST', target: '/rpc', body, capabilities: ['rpc.read'], accountScope: true,
    }, now);
    if (!authorized) throw new Error('No view loaded');
    return authorized.status === 'ok' ? { principalId: authorized.value.principalId, accountRole: authorized.value.accountRole } : authorized.error.code;
  }

  async function principalOf(value: DeviceRegistrySnapshot, deviceId: string, signingPrivateKey: Uint8Array): Promise<string | null> {
    const result = await admitted(value, deviceId, signingPrivateKey);
    return typeof result === 'string' ? null : result.principalId;
  }

  it('returns the principal\'s account role, an owner\'s when the vault predates roles, and refuses a removed or unknown principal', async () => {
    const mapped = (principals: PrincipalRecord[]) => registry([device], [machine], { principals, devicePrincipals: [{ deviceId: binding.deviceId, principalId: 'other' }] });
    expect(await admitted(mapped([owner, { ...other, accountRole: 'member' }]), binding.deviceId, deviceKey)).toEqual({ principalId: 'other', accountRole: 'member' });
    expect(await admitted(mapped([owner, { ...other, accountRole: 'admin', status: 'active' }]), binding.deviceId, deviceKey)).toEqual({ principalId: 'other', accountRole: 'admin' });
    expect(await admitted(mapped([owner, other]), binding.deviceId, deviceKey)).toEqual({ principalId: 'other', accountRole: 'owner' });
    expect(await admitted(mapped([owner, { ...other, accountRole: 'member', status: 'removed' }]), binding.deviceId, deviceKey)).toBe('PRINCIPAL_REMOVED');
    expect(await admitted(mapped([owner]), binding.deviceId, deviceKey)).toBe('PRINCIPAL_UNKNOWN');
    expect(await admitted(registry([device]), binding.deviceId, deviceKey)).toEqual({ principalId: userId, accountRole: 'owner' });
  });

  it('resolves a device with no mapping row to the owner', async () => {
    const people = { principals: [owner, helper], devicePrincipals: [{ deviceId: parent.binding.deviceId, principalId: 'helper' }] };
    expect(await principalOf(registry([device, parent], [machine], people), binding.deviceId, deviceKey)).toBe(userId);
  });

  it('resolves a mapped device to its principal', async () => {
    const people = { principals: [owner, helper], devicePrincipals: [{ deviceId: binding.deviceId, principalId: 'helper' }] };
    expect(await principalOf(registry([device], [machine], people), binding.deviceId, deviceKey)).toBe('helper');
  });

  it('gives a delegated device the principal of the nearest mapped issuer', async () => {
    const inherited = { principals: [owner, helper], devicePrincipals: [{ deviceId: parent.binding.deviceId, principalId: 'helper' }] };
    expect(await principalOf(registry([parent, child], [machine], inherited), child.binding.deviceId, childKey)).toBe('helper');
    const own = { principals: [owner, helper, other], devicePrincipals: [...inherited.devicePrincipals, { deviceId: child.binding.deviceId, principalId: 'other' }] };
    expect(await principalOf(registry([parent, child], [machine], own), child.binding.deviceId, childKey)).toBe('other');
  });

  it('resolves every device to the owner on a snapshot from a vault older than the principal tables', async () => {
    expect(await principalOf(registry([device]), binding.deviceId, deviceKey)).toBe(userId);
    expect(await principalOf(registry([parent, child]), child.binding.deviceId, childKey)).toBe(userId);
  });
});

describe('bot-anchored clients', () => {
  const signerKey = ed25519.utils.randomSecretKey();
  const signerInvite = signDeviceInvite({ ...invite.invite, inviteId: crypto.randomUUID(), canDelegate: true }, rootKey);
  const signer: DeviceGrantRecord = {
    invite: signerInvite, generation: 1, revokedAt: null,
    binding: createDeviceBinding({
      inviteId: signerInvite.invite.inviteId, deviceId: crypto.randomUUID(), label: 'Theo’s browser', boundAt: Date.now() - 1_000,
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signerKey)), signingPrivateKey: signerKey,
    }),
  };
  const issuedAt = Date.now();
  const clientKey = ed25519.utils.randomSecretKey();
  const clientInvite = signDeviceInvite({ ...invite.invite, inviteId: crypto.randomUUID(), kind: 'client', issuedAt }, signerKey, { kind: 'principal', principalId: 'release-bot', signer: { kind: 'device', deviceId: signer.binding.deviceId } });
  const client: DeviceGrantRecord = {
    invite: clientInvite, generation: 1, revokedAt: null,
    binding: createDeviceBinding({
      inviteId: clientInvite.invite.inviteId, deviceId: crypto.randomUUID(), label: 'Claude Code', boundAt: issuedAt,
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(clientKey)), signingPrivateKey: clientKey,
    }),
  };
  const theo: PrincipalRecord = { principalId: userId, kind: 'person', displayName: 'Theo', createdAt: 1, accountRole: 'owner' };
  const bot: PrincipalRecord = { principalId: 'release-bot', kind: 'bot', displayName: 'Release bot', createdAt: 2, accountRole: 'member', sponsor: userId };
  const people = (principals: PrincipalRecord[]) => ({ principals, devicePrincipals: [] });

  async function admitted(value: DeviceRegistrySnapshot) {
    const view = await new DeviceAuthorityCache(async () => snapshot(value)).current();
    const body = new TextEncoder().encode('{"v":1}');
    const now = Date.now();
    const authorized = view?.authorizeRequest({
      header: signRpcRequest({ deviceId: client.binding.deviceId, signingPrivateKey: clientKey, method: 'POST', path: '/rpc', body, timestamp: now }),
      method: 'POST', target: '/rpc', body, capabilities: ['rpc.read'], accountScope: true,
    }, now);
    if (!authorized) throw new Error('No view loaded');
    return authorized.status === 'ok' ? { principalId: authorized.value.principalId, accountRole: authorized.value.accountRole } : authorized.error;
  }

  it('acts as its active, sponsored bot and survives the revocation of the browser that signed it', async () => {
    expect(await admitted(registry([signer, client], [machine], people([theo, bot])))).toEqual({ principalId: 'release-bot', accountRole: 'member' });
    const revoked = { ...signer, revokedAt: issuedAt + 1 };
    expect(await admitted(registry([revoked, client], [machine], people([theo, bot])))).toEqual({ principalId: 'release-bot', accountRole: 'member' });
  });

  it('refuses a blocked bot’s client, naming why', async () => {
    expect(await admitted(registry([signer, client], [machine], people([theo, { ...bot, sponsor: null }])))).toEqual({
      code: 'BOT_BLOCKED', message: 'Release bot’s sign-ins are blocked until an Admin or Owner takes it over',
    });
  });

  it('refuses a client anchored on an unknown bot, a removed bot or a person', async () => {
    expect(await admitted(registry([signer, client], [machine], people([theo])))).toMatchObject({ code: 'PRINCIPAL_UNKNOWN' });
    expect(await admitted(registry([signer, client], [machine], people([theo, { ...bot, status: 'removed' }])))).toMatchObject({ code: 'PRINCIPAL_UNKNOWN' });
    expect(await admitted(registry([signer, client], [machine], people([theo, { ...bot, kind: 'person' }])))).toMatchObject({ code: 'PRINCIPAL_UNKNOWN' });
    expect(await admitted(registry([signer, client]))).toMatchObject({ code: 'PRINCIPAL_UNKNOWN' });
  });
});
