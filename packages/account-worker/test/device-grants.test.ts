import { describe, expect, it } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  createDeviceBinding,
  createSignedControlRequest,
  credentialProtocolBase64,
  signCredentialAuthorityGrant,
  signDeviceInvite,
  verifyDeviceGrantRecord,
  type DeviceGrantRecord,
  type SignedDeviceInvite,
} from '@gitspace/protocol';

import { listComputers } from './machines.js';
import { tenantRootPrivateKey as rootPrivateKey } from './setup.js';
import { delegatedClient } from './fixtures/delegated-client.js';
const machinePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 33);
const browserPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 90);

async function bootstrapUser(): Promise<string> {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({
    userId,
    rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(rootPrivateKey)),
    vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)),
  });
  await vault.registerDevice(signCredentialAuthorityGrant({
    version: 1, userId, machineId: 'machine-a',
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machinePrivateKey)),
    exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(new Uint8Array(32).fill(5))),
    capabilities: ['space.control'], generation: 1,
  }, rootPrivateKey));
  await listComputers(['machine-a']);
  return userId;
}

function invite(userId: string, expiresAt = Date.now() + 60_000) {
  return signDeviceInvite({
    version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' },
    capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'devices.manage'], canDelegate: true, issuedAt: Date.now(), expiresAt, grantTtlMs: null, enrollUrl: 'https://auth.test',
  }, rootPrivateKey);
}

async function enroll(signedInvite: SignedDeviceInvite, privateKey = browserPrivateKey): Promise<Response> {
  const binding = createDeviceBinding({
    inviteId: signedInvite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(privateKey)),
    label: 'Chrome', boundAt: Date.now(), signingPrivateKey: privateKey,
  });
  return SELF.fetch('https://auth.test/v1/devices/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: signedInvite, binding }) });
}

async function listDevices(userId: string): Promise<Response> {
  const request = createSignedControlRequest({ userId, machineId: 'machine-a', operation: 'devices.list', payload: {}, signingPrivateKey: machinePrivateKey });
  return SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
}

describe('device grants', () => {
  it('redeems an invite once, lists a verifiable record, and revokes it', async () => {
    const userId = await bootstrapUser();
    const signedInvite = invite(userId);
    const enrolled = await enroll(signedInvite);
    expect(enrolled.status).toBe(200);
    const { value } = await enrolled.json() as { value: { deviceId: string; expiresAt: number | null } };
    expect(value.expiresAt).toBeNull();

    const replay = await enroll(signedInvite, Uint8Array.from({ length: 32 }, (_, index) => index + 120));
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: { code: 'DEVICE_INVITE_USED' } });

    const listed = await listDevices(userId);
    expect(listed.status).toBe(200);
    const records = (await listed.json() as { value: DeviceGrantRecord[] }).value;
    expect(records).toHaveLength(1);
    const verified = verifyDeviceGrantRecord(records[0]!, ed25519.getPublicKey(rootPrivateKey));
    expect(verified).toMatchObject({ deviceId: value.deviceId, kind: 'browser', label: 'Chrome', capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'devices.manage'] });

    expect(await env.CREDENTIALS.getByName(userId).revokeDeviceGrant(value.deviceId)).toMatchObject({ status: 'ok' });
    const after = (await (await listDevices(userId)).json() as { value: DeviceGrantRecord[] }).value;
    expect(after[0]).toMatchObject({ generation: 2 });
    expect(after[0]?.revokedAt).not.toBeNull();
    expect(verifyDeviceGrantRecord(after[0]!, ed25519.getPublicKey(rootPrivateKey))).toBeNull();
  });

  it('rejects expired invites, foreign roots, and mismatched bindings', async () => {
    const userId = await bootstrapUser();
    const expired = await enroll(invite(userId, Date.now() - 1));
    expect(await expired.json()).toMatchObject({ error: { code: 'DEVICE_INVITE_EXPIRED' } });

    const foreign = signDeviceInvite({ ...invite(userId).invite, inviteId: crypto.randomUUID() }, Uint8Array.from({ length: 32 }, () => 42));
    expect(await (await enroll(foreign)).json()).toMatchObject({ error: { code: 'INVALID_DEVICE_INVITE' } });

    const signedInvite = invite(userId);
    const binding = createDeviceBinding({
      inviteId: crypto.randomUUID(), deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserPrivateKey)),
      label: 'Chrome', boundAt: Date.now(), signingPrivateKey: browserPrivateKey,
    });
    const mismatched = await SELF.fetch('https://auth.test/v1/devices/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: signedInvite, binding }) });
    expect(await mismatched.json()).toMatchObject({ error: { code: 'INVALID_DEVICE_BINDING' } });
  });

  it('verifies a client an enrolled browser delegated only within the browser\'s own rights, and not once the browser is revoked', async () => {
    const userId = await bootstrapUser();
    const browser = await enroll(invite(userId));
    const { value: browserDevice } = await browser.json() as { value: { deviceId: string } };
    const vault = env.CREDENTIALS.getByName(userId);
    const issuer = { userId, deviceId: browserDevice.deviceId, key: browserPrivateKey };
    const client = await delegatedClient(vault, issuer, { label: 'CI', capabilities: ['rpc.read'] });
    // The browser holds no fleet.control, so a client it delegates can't either.
    const escalated = await delegatedClient(vault, issuer, { label: 'CI escalated', capabilities: ['rpc.read', 'fleet.control'] });
    const records = (await (await listDevices(userId)).json() as { value: DeviceGrantRecord[] }).value;
    const resolve = (deviceId: string) => records.find((record) => record.binding.deviceId === deviceId) ?? null;
    expect(verifyDeviceGrantRecord(resolve(client.deviceId)!, ed25519.getPublicKey(rootPrivateKey), Date.now(), resolve)).toMatchObject({ kind: 'client', capabilities: ['rpc.read'] });
    expect(verifyDeviceGrantRecord(resolve(escalated.deviceId)!, ed25519.getPublicKey(rootPrivateKey), Date.now(), resolve)).toBeNull();
    // Revoking the browser silently invalidates the key it minted.
    await vault.revokeDeviceGrant(browserDevice.deviceId);
    const after = (await (await listDevices(userId)).json() as { value: DeviceGrantRecord[] }).value;
    const resolveAfter = (deviceId: string) => after.find((record) => record.binding.deviceId === deviceId) ?? null;
    expect(verifyDeviceGrantRecord(resolveAfter(client.deviceId)!, ed25519.getPublicKey(rootPrivateKey), Date.now(), resolveAfter)).toBeNull();
  });
});

describe('account provider credentials', () => {
  it('round-trips, rotates, and deletes a write-only Composio key', async () => {
    const userId = await bootstrapUser();
    const vault = env.CREDENTIALS.getByName(userId);
    const firstKey = 'composio-test-key-first-value';
    const secondKey = 'composio-test-key-second-value';

    const first = await vault.putProviderSecret('composio', firstKey);
    expect(first).toMatchObject({ configured: true, revision: 1 });
    expect(await vault.providerSecretMetadata('composio')).toMatchObject({ configured: true, revision: 1 });
    expect(await vault.getProviderSecret('composio')).toBe(firstKey);

    const second = await vault.putProviderSecret('composio', secondKey);
    expect(second.revision).toBe(2);
    expect(await vault.getProviderSecret('composio')).toBe(secondKey);

    expect(await vault.deleteProviderSecret('composio')).toEqual({ deleted: true });
    expect(await vault.getProviderSecret('composio')).toBeNull();
    expect(await vault.providerSecretMetadata('composio')).toEqual({ configured: false, revision: 0, updatedAt: null });
  });
});
