import { computer, giveWork, listComputers, sendRun } from './machines.js';
import { actAs } from './principals.js';
import { persistPortableCheckpoint } from './portable-checkpoint-fixture.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  CONTROL_SOCKET_PROTOCOL, createCredentialAccessRequest, createDeviceBinding, createRelayAuthorization,
  createSignedControlRequest, credentialProtocolBase64, signCredentialAuthorityGrant,
  signDeviceInvite, type ControlOperation, type SignedControlRequest,
} from '@gitspace/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HttpResponse, http } from 'msw';
import { RuntimeAttachInputSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import { AccountStateDO, AUTHORITY_MAX_STALE_MS } from '../src/account-state.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';

afterEach(() => vi.restoreAllMocks());

function platformState(status: string) {
  network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status } })));
}

async function account() {
  const root = tenantRootPrivateKey;
  const signing = ed25519.utils.randomSecretKey();
  const rootPublicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(root));
  const userId = env.ACCOUNT_ID;
  const handle = env.TENANT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
  const grant = signCredentialAuthorityGrant({
    version: 1, userId, machineId: 'machine', generation: 1,
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signing)),
    exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(x25519.utils.randomSecretKey())),
    capabilities: ['space.control', 'storage.access', 'credential.access'],
  }, root);
  await vault.registerDevice(grant);
  await listComputers(['machine']);
  await vault.putCredential({ id: 'primary', credential: { provider: 'openai-codex', access: `secret-${handle}`, refresh: 'refresh-secret', expires: Date.now() + 3_600_000 } });
  await env.USER_SETTINGS.getByName(userId).setHandle('fixture', 0, handle);
  await env.DATA.put(`users/${userId}/releases/fixture/private.json`, `data-${handle}`);
  function signed(operation: ControlOperation, payload: Record<string, unknown> = {}) {
    return createSignedControlRequest({ userId, machineId: 'machine', operation, payload, signingPrivateKey: signing });
  }
  async function subscription() {
    const proof = signed('settings.subscribe');
    const control = btoa(JSON.stringify(proof)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const response = await SELF.fetch('https://auth.test/v1/settings/events', { headers: { upgrade: 'websocket', 'sec-websocket-protocol': `${CONTROL_SOCKET_PROTOCOL}${control}` } });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    return socket;
  }
  async function requests() {
    await vault.ensureInference();
    const invite = signDeviceInvite({
      version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' },
      capabilities: ['rpc.read'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test',
    }, root);
    const deviceKey = ed25519.utils.randomSecretKey();
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(deviceKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: deviceKey });
    const json = (path: string, body: unknown, headers: Record<string, string> = {}) => SELF.fetch(`https://auth.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return Promise.all([
      json('/v1/control', signed('settings.get')),
      SELF.fetch('https://auth.test/v1/data/releases/fixture/private.json', { headers: { 'x-gitspace-control': btoa(JSON.stringify(signed('data.get', { key: 'releases/fixture/private.json' }))) } }),
      json(`/v1/users/${userId}/credentials/primary/access`, createCredentialAccessRequest({ userId, machineId: 'machine', credentialId: 'primary', signingPrivateKey: signing })),
      json('/v1/devices/enroll', { invite, binding }),
      json('/v1/machines/enroll', { userId, label: 'Machine', deviceGrant: grant }, { authorization: createRelayAuthorization(root, '/v1/machines/enroll') }),
    ]);
  }
  return { userId, handle, root, signing, grant, vault, signed, subscription, requests };
}

it('serves startup catalog snapshots without waiting for or changing provider readiness', async () => {
  const fixture = await account();
  const catalog = env.FLEET_CATALOG.getByName(fixture.userId);
  const machine = { id: 'sandbox-restarting', label: 'Restarting', kind: 'sandbox' as const, provider: 'cloudflare-sandbox' as const, state: 'resuming' as const, desiredState: 'online' as const, rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 3, operationId: 'restart', error: null };
  await catalog.putMachine(machine);
  let providerRequests = 0;
  network.use(http.post(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/provider/compute/*`, () => {
    providerRequests += 1;
    return HttpResponse.json({ status: 'error', error: 'Provider is not ready' }, { status: 503 });
  }));
  const response = await SELF.fetch('https://auth.test/v1/control', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixture.signed('catalog.machine.list')),
  });
  expect(await response.json()).toMatchObject({ status: 'ok', value: [{ id: 'machine' }, machine] });
  expect(await catalog.getMachine(machine.id)).toEqual(machine);
  expect(providerRequests).toBe(0);
});

