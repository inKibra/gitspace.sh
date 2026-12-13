// Object naming (`account-objects.ts`) and the account's hostname handle, which the Worker reads from account state:
// a settings profile with no handle neither refuses account RPC nor stops a machine from enrolling. Settings RPC reads
// a device's profile from its principal's object, runtime config and the team's Git identity from the account's, and
// the Git identity of the caller's own machines from `personalObjectName`'s.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, createRelayAuthorization, createSignedControlRequest, credentialProtocolBase64, signCredentialAuthorityGrant, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { accountHostname, domainsFromSettings, relayUrl } from '@gitspace/protocol-environment/domains';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { accountObject, browserSessionName, compactObjectName, principalObject, spaceContextName } from '../src/account-objects.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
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

describe('Durable Object names: Cloudflare keeps every name, a Cell install compacts long ones', () => {
  const CELL_PLAIN = /^[A-Za-z0-9_.-]+$/u;
  const CELL_MAX_KEY = 160;
  const cellKeyLength = (name: string): number =>
    CELL_PLAIN.test(name) && !name.startsWith('b.') && !name.startsWith('u.')
      ? name.length
      : 2 + Buffer.from(name, 'utf8').toString('base64url').length;
  const userId = 'u-5c614c339d9033fb27da1066b5f7a4ba';
  const cloudflare = {};
  const cell = { CELL_OBJECT_KEYS: 'true' };
  const longProject = 'riverbend-core-63b74aeb';
  const longSpace = 'proofing-schedule-sync-drops-overnight-batches-10a1504e';
  const gitspaceSource = 'gitspace-source-dc980e4a-c586-4070-9eb9-f7c30fe97a84';

  it('keeps every legacy name on Cloudflare, the GitSpace source project\'s and a long workspace\'s past 118 bytes too', () => {
    for (const [projectId, spaceId] of [[longProject, longSpace], [gitspaceSource, gitspaceSource]]) {
      expect(spaceContextName(cloudflare, userId, projectId, spaceId)).toBe(JSON.stringify([userId, projectId, spaceId]));
      expect(browserSessionName(cloudflare, userId, projectId, spaceId)).toBe(`${userId}:${projectId}:${spaceId}`);
    }
  });

  it('keeps a Cell install\'s legacy name within 118 bytes', () => {
    const spaceId = 'preview-smoke-9ebf19c4';
    expect(spaceContextName(cell, userId, longProject, spaceId)).toBe(JSON.stringify([userId, longProject, spaceId]));
    expect(browserSessionName(cell, userId, longProject, spaceId)).toBe(`${userId}:${longProject}:${spaceId}`);
    expect(cellKeyLength(spaceContextName(cell, userId, longProject, spaceId))).toBeLessThanOrEqual(CELL_MAX_KEY);
    expect(cellKeyLength(browserSessionName(cell, userId, longProject, spaceId))).toBeLessThanOrEqual(CELL_MAX_KEY);
  });

  it('compacts a Cell install\'s >118-byte SPACE_CONTEXT and BROWSER_SESSION names to plain Cell keys <= 160 chars', () => {
    const longWorkspace = spaceContextName(cell, userId, longProject, longSpace);
    expect(CELL_PLAIN.test(longWorkspace)).toBe(true);
    expect(cellKeyLength(longWorkspace)).toBeLessThanOrEqual(CELL_MAX_KEY);
    const sourceCtx = spaceContextName(cell, userId, gitspaceSource, gitspaceSource);
    const sourceBrowser = browserSessionName(cell, userId, gitspaceSource, gitspaceSource);
    expect(CELL_PLAIN.test(sourceCtx)).toBe(true);
    expect(CELL_PLAIN.test(sourceBrowser)).toBe(true);
    expect(cellKeyLength(sourceCtx)).toBeLessThanOrEqual(CELL_MAX_KEY);
    expect(cellKeyLength(sourceBrowser)).toBeLessThanOrEqual(CELL_MAX_KEY);
  });

  it('falls back on a Cell install to a deterministic sha256 key when even the plain fallback exceeds 160 chars', () => {
    const huge = 'w'.repeat(180);
    const a = spaceContextName(cell, userId, huge, `${huge}-1`);
    const b = spaceContextName(cell, userId, huge, `${huge}-2`);
    expect(a).toMatch(/^h\.[0-9a-f]{64}$/u);
    expect(b).toMatch(/^h\.[0-9a-f]{64}$/u);
    expect(a).not.toBe(b);
    expect(a).toBe(spaceContextName(cell, userId, huge, `${huge}-1`));
    expect(cellKeyLength(a)).toBe(66);
    expect(compactObjectName('simple-id', 'fallback')).toBe('simple-id');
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

describe('settings split between the principal and the account', () => {
  it('reads and writes a non-owner device\'s profile in its principal\'s object, runtime config and the team Git identity in the account\'s, and its own Git identity in its own', async () => {
    const { userId, vault } = await bootstrapped();
    const owner = env.USER_SETTINGS.getByName(userId);
    const helper = env.USER_SETTINGS.getByName('helper');
    const ownerProfile = await owner.get('fixture');
    await owner.update('fixture', { expectedRevision: ownerProfile.revision, onboardingComplete: ownerProfile.onboardingComplete, profile: { ...ownerProfile.profile, displayName: 'Owner' }, git: ownerProfile.git, defaults: ownerProfile.defaults });
    const helperProfile = await helper.get('fixture');
    await helper.update('fixture', { expectedRevision: helperProfile.revision, onboardingComplete: helperProfile.onboardingComplete, profile: { ...helperProfile.profile, displayName: 'Helper' }, git: helperProfile.git, defaults: helperProfile.defaults });
    await owner.setRuntime('fixture', { expectedGeneration: (await owner.getRuntime()).generation, path: 'toolExecution', valueJson: '"parallel"' });
    await owner.updateGitIdentity('fixture', { expectedGeneration: 0, privateKey: 'owner-private-'.padEnd(64, 'k'), publicKey: 'ssh-ed25519 owner', fingerprint: 'SHA256:owner' });

    const key = crypto.getRandomValues(new Uint8Array(32));
    const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test' }, tenantRootPrivateKey);
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
    expect((await vault.enrollDevice({ invite, binding })).status).toBe('ok');
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at) VALUES ('helper', 'person', 'Helper', 1)");
      state.storage.sql.exec("INSERT INTO device_principal(device_id, principal_id) VALUES (?, 'helper')", binding.deviceId);
    });
    invalidateDeviceAuthority();
    const rpc = async (path: string, input: unknown = {}): Promise<unknown> => {
      const body = stringify({ v: 1, path, input });
      const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
      const response = await SELF.fetch(`https://${accountHostname(domainsFromSettings(env), env.TENANT_ID)}/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
      return parse(new TextDecoder().decode(await response.arrayBuffer()));
    };

    expect(await rpc('settings.get')).toMatchObject({ status: 'ok', value: { profile: { displayName: 'Helper' } } });
    const current = await helper.get('fixture');
    expect(await rpc('settings.update', { expectedRevision: current.revision, onboardingComplete: true, profile: { ...current.profile, displayName: 'Helper renamed' }, git: current.git, defaults: current.defaults })).toMatchObject({ status: 'ok' });
    expect((await helper.get('fixture')).profile.displayName).toBe('Helper renamed');
    expect((await owner.get('fixture')).profile.displayName).toBe('Owner');

    const ownerRuntime = await owner.getRuntime();
    expect(await rpc('settings.runtime.get')).toMatchObject({ status: 'ok', value: { document: { generation: ownerRuntime.generation, content: ownerRuntime.content } } });
    expect(await rpc('settings.runtime.set', { expectedGeneration: ownerRuntime.generation, path: 'toolExecution', valueJson: '"sequential"' })).toMatchObject({ status: 'ok' });
    expect((await owner.getRuntime()).generation).toBe(ownerRuntime.generation + 1);
    expect((await helper.getRuntime()).generation).toBe(0);
    // As a Member, the helper's own key is their own machines' (none yet); the team's shows them its fingerprint only.
    await runInDurableObject(vault, (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role = 'member' WHERE principal_id = 'helper'"); });
    invalidateDeviceAuthority();
    expect(await rpc('settings.git.get')).toMatchObject({ status: 'ok', value: null });
    expect(await rpc('settings.state')).toMatchObject({ status: 'ok', value: { git: { publicKey: null, fingerprint: 'SHA256:owner' }, runtime: { generation: ownerRuntime.generation + 1 } } });
    await helper.updateGitIdentity('fixture', { expectedGeneration: 0, privateKey: 'helper-private-'.padEnd(64, 'k'), publicKey: 'ssh-ed25519 helper', fingerprint: 'SHA256:helper' });
    expect(await rpc('settings.git.get')).toMatchObject({ status: 'ok', value: { publicKey: 'ssh-ed25519 helper' } });
  });
});

describe('the first Owner\'s own machines have their own SSH key, apart from the team\'s', () => {
  it('keeps the team key in the account id\'s object and gives the first Owner\'s own machines `<accountId>:first-owner`\'s', async () => {
    const { userId, vault } = await bootstrapped();
    // Before this release the first Owner's own machines used the account id's object: the team's key.
    const team = env.USER_SETTINGS.getByName(userId);
    await team.updateGitIdentity('fixture', { expectedGeneration: 0, privateKey: 'team-private-'.padEnd(64, 'k'), publicKey: 'ssh-ed25519 team', fingerprint: 'SHA256:team' });
    const machine = (id: string) => ({ id, label: id, state: 'offline' as const, desiredState: 'online' as const, kind: 'physical' as const, provider: 'physical' as const, rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
    const catalog = env.FLEET_CATALOG.getByName(userId);
    const keys = new Map<string, Uint8Array>();
    for (const id of ['team-desk', 'own-desk']) {
      const signing = ed25519.utils.randomSecretKey();
      keys.set(id, signing);
      await vault.registerDevice(signCredentialAuthorityGrant({
        version: 1, userId, machineId: id, generation: 1, capabilities: ['storage.access'],
        signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signing)),
        exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(x25519.utils.randomSecretKey())),
      }, tenantRootPrivateKey));
      await catalog.putMachine(machine(id));
    }
    await catalog.setMachineOwner('own-desk', userId);
    const control = async (machineId: string, operation: 'settings.git.get' | 'settings.git.update', payload: Record<string, unknown> = {}): Promise<unknown> => {
      const response = await SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(createSignedControlRequest({ userId, machineId, operation, payload, signingPrivateKey: keys.get(machineId)! })) });
      return response.json();
    };

    expect(await control('team-desk', 'settings.git.get')).toMatchObject({ status: 'ok', value: { publicKey: 'ssh-ed25519 team' } });
    // The first Owner's own machine finds no key of theirs and makes one; the team's stays where it was.
    expect(await control('own-desk', 'settings.git.get')).toMatchObject({ status: 'ok', value: null });
    expect(await control('own-desk', 'settings.git.update', { expectedGeneration: 0, privateKey: 'own-private-'.padEnd(64, 'k'), publicKey: 'ssh-ed25519 own', fingerprint: 'SHA256:own' })).toMatchObject({ status: 'ok' });
    expect(await control('own-desk', 'settings.git.get')).toMatchObject({ status: 'ok', value: { publicKey: 'ssh-ed25519 own' } });
    expect(await control('team-desk', 'settings.git.get')).toMatchObject({ status: 'ok', value: { publicKey: 'ssh-ed25519 team' } });
    expect((await team.getGitIdentity())?.publicKey).toBe('ssh-ed25519 team');
    expect((await env.USER_SETTINGS.getByName(`${userId}:first-owner`).getGitIdentity())?.publicKey).toBe('ssh-ed25519 own');

    // In Settings the first Owner's Git identity is their own machines' key, and the team's (with its public key) is GitHub's.
    const browser = crypto.getRandomValues(new Uint8Array(32));
    const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test' }, tenantRootPrivateKey);
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browser)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: browser });
    expect((await vault.enrollDevice({ invite, binding })).status).toBe('ok');
    invalidateDeviceAuthority();
    const rpc = async (path: string): Promise<unknown> => {
      const body = stringify({ v: 1, path, input: {} });
      const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: browser });
      const response = await SELF.fetch(`https://${accountHostname(domainsFromSettings(env), env.TENANT_ID)}/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
      return parse(new TextDecoder().decode(await response.arrayBuffer()));
    };
    expect(await rpc('settings.git.get')).toMatchObject({ status: 'ok', value: { publicKey: 'ssh-ed25519 own' } });
    expect(await rpc('settings.state')).toMatchObject({ status: 'ok', value: { git: { publicKey: 'ssh-ed25519 team', fingerprint: 'SHA256:team' } } });
  });
});
