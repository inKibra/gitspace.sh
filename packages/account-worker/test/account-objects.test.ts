// Object naming (`account-objects.ts`) and the account's hostname handle, which the Worker reads from account state:
// a settings profile with no handle neither refuses account RPC nor stops a machine from enrolling.
import { env, SELF } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, createRelayAuthorization, credentialProtocolBase64, signCredentialAuthorityGrant, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { accountHostname, domainsFromSettings, relayUrl } from '@gitspace/protocol-environment/domains';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { accountObject, principalObject } from '../src/account-objects.js';
import { tenantRootPrivateKey } from './setup.js';

async function bootstrapped() {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(81)) });
  expect((await env.USER_SETTINGS.getByName(userId).get('fixture')).profile.handle).toBeNull();
  return { userId, vault };
}

describe('object naming', () => {
  it('resolves a principal object to the object its id names', async () => {
    const userId = env.ACCOUNT_ID;
    const settings = env.USER_SETTINGS.getByName(userId);
    await settings.setHandle('fixture', (await settings.get('fixture')).revision, env.TENANT_ID);
    expect((await principalObject(env.USER_SETTINGS, userId).get('fixture')).profile.handle).toBe(env.TENANT_ID);
  });

  it('resolves an account object to the object its name names', async () => {
    const machine = { id: 'crumb-desktop', label: 'Crumb desktop', state: 'offline' as const, desiredState: 'online' as const, kind: 'physical' as const, provider: 'physical' as const, rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null };
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine(machine);
    expect((await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).getMachine(machine.id))?.label).toBe('Crumb desktop');
  });
});

describe('the hostname handle comes from account state', () => {
  it('routes account RPC on the account hostname when the settings profile has no handle', async () => {
    const { userId, vault } = await bootstrapped();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test' }, tenantRootPrivateKey);
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
    expect((await vault.enrollDevice({ invite, binding })).status).toBe('ok');
    const body = stringify({ v: 1, path: 'settings.get', input: {} });
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    const response = await SELF.fetch(`https://${accountHostname(domainsFromSettings(env), env.TENANT_ID)}/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
    expect(response.status).toBe(200);
    expect(parse(new TextDecoder().decode(await response.arrayBuffer()))).toMatchObject({ status: 'ok' });
  });

  it('enrolls a machine with the account relay URL when the settings profile has no handle', async () => {
    const { userId } = await bootstrapped();
    const grant = signCredentialAuthorityGrant({
      version: 1, userId, machineId: 'meadowlark', generation: 1,
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(ed25519.utils.randomSecretKey())),
      exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(x25519.utils.randomSecretKey())),
      capabilities: ['space.control'],
    }, tenantRootPrivateKey);
    const response = await SELF.fetch('https://auth.test/v1/machines/enroll', { method: 'POST', headers: { 'content-type': 'application/json', authorization: createRelayAuthorization(tenantRootPrivateKey, '/v1/machines/enroll') }, body: JSON.stringify({ userId, label: 'Meadowlark', deviceGrant: grant }) });
    expect(response.status).toBe(200);
    expect((await env.FLEET_CATALOG.getByName(userId).getMachine('meadowlark'))?.rpcEndpoint).toBe(`${relayUrl(domainsFromSettings(env), env.TENANT_ID)}/tunnel/meadowlark/rpc`);
  });
});