it('keeps signed machine lifecycle mutations scoped and unable to self-approve execution', async () => {
  const fixture = await account();
  const projectId = 'lifecycle-project';
  const spaceId = 'lifecycle-workspace';
  const authority = env.PROJECT_AUTHORITY.getByName(`${fixture.userId}:${projectId}`);
  const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
  const spaceIdentity = { projectId, workspaceId: spaceId };
  await authority.bootstrap({ id: projectId, name: 'Lifecycle', repositoryReference: null, baseBranch: 'main', createdBy: 'machine' });
  await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Lifecycle', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await giveWork('machine', projectId, spaceId);
  const request = (operation: ControlOperation, payload: Record<string, unknown>) => SELF.fetch('https://auth.test/v1/control', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixture.signed(operation, payload)),
  });
  const denied = await request('project.environment.mutate', { projectId, spaceId, input: { op: 'approval', scope: 'project', executionHash: `sha256:${'a'.repeat(64)}`, approved: true } });
  expect(await denied.json()).toMatchObject({ status: 'error' });
  expect((await space.getLifecycleState(spaceIdentity)).approvals).toEqual([]);
  const foreign = await request('project.environment.get', { projectId, spaceId: 'another-project-workspace' });
  expect(await foreign.json()).toMatchObject({ status: 'error' });
  await env.USER_PROJECTS.getByName(fixture.userId).setEnvironmentValue('REGION', 'west');
  for (const scope of ['global', 'project', 'workspace']) {
    const refused = await request('project.environment.mutate', { projectId, spaceId, input: { op: 'value', scope, name: 'REGION', value: 'east' } });
    expect(await refused.json(), scope).toMatchObject({ status: 'error' });
  }
  const read = await request('project.environment.get', { projectId, spaceId });
  expect(await read.json()).toMatchObject({ status: 'ok', value: { values: { global: { REGION: 'west' }, project: {}, workspace: {} } } });
  await env.FLEET_CATALOG.getByName(fixture.userId).putMachine({ id: 'machine', label: 'Machine', kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 1, operationId: null, error: null });
  const stale = await request('project.environment.mutate', { projectId, spaceId, input: { op: 'claim', runId: 'stale', phase: 'workspace/materialize', profile: 'base', executionHashes: [], generation: 99, rerun: false } });
  expect(await stale.json()).toMatchObject({ status: 'error' });
  expect((await space.getLifecycleState(spaceIdentity)).runs).toEqual([]);
  const detachedCheckout = await request('project.environment.mutate', { projectId, spaceId, input: { op: 'claim', runId: 'detached-checkout', phase: 'workspace/materialize', profile: 'base', executionHashes: [], generation: null, rerun: false } });
  expect(await detachedCheckout.json()).toMatchObject({ status: 'error' });
  const detachedPreparation = await request('project.environment.mutate', { projectId, spaceId, input: { op: 'claim', runId: 'detached-prepare', phase: 'machine/prepare', profile: 'base', executionHashes: [], generation: null, rerun: false } });
  expect(await detachedPreparation.json()).toMatchObject({ status: 'ok', value: { claim: { status: 'claimed' }, runs: [{ phase: 'machine/prepare', machineId: 'machine', generation: null }] } });
});

it('tells a machine the current saved Environment revision\'s command environment, never a proposal\'s', async () => {
  const fixture = await account();
  const projectId = 'terminal-project';
  const authority = env.PROJECT_AUTHORITY.getByName(`${fixture.userId}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Meadowlark', repositoryReference: null, baseBranch: 'main', createdBy: 'machine' });
  await giveWork('machine', projectId);
  const current = async () => (await SELF.fetch('https://auth.test/v1/control', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixture.signed('project.environment.revision', { projectId })),
  })).json();
  expect(await current()).toEqual({ status: 'ok', value: null });
  const terminal = { path: ['node_modules/.bin'], env: { MEADOWLARK_MODE: 'dev' } };
  await authority.saveEnvironmentRevision({ expected: null, snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] } }, summary: 'Commands', by: 'lead', via: null });
  expect(await current()).toEqual({ status: 'ok', value: { n: 1, terminal: null } });
  await authority.saveEnvironmentRevision({ expected: 1, snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] }, terminal }, summary: 'Commands', by: 'lead', via: null });
  await authority.proposeEnvironmentRevision({ snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] }, terminal: { env: { MEADOWLARK_MODE: 'proposed' } } }, summary: 'Mode', by: 'member', via: null });
  expect(await current()).toEqual({ status: 'ok', value: { n: 2, terminal } });
});

it('tells a machine the current saved Environment revision\'s Signed callers, none before one is saved, and never a proposal\'s', async () => {
  const fixture = await account();
  const projectId = 'signed-callers-project';
  const authority = env.PROJECT_AUTHORITY.getByName(`${fixture.userId}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Meadowlark', repositoryReference: null, baseBranch: 'main', createdBy: 'machine' });
  await giveWork('machine', projectId);
  const current = async () => (await SELF.fetch('https://auth.test/v1/control', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixture.signed('project.environment.signedCallers', { projectId })),
  })).json();
  expect(await current()).toEqual({ status: 'ok', value: null });
  await authority.saveEnvironmentRevision({ expected: null, snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] } }, summary: 'First', by: 'lead', via: null });
  expect(await current()).toEqual({ status: 'ok', value: [] });
  const signedCallers = [{ service: 'api', port: 'http', routes: [{ method: 'POST' as const, path: '/hooks/*', tokens: true as const }] }];
  await authority.saveEnvironmentRevision({ expected: 1, snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] }, signedCallers }, summary: 'Hooks', by: 'lead', via: null });
  await authority.proposeEnvironmentRevision({ snapshot: { instructions: '# Meadowlark', profiles: [], browser: { origins: [] } }, summary: 'None', by: 'member', via: null });
  expect(await current()).toEqual({ status: 'ok', value: signedCallers });
});

function nextSocketEvent(socket: WebSocket): Promise<{ type: 'close' | 'message'; data?: string; code?: number }> {
  const { promise, resolve } = Promise.withResolvers<{ type: 'close' | 'message'; data?: string; code?: number }>();
  const message = (event: MessageEvent) => { socket.removeEventListener('close', close); resolve({ type: 'message', data: String(event.data) }); };
  const close = (event: CloseEvent) => { socket.removeEventListener('message', message); resolve({ type: 'close', code: event.code }); };
  socket.addEventListener('message', message, { once: true });
  socket.addEventListener('close', close, { once: true });
  return promise;
}

describe('account lifecycle authorization', () => {
  it('serves cached account state through a platform outage, then fails closed once its authority lapses and recovers', async () => {
    const a = await account();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let reads = 0;
    let available = true;
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => {
      reads++;
      return available ? HttpResponse.json({ control: { status: 'active' } }) : new HttpResponse(null, { status: 503 });
    }));
    const request = () => SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed('settings.get')) });
    expect((await request()).status).toBe(200);
    available = false;
    clock.mockReturnValue(now + 15_001);
    // Requests read the isolate's snapshot; none reaches the account authority.
    expect((await Promise.all(Array.from({ length: 5 }, request))).map(response => response.status)).toEqual([200, 200, 200, 200, 200]);
    expect(reads).toBe(1);
    // An outage of minutes keeps serving on the last observation.
    clock.mockReturnValue(now + 10 * 60_000);
    invalidateDeviceAuthority();
    expect((await request()).status).toBe(200);
    // The next refresh after the platform observation lapses carries the outage.
    clock.mockReturnValue(now + AUTHORITY_MAX_STALE_MS + 1);
    invalidateDeviceAuthority();
    const expired = await request();
    expect(expired.status).toBe(503);
    expect(await expired.json()).toMatchObject({ error: { code: 'ACCOUNT_AUTHORITY_UNAVAILABLE' } });
    available = true;
    clock.mockReturnValue(now + AUTHORITY_MAX_STALE_MS + 5_002);
    invalidateDeviceAuthority();
    expect((await request()).status).toBe(200);
  });

  it('preserves the authority deadline across reconstruction and rejects a different tenant cache', async () => {
    const state = env.ACCOUNT_STATE.getByName('account');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(await state.authorization(env.ACCOUNT_ID)).toEqual({ status: 'active', checkedAt: now, refreshAt: now + 15_000, expiresAt: now + AUTHORITY_MAX_STALE_MS });
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => new HttpResponse(null, { status: 503 })));
    expect(await runInDurableObject(state, (_instance, context) => new AccountStateDO(context, env).authorization(env.ACCOUNT_ID))).toEqual({ status: 'active', checkedAt: now, refreshAt: now + 15_000, expiresAt: now + AUTHORITY_MAX_STALE_MS });
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/different-tenant/state`, () => new HttpResponse(null, { status: 503 })));
    expect(await runInDurableObject(state, (_instance, context) => new AccountStateDO(context, { ...env, TENANT_ID: 'different-tenant' }).authorization(env.ACCOUNT_ID))).toEqual({ status: 'unavailable' });
    clock.mockReturnValue(now + AUTHORITY_MAX_STALE_MS + 1);
    expect(await runInDurableObject(state, (_instance, context) => new AccountStateDO(context, env).authorization(env.ACCOUNT_ID))).toEqual({ status: 'unavailable' });
  });

  it('never grants an uninitialized tenant authority during a platform outage', async () => {
    const a = await account();
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => new HttpResponse(null, { status: 503 })));
    const response = await SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed('settings.get')) });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'ACCOUNT_AUTHORITY_UNAVAILABLE' } });
  });

  it('does not let a warm authority cache bypass tenant ownership, signatures, or device revocation', async () => {
    const a = await account();
    const request = (proof: SignedControlRequest) => SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proof) });
    expect((await request(a.signed('settings.get'))).status).toBe(200);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => new HttpResponse(null, { status: 503 })));
    expect((await request(a.signed('settings.get'))).status).toBe(200);
    expect((await request({ ...a.signed('settings.get'), userId: `u-${'0'.repeat(32)}` })).status).not.toBe(200);
    expect((await request({ ...a.signed('settings.get'), signature: credentialProtocolBase64.encode(new Uint8Array(64)) })).status).toBe(401);
    await a.vault.removeManagedDevice('machine');
    expect((await request(a.signed('settings.get'))).status).toBe(401);
  });
  it('allows signed RPC preflight while exposing account suspension to the browser', async () => {
    const a = await account();
    platformState('suspended');
    const url = `https://auth.test/__sandbox/${a.userId}/sandbox-browser/rpc`;
    const origin = `https://${a.handle}.gitspace.sh`;
    const preflight = await SELF.fetch(url, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-gitspace-device,x-gitspace-user' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-gitspace-device');
    const denied = await SELF.fetch(url, { method: 'POST', headers: { origin }, body: '{}' });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('access-control-allow-origin')).toBe('*');
    expect(await denied.json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
  });

  it.each(['suspended', 'quarantined'] as const)('blocks %s tenant access on direct APIs', async status => {
    const a = await account();
    expect((await a.requests()).map(response => response.status)).toEqual([200, 200, 401, 200, 200]);
    platformState(status);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_001);
    invalidateDeviceAuthority();
    for (const response of await a.requests()) {
      expect([401, 403]).toContain(response.status);
      expect(await response.json()).toMatchObject({ status: 'error', error: { code: 'ACCOUNT_UNAVAILABLE' } });
    }
  });


  it('rejects foreign account identities at this tenant without exposing its credentials', async () => {
    const a = await account();
    const foreignUserId = `u-${'0'.repeat(32)}`;
    const credential = await SELF.fetch(`https://auth.test/v1/users/${foreignUserId}/credentials/primary/access`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createCredentialAccessRequest({ userId: foreignUserId, machineId: 'machine', credentialId: 'primary', signingPrivateKey: a.signing })),
    });
    expect(credential.status).toBe(403);
    expect(await credential.json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
    expect((await a.requests()).map(response => response.status)).toEqual([200, 200, 401, 200, 200]);
  });

  it('resolves an assigned profile credential only for that profile, after the machine is gone', async () => {
    const a = await account();
    const created = await a.vault.createInferenceProfile({ name: 'Managed', sourceProfileId: null });
    const profileId = created.profiles.find(profile => profile.id !== 'default')!.id;
    const projectId = 'bound-project';
    const authority = env.PROJECT_AUTHORITY.getByName(`${a.userId}:${projectId}`);
    await env.USER_PROJECTS.getByName(a.userId).put(await authority.bootstrap({ id: projectId, name: 'Bound', baseBranch: 'main', repositoryReference: null, createdBy: 'machine' }));
    await a.vault.assignInferenceProfile({ projectId, profileId, expectedRevision: 0 });
    await a.vault.putBrowserApiKey(profileId, 'openai', 'bound-project-key');
    await a.vault.removeManagedDevice('machine');
    const resolved = await a.vault.resolveCloudInference(projectId);
    expect(resolved).toMatchObject({ projectId, assignmentRevision: 1, profile: { id: profileId } });
    const [credential] = await a.vault.cloudCredentialAccounts(profileId, 'openai');
    if (!credential) throw new Error('Expected the admitted profile credential');
    expect(await a.vault.cloudResolveCredential({ profileId, credentialId: credential.id })).toMatchObject({ credential: { type: 'api_key', key: 'bound-project-key' } });
    const denial = await runInDurableObject(a.vault, async instance => {
      try { await instance.cloudResolveCredential({ profileId: 'default', credentialId: credential.id }); return null; }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    });
    expect(denial).toBe('Credential is unavailable');
    await a.vault.cloudSetApiKey({ profileId, providerId: 'openai', key: 'managed-update' });
    expect(await a.vault.cloudResolveCredential({ profileId, credentialId: credential.id })).toMatchObject({ credential: { type: 'api_key', key: 'managed-update' } });
    const providers = await a.vault.cloudProviders(profileId);
    expect(providers.find(provider => provider.id === 'openai')).toMatchObject({ hasAuth: true });
    expect(JSON.stringify(providers)).not.toContain('managed-update');
  });


  it('allows active tenant control but still denies revoked devices', async () => {
    const operation = 'settings.get';
    const a = await account();
    const response = await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed(operation)),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok' });
    await a.vault.removeManagedDevice('machine');
    const revoked = await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed(operation)),
    });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toMatchObject({ status: 'error' });
  });

  it('fails closed on missing, unavailable, or malformed platform access authority', async () => {
    const operation = 'settings.get';
    const a = await account();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const result of [
      () => new HttpResponse(null, { status: 401 }),
      () => new HttpResponse(null, { status: 404 }),
      () => new HttpResponse(null, { status: 503 }),
      () => HttpResponse.error(),
      () => new HttpResponse('not JSON'),
      () => HttpResponse.json(null),
      () => HttpResponse.json({}),
      () => HttpResponse.json({ control: { status: ['active'] } }),
    ]) {
      clock.mockReturnValue(now += 5_001);
      network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, result));
      invalidateDeviceAuthority();
      const response = await SELF.fetch('https://auth.test/v1/control', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed(operation)),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'ACCOUNT_AUTHORITY_UNAVAILABLE' } });
    }
  });

  it('ends stale settings subscriptions before disclosing another event', async () => {
    const a = await account();
    const socket = await a.subscription();
    const activeEvent = nextSocketEvent(socket);
    await env.USER_SETTINGS.getByName(a.userId).updateGitIdentity('fixture', { expectedGeneration: 0, privateKey: 'p'.repeat(64), publicKey: 'ssh-ed25519 public', fingerprint: 'SHA256:fingerprint' });
    expect(await activeEvent).toMatchObject({ type: 'message', data: expect.stringContaining('settings.changed') });
    const suspendedEvent = nextSocketEvent(socket);
    platformState('suspended');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_001);
    invalidateDeviceAuthority();
    await env.USER_SETTINGS.getByName(a.userId).updateGitIdentity('fixture', { expectedGeneration: 1, privateKey: 'q'.repeat(64), publicKey: 'ssh-ed25519 updated', fingerprint: 'SHA256:updated' });
    expect(await suspendedEvent).toEqual({ type: 'close', code: 1008 });
    socket.close();
  });

  it('attaches a machine\'s settings socket to the owner principal\'s settings object, never another person\'s', async () => {
    const a = await account();
    const socket = await a.subscription();
    const event = nextSocketEvent(socket);
    const change = async (principalId: string, displayName: string) => {
      const settings = env.USER_SETTINGS.getByName(principalId);
      const current = await settings.get('fixture');
      await settings.update('fixture', { expectedRevision: current.revision, onboardingComplete: current.onboardingComplete, profile: { ...current.profile, displayName }, git: current.git, defaults: current.defaults });
      return (await settings.get('fixture')).revision;
    };
    await change('p-member', 'Member');
    const ownerRevision = await change(a.userId, 'Owner');
    expect(await event).toMatchObject({ type: 'message', data: expect.stringContaining(`"userRevision":${ownerRevision}`) });
    socket.close();
  });

  it('does not revive an established socket when the same machine key is reenrolled at a new generation', async () => {
    const a = await account();
    const socket = await a.subscription();
    const next = nextSocketEvent(socket);
    await a.vault.removeManagedDevice('machine');
    expect(await a.vault.registerDevice(a.grant)).toMatchObject({ status: 'error', error: { code: 'STALE_DEVICE_GRANT' } });
    await a.vault.registerDevice(signCredentialAuthorityGrant({ ...a.grant.grant, generation: 2 }, a.root));
    socket.send('ping');
    expect(await next).toEqual({ type: 'close', code: 1008 });
    socket.close();
  });

  it('does not turn storage access into plaintext secret access', async () => {
    const a = await account();
    await a.vault.registerDevice(signCredentialAuthorityGrant({
      ...a.grant.grant, machineId: 'storage-only', capabilities: ['storage.access'],
    }, a.root));
    const proof = createSignedControlRequest({
      userId: a.userId, machineId: 'storage-only', operation: 'secrets.materialize',
      payload: { projectId: 'project', workspaceId: null, names: ['TOKEN'] },
      signingPrivateKey: a.signing,
    });
    const response = await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proof),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: 'error' });
  });

  it('delivers a secret over the machine channel only as a person its rule allows, one secret.use row per delivery', async () => {
    const a = await account();
    const projectId = `crumb-${crypto.randomUUID()}`;
    const authority = env.PROJECT_AUTHORITY.getByName(`${a.userId}:${projectId}`);
    await env.USER_PROJECTS.getByName(a.userId).put(await authority.bootstrap({ id: projectId, name: 'Crumb', baseBranch: 'main', repositoryReference: null, createdBy: 'machine' }));
    const secrets = env.PROJECT_SECRETS.getByName(a.userId);
    await secrets.bootstrap({ userId: a.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
    await secrets.put({ projectId, name: 'TOKEN', value: 'machine-secret-value', updatedBy: a.userId });
    const from = new Date().toISOString();
    const materialize = async (use: Record<string, unknown>) => (await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed('secrets.materialize', { projectId, workspaceId: null, names: ['TOKEN'], ...use })),
    })).json();
    // Its run names no one, or who asked for it, as the cloud sent it.
    const place = { projectId, workspaceId: projectId };
    await giveWork('machine', projectId);
    for (const principalId of [a.userId, 'p-stranger']) await sendRun('machine', place, principalId);
    // A team machine that names no one: the account's own run, as before rules.
    expect(await materialize({})).toEqual({ status: 'ok', value: { TOKEN: 'machine-secret-value' } });
    expect(await materialize({ principalId: a.userId, channel: 'script', purpose: 'workspace/materialize' })).toEqual({ status: 'ok', value: { TOKEN: 'machine-secret-value' } });
    expect(await materialize({ principalId: 'p-stranger', channel: 'script', purpose: 'workspace/materialize' })).toEqual({ status: 'error', error: { code: 'BAD_REQUEST', message: 'p-stranger isn’t a member of Crumb, so can’t use TOKEN: its rule allows Leads, Engineers, Designers, Contributors and Viewers in Crumb' } });
    await a.vault.forwardAudit();
    const { rows } = await env.AUDIT_LOG.getByName(a.userId).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    expect(rows.filter((row) => row.action === 'secret.use').map(({ actor, viaDevice, projectId: project, detail }) => ({ actor, viaDevice, project, detail }))).toEqual([
      { actor: a.userId, viaDevice: 'machine', project: projectId, detail: { name: 'TOKEN', scope: 'project', channel: 'script', script: 'workspace/materialize' } },
      { actor: 'system', viaDevice: 'machine', project: projectId, detail: { name: 'TOKEN', scope: 'project', channel: 'script', script: '' } },
    ]);
  });

  it('gives a Member’s own laptop only what that Member may use, whoever the laptop says it acts for', async () => {
    const a = await account();
    const projectId = `oven-${crypto.randomUUID()}`, elsewhere = `till-${crypto.randomUUID()}`, workspaceId = `${projectId}-ws`;
    const index = env.USER_PROJECTS.getByName(a.userId);
    for (const [id, name] of [[projectId, 'Oven Ops'], [elsewhere, 'Storefront']] as const) {
      const authority = env.PROJECT_AUTHORITY.getByName(`${a.userId}:${id}`);
      const created = await authority.bootstrap({ id, name, baseBranch: 'main', repositoryReference: null, createdBy: 'machine' });
      await index.put(created);
      await authority.setProjectLifecycle(created.revision, 'active');
    }
    await env.PROJECT_AUTHORITY.getByName(`${a.userId}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Timers', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await actAs('mina-browser', 'p-mina', 'member');
    await actAs('theo-browser', 'p-theo', 'member');
    await index.putProjectMember({ projectId, principalId: 'p-mina', roleId: 'engineer', joinedVia: 'direct', addedBy: a.userId });
    await index.putProjectMember({ projectId, principalId: 'p-theo', roleId: 'lead', joinedVia: 'direct', addedBy: a.userId });
    for (const principalId of ['p-mina', 'p-theo']) await index.claimHandle({ workspaceId, principalId, via: 'claim' });
    const secrets = env.PROJECT_SECRETS.getByName(a.userId);
    await secrets.bootstrap({ userId: a.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
    await secrets.put({ projectId, name: 'SHARED', value: 'shared-value', updatedBy: a.userId });
    await secrets.put({ projectId, name: 'LEADS_ONLY', value: 'leads-value', updatedBy: a.userId });
    await secrets.setRule({ target: { scope: 'project', projectId, name: 'LEADS_ONLY' }, rule: { accountRoles: ['owner', 'admin'], projectRoles: [{ projectId, roles: ['lead'] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: a.userId });
    await secrets.put({ projectId: elsewhere, name: 'TILL_KEY', value: 'till-value', updatedBy: a.userId });
    await secrets.setAsk({ projectId, name: 'OWN_LOGIN', description: 'Your own login', holderRoles: ['lead', 'engineer'], updatedBy: a.userId });
    await secrets.putPersonal({ owner: 'p-mina', projectId, name: 'OWN_LOGIN', value: 'mina-login' });
    await secrets.putPersonal({ owner: 'p-theo', projectId, name: 'OWN_LOGIN', value: 'theo-login' });
    const catalog = env.FLEET_CATALOG.getByName(a.userId);
    const control = async (operation: ControlOperation, payload: Record<string, unknown>) => JSON.stringify(await (await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.signed(operation, payload)),
    })).json());
    const ask = (name: string, use: Record<string, unknown> = {}, place: Record<string, unknown> = { projectId, workspaceId }) => control('secrets.materialize', { ...place, names: [name], ...use });

    // Not one of the team's machines: nothing.
    await catalog.removeMachine('machine');
    expect(await ask('SHARED')).not.toContain('shared-value');

    await catalog.putMachine(computer('machine'));
    await catalog.setMachineOwner('machine', 'p-mina');
    for (const principalId of [a.userId, 'p-theo']) await sendRun('machine', { projectId, workspaceId }, principalId);
    // Naming no one, the Owner, a Lead, or a connection of the Owner's gets nothing Mina may not use herself.
    for (const use of [{}, { principalId: a.userId }, { principalId: 'p-theo' }, { principalId: a.userId, channel: 'connection', team: true }]) {
      expect(await ask('LEADS_ONLY', use)).not.toContain('leads-value');
      expect(await ask('TILL_KEY', use, { projectId: elsewhere, workspaceId: null })).not.toContain('till-value');
    }
    expect(await ask('OWN_LOGIN', { principalId: 'p-theo' })).not.toContain('theo-login');
    expect(await control('secrets.effective.list', { projectId: elsewhere, workspaceId: null })).not.toContain('TILL_KEY');
    // What Mina may use still reaches it, for her and for a teammate's run there.
    for (const use of [{}, { principalId: 'p-mina' }, { principalId: 'p-theo' }]) expect(await ask('SHARED', use)).toContain('shared-value');
    expect(await ask('OWN_LOGIN', { principalId: 'p-mina' })).toContain('mina-login');

    // A team machine runs as whom GitSpace sent it a run for, where it has work.
    await catalog.setMachineOwner('machine', null);
    expect(await ask('LEADS_ONLY', { principalId: 'p-theo' })).not.toContain('leads-value');
    await giveWork('machine', projectId, workspaceId);
    expect(await ask('LEADS_ONLY', { principalId: 'p-theo' })).toContain('leads-value');
    expect(await ask('SHARED', { principalId: 'p-mina' })).not.toContain('shared-value');
    await sendRun('machine', { projectId, workspaceId }, 'p-mina');
    expect(await ask('SHARED', { principalId: 'p-mina' })).toContain('shared-value');
    expect(await ask('LEADS_ONLY', { principalId: 'p-mina' })).not.toContain('leads-value');
  });

  it('answers a command\'s cleared shells only for the attempt the workspace sent this checkout, while each shell is open, with a secret.use row per value', async () => {
    const a = await account();
    const projectId = `shell-${crypto.randomUUID()}`, workspaceId = `${projectId}-ws`;
    const authority = env.PROJECT_AUTHORITY.getByName(`${a.userId}:${projectId}`);
    const created = await authority.bootstrap({ id: projectId, name: 'Crumb', baseBranch: 'main', repositoryReference: null, createdBy: 'machine' });
    await env.USER_PROJECTS.getByName(a.userId).put(created);
    await authority.setProjectLifecycle(created.revision, 'active');
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Shell', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const space = env.SPACE_AUTHORITY.getByName(`${a.userId}:${workspaceId}`);
    await space.runtimeSnapshot({ projectId, workspaceId });
    const services: AttachmentServices = { seal: async () => 'sealed', open: async () => { throw new Error('Not recovered here'); }, dispatch: async () => { throw new Error('Nothing is dispatched here'); } };
    await runInDurableObject(space, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    const [attachment] = await space.runtimeAttachmentRecords({ projectId, workspaceId });
    if (!attachment) throw new Error('The fixture attached no checkout');
    const secrets = env.PROJECT_SECRETS.getByName(a.userId);
    await secrets.bootstrap({ userId: a.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
    await secrets.put({ projectId, name: 'TOKEN', value: 'shell-secret-value', updatedBy: a.userId });
    await secrets.setRule({ target: { scope: 'project', projectId, name: 'TOKEN' }, rule: { accountRoles: ['owner', 'admin'], projectRoles: [], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false }, roleIds: [], updatedBy: a.userId });
    const [shell] = await secrets.unlock({ projectId, workspaceId, names: ['TOKEN'], minutes: 10, confirmedWith: null, user: {
      actor: { principalId: a.userId, kind: 'person', accountRole: 'owner', projectRole: 'lead', holding: true, device: 'browser' }, name: 'Owner', roleIds: [], projectName: 'Crumb', roleNames: {},
    } });
    if (!shell) throw new Error('No shell opened');
    /** A bash dispatch the workspace keeps, as its dispatch builder sends it to this machine's checkout. */
    const keep = (attemptId: string, sent: Record<string, unknown>) => runInDurableObject(space, (_instance, state) => {
      const dispatch = RuntimeToolDispatchSchema.parse({
        version: 1, projectId, workspaceId, machineId: 'machine', attachmentId: attachment.attachmentId, generation: 1, conversationId: 'conversation', conversationKind: 'main', taskId: 'task',
        requestId: attemptId, attemptId, principal: { principalId: a.userId, git: null }, tool: 'bash', args: { command: 'deploy' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe', ...sent,
      });
      state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
    });
    await keep('attempt-shell', { shells: [shell.id] });
    await keep('attempt-plain', {});
    await keep('attempt-elsewhere', { shells: [shell.id], attachmentId: 'another-checkout' });
    const from = new Date().toISOString();
    const pull = async (attemptId: string, lease: Record<string, unknown> = {}) => (await SELF.fetch('https://auth.test/v1/control', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a.signed('runtime.dispatch.secrets', { projectId, workspaceId, machineId: 'machine', attachmentId: attachment.attachmentId, generation: 1, attemptId, ...lease })),
    })).json();
    expect(await pull('attempt-shell')).toEqual({ status: 'ok', value: { TOKEN: 'shell-secret-value' } });
    // A command sent without shells, one sent to another checkout, and one never sent get nothing.
    for (const attemptId of ['attempt-plain', 'attempt-elsewhere', 'attempt-unknown']) {
      expect({ attemptId, answer: await pull(attemptId) }).toMatchObject({ attemptId, answer: { status: 'error', error: { message: 'This command was sent without unlocked secrets' } } });
    }
    expect(await pull('attempt-shell', { generation: 0 })).toMatchObject({ status: 'error', error: { message: 'Unlocked secrets reach only a current assigned checkout' } });
    await keep('attempt-over', { shells: [shell.id], deadlineAt: '2026-01-01T00:00:00.000Z' });
    expect(await pull('attempt-over')).toMatchObject({ status: 'error', error: { message: 'This command has ended, so it gets no secrets any more' } });
    // Dropped: the same command's shell is no longer live.
    await secrets.dropShell({ projectId, principalId: a.userId, id: shell.id });
    expect(await pull('attempt-shell')).toEqual({ status: 'ok', value: {} });
    // A machine that may read storage but not credentials is refused before anything is read.
    await a.vault.registerDevice(signCredentialAuthorityGrant({ ...a.grant.grant, machineId: 'storage-only', capabilities: ['storage.access', 'space.control'] }, a.root));
    const refused = await SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(createSignedControlRequest({
      userId: a.userId, machineId: 'storage-only', operation: 'runtime.dispatch.secrets', payload: { projectId, workspaceId, machineId: 'storage-only', attachmentId: attachment.attachmentId, generation: 1, attemptId: 'attempt-shell' }, signingPrivateKey: a.signing,
    })) });
    expect(refused.status).toBe(401);
    await a.vault.forwardAudit();
    const { rows } = await env.AUDIT_LOG.getByName(a.userId).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    expect(rows.filter((row) => row.action === 'secret.use').map(({ actor, viaDevice, workspaceId: place, detail }) => ({ actor, viaDevice, place, detail }))).toEqual([
      { actor: a.userId, viaDevice: 'machine', place: workspaceId, detail: { name: 'TOKEN', scope: 'project', channel: 'shell', shell: 'attempt-shell' } },
    ]);
  });

  it('answers an approved script run\'s secrets only for a script dispatch the workspace sent this checkout at its generation, to a machine that may read credentials', async () => {
    const a = await account();
    const projectId = `script-${crypto.randomUUID()}`, workspaceId = `${projectId}-ws`;
    const authority = env.PROJECT_AUTHORITY.getByName(`${a.userId}:${projectId}`);
    const created = await authority.bootstrap({ id: projectId, name: 'Crumb', baseBranch: 'main', repositoryReference: null, createdBy: 'machine' });
    await env.USER_PROJECTS.getByName(a.userId).put(created);
    await authority.setProjectLifecycle(created.revision, 'active');
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const space = env.SPACE_AUTHORITY.getByName(`${a.userId}:${workspaceId}`);
    await space.runtimeSnapshot({ projectId, workspaceId });
    const services: AttachmentServices = { seal: async () => 'sealed', open: async () => { throw new Error('Not recovered here'); }, dispatch: async () => { throw new Error('Nothing is dispatched here'); } };
    await runInDurableObject(space, async (_instance, state) => {
      await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: ['approved-scripts'] }), true);
    });
    const [attachment] = await space.runtimeAttachmentRecords({ projectId, workspaceId });
    if (!attachment) throw new Error('The fixture attached no checkout');
    const run = { runId: 'run-unknown', scriptId: 'script-1', name: 'seed-staging-db', n: 1, contentHash: `sha256:${'0'.repeat(64)}`, body: 'echo seeded', inputs: {} };
    /** A dispatch the workspace keeps, as its dispatch builder sends it to this machine's checkout. */
    const keep = (attemptId: string, sent: Record<string, unknown>) => runInDurableObject(space, (_instance, state) => {
      const dispatch = RuntimeToolDispatchSchema.parse({
        version: 1, projectId, workspaceId, machineId: 'machine', attachmentId: attachment.attachmentId, generation: 1, conversationId: 'conversation', conversationKind: 'main', taskId: 'task',
        requestId: attemptId, attemptId, principal: { principalId: a.userId, git: null }, tool: 'script', args: run, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe', ...sent,
      });
      state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
    });
    await keep('attempt-script', {});
    await keep('attempt-bash', { tool: 'bash', args: { command: 'deploy' } });
    await keep('attempt-older', { generation: 0 });
    await env.PROJECT_SECRETS.getByName(a.userId).bootstrap({ userId: a.userId, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
    const login = { name: 'AWS', values: { AWS_SESSION_TOKEN: 'made-up-session-token' }, expiresAt: '2099-01-01T00:00:00.000Z' };
    const operations = [['runtime.script.secrets', {}], ['runtime.script.unlock', login]] as const;
    for (const [operation, more] of operations) {
      const pull = async (attemptId: string, lease: Record<string, unknown> = {}) => (await SELF.fetch('https://auth.test/v1/control', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(a.signed(operation, { projectId, workspaceId, machineId: 'machine', attachmentId: attachment.attachmentId, generation: 1, attemptId, ...more, ...lease })),
      })).json();
      // The script dispatch reaches the library, which knows no such run.
      expect(await pull('attempt-script')).toMatchObject({ status: 'error', error: { message: 'This command was not sent as that approved script run' } });
      // A bash command, one kept for an older generation of the checkout, and one never sent are no script run.
      for (const attemptId of ['attempt-bash', 'attempt-older', 'attempt-unknown']) {
        expect({ attemptId, answer: await pull(attemptId) }).toMatchObject({ attemptId, answer: { status: 'error', error: { message: 'This command was not sent as an approved script run' } } });
      }
      expect(await pull('attempt-script', { generation: 0 })).toMatchObject({ status: 'error', error: { message: 'Approved script runs reach only a current assigned checkout' } });
    }
    // A machine that may read storage but not credentials is refused before anything is read.
    await a.vault.registerDevice(signCredentialAuthorityGrant({ ...a.grant.grant, machineId: 'storage-only', capabilities: ['storage.access', 'space.control'] }, a.root));
    for (const [operation, more] of operations) {
      const refused = await SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(createSignedControlRequest({
        userId: a.userId, machineId: 'storage-only', operation, payload: { projectId, workspaceId, machineId: 'storage-only', attachmentId: attachment.attachmentId, generation: 1, attemptId: 'attempt-script', ...more }, signingPrivateKey: a.signing,
      })) });
      expect(refused.status).toBe(401);
    }
  });
});
