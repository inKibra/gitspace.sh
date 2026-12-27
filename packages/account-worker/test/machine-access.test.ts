import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createHash } from 'node:crypto';
import {
  CONTROL_SOCKET_PROTOCOL, artifactObjectKey, createCredentialAccessRequest, createDeviceBinding, createRelayAuthorization, createSignedControlRequest, credentialProtocolBase64,
  deviceGrantRecordSchema, signCredentialAuthorityGrant, signDeviceInvite, signRpcRequest, type ControlOperation, type DeviceCapability,
} from '@gitspace/protocol';
import { executionHash, type LifecycleMutation } from '@gitspace/protocol-environment';
import { RuntimeAttachInputSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { GitHubAppDO } from '../src/github-app.js';
import worker, { UserRelayDO } from '../src/index.js';
import { MachineRefusal, refusedThere } from '../src/machine-access.js';
import { projectHomeDecided } from '../src/project-home.js';
import type { SecretUser } from '../src/project-secrets.js';
import { hostnameServesWorkspace } from '../src/service-access.js';
import { listComputers } from './machines.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

// Mina is an Engineer and Sam a Viewer in Oven Ops. Theo was an Engineer there and left. Maya is the team's Owner.
// Storefront is a project none of them is in. Crumb & Co is an imported project on GitHub, where Mina is an Engineer.
// Each laptop is its person's own; `team-mac` is the team's, and `unlisted` has a credential but no entry in the fleet
// catalog.
const OVEN = 'oven-ops', STOREFRONT = 'storefront', CRUMB = 'crumb-and-co';
const TIMERS = 'timers-ws', LABELS = 'labels-ws', TILL = 'till-ws', MENU = 'menu-ws';
const MACHINES = ['mina-laptop', 'sam-laptop', 'theo-laptop', 'maya-laptop', 'team-mac', 'unlisted'] as const;
type Machine = typeof MACHINES[number];
const keyOf = (machine: Machine) => new Uint8Array(32).fill(80 + MACHINES.indexOf(machine));
const lease = { remote: 'https://artifacts.test/oven.git', plaintext: 'oven-repository-token', expiresAt: '2099-01-01T00:00:00.000Z' };
const repository = { id: 'oven', name: 'oven', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: lease.remote };
const attachmentServices: AttachmentServices = {
  seal: async () => 'sealed',
  open: async () => { throw new Error('Nothing is recovered here'); },
  dispatch: async () => { throw new Error('Nothing is dispatched here'); },
};
/** A workspace's own API answers its error as a sentence. */
const ErrorSchema = z.union([z.object({ code: z.string(), message: z.string() }).loose(), z.string().transform((message) => ({ code: null, message }))]);
const AnswerSchema = z.object({ status: z.enum(['ok', 'error']).optional(), value: z.unknown().optional(), error: ErrorSchema.optional() });
const sha256 = (bytes: Uint8Array): `sha256:${string}` => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const space = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);

const grantOf = (machine: Machine) => signCredentialAuthorityGrant({
  version: 1, userId: env.ACCOUNT_ID, machineId: machine, generation: 1, capabilities: ['space.control', 'storage.access', 'credential.access'],
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(keyOf(machine))),
  exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(keyOf(machine))),
}, tenantRootPrivateKey);

async function answered(response: Response): Promise<{ http: number; code: string | null; message: string; value: unknown }> {
  const text = await response.text();
  const body = AnswerSchema.parse(text === '' ? {} : JSON.parse(text));
  return { http: response.status, code: body.error?.code ?? null, message: body.error?.message ?? '', value: body.value };
}
/** `machine`'s signed control request, as its release sends it. */
const control = async (machine: Machine, operation: ControlOperation, payload: Record<string, unknown> = {}) => answered(await worker.fetch(new Request('https://auth.test/v1/control', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId: machine, operation, payload, signingPrivateKey: keyOf(machine) })),
}), env));
const data = (machine: Machine, method: string, operation: ControlOperation, key: string, payload: Record<string, unknown> = {}, body?: Uint8Array<ArrayBuffer>) => {
  const signed = createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId: machine, operation, payload: { key, ...payload }, signingPrivateKey: keyOf(machine) });
  return worker.fetch(new Request(`https://auth.test/v1/data/${key.split('/').map(encodeURIComponent).join('/')}`, {
    method, headers: { 'x-gitspace-control': btoa(JSON.stringify(signed)), ...(body ? { 'content-length': String(body.byteLength) } : {}) }, ...(body ? { body } : {}),
  }), env);
};
const put = (machine: Machine, key: string, body: Uint8Array<ArrayBuffer>, payload: Record<string, unknown> = {}) => data(machine, 'PUT', 'data.put', key, { hash: sha256(body), size: body.byteLength, ...payload }, body);
const mutate = (machine: Machine, input: LifecycleMutation, place: Record<string, unknown> = { projectId: OVEN, spaceId: TIMERS }) => control(machine, 'project.environment.mutate', { ...place, input });
const role = (principalId: string, roleId: string, projectId = OVEN) => index().putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });

/** A machine's checkout of a workspace, as its release names it in a request. */
type Checkout = { projectId: string; workspaceId: string; machineId: Machine; attachmentId: string; generation: number };
/** `machine`'s checkout of a workspace, as the cloud records it (`generation`: past an earlier one's); answers its lease. */
async function attach(machine: Machine, projectId: string, workspaceId: string, generation = 1): Promise<Checkout> {
  await space(workspaceId).runtimeSnapshot({ projectId, workspaceId });
  await catalog().attachMachineWorkspace(machine, { projectId, workspaceId });
  await runInDurableObject(space(workspaceId), async (_instance, state) => {
    await new AttachmentStore(state.storage, attachmentServices).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId: machine, generation, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
  });
  const attachment = (await space(workspaceId).runtimeAttachmentRecords({ projectId, workspaceId })).find(item => item.machineId === machine && item.generation >= generation);
  if (!attachment) throw new Error('The fixture attached no checkout');
  return { projectId, workspaceId, machineId: machine, attachmentId: attachment.attachmentId, generation: attachment.generation };
}

/** A signed-in browser of `principalId` (null: Maya, the Owner); `post` signs a request with its key. `more`: what it may
 * do beyond reading and writing. */
async function browser(label: string, principalId: string | null, accountRole: 'admin' | 'member' = 'member', more: readonly DeviceCapability[] = []) {
  const key = crypto.getRandomValues(new Uint8Array(32)), deviceId = crypto.randomUUID();
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write', ...more], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId, signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label, boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault().enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  if (principalId !== null) await actAs(deviceId, principalId, accountRole);
  return {
    post: async (path: string, value: unknown) => {
      const body = new TextEncoder().encode(JSON.stringify(value));
      return answered(await worker.fetch(new Request(`${env.ACCOUNT_URL}${path}`, { method: 'POST', body, headers: { origin: env.ACCOUNT_URL, 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId, signingPrivateKey: key, method: 'POST', path, body }) } }), env));
    },
  };
}

beforeEach(async () => {
  // Only the Artifacts service is replaced: the signed routes, the catalog, the index and the workspaces are real.
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'credentials').mockResolvedValue(lease);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(null);
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
  for (const machine of MACHINES) await vault().registerDevice(grantOf(machine));
  await actAs('mina-old-browser', 'p-mina', 'member');
  await actAs('sam-old-browser', 'p-sam', 'member');
  await actAs('theo-old-browser', 'p-theo', 'member');
  for (const [principalId, name] of [['p-mina', 'Mina'], ['p-sam', 'Sam'], ['p-theo', 'Theo'], [env.ACCOUNT_ID, 'Maya']] as const) await vault().setPersonName(principalId, name);
  for (const [id, name, repositoryReference] of [[OVEN, 'Oven Ops', null], [STOREFRONT, 'Storefront', null], [CRUMB, 'Crumb & Co', 'https://github.com/crumb-and-co/menu']] as const) {
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
    const created = await authority.bootstrap({ id, name, repositoryReference, baseBranch: 'main', createdBy: 'team-mac' });
    await index().put(created);
    await authority.setProjectLifecycle(created.revision, 'active');
  }
  for (const [id, projectId] of [[TIMERS, OVEN], [LABELS, OVEN], [TILL, STOREFRONT], [MENU, CRUMB]] as const) {
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id, projectId, kind: 'worktree', name: id, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index().putWorkspaceLocation(id, projectId);
  }
  await role('p-mina', 'engineer');
  await role('p-mina', 'engineer', CRUMB);
  await role('p-sam', 'viewer');
  await role('p-theo', 'engineer');
  await listComputers(['mina-laptop'], 'p-mina');
  await listComputers(['sam-laptop'], 'p-sam');
  await listComputers(['theo-laptop'], 'p-theo');
  await listComputers(['maya-laptop'], env.ACCOUNT_ID);
  await listComputers(['team-mac']);
  const left = await vault().removePrincipal({ principalId: 'p-theo', actor: { principalId: env.ACCOUNT_ID, deviceId: 'maya-browser', stepUp: null } });
  if (left.status !== 'ok') throw new Error(left.error.message);
  invalidateDeviceAuthority();
});
afterEach(async () => {
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
  vi.restoreAllMocks();
});

describe('a computer the team doesn’t know, or whose person left', () => {
  it('gets nothing: not the team’s SSH key, not a place in the catalog, not an object', async () => {
    await control('team-mac', 'settings.git.update', { expectedGeneration: 0, privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'k'.repeat(80)}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey: `ssh-ed25519 ${'A'.repeat(68)}`, fingerprint: `SHA256:${'f'.repeat(43)}` });
    expect(await control('team-mac', 'settings.git.get')).toMatchObject({ http: 200, value: { fingerprint: `SHA256:${'f'.repeat(43)}` } });
    for (const [operation, payload] of [['settings.git.get', {}], ['catalog.machine.put', { id: 'unlisted', label: 'x' }], ['project.get', { projectId: OVEN }], ['runtime.assignments', { machineId: 'unlisted' }]] satisfies Array<[ControlOperation, Record<string, unknown>]>) {
      expect(await control('unlisted', operation, payload), operation).toMatchObject({ http: 403, message: expect.stringContaining('Pair it again from Settings › Machines') });
      expect(await control('theo-laptop', operation, { ...payload, ...('machineId' in payload ? { machineId: 'theo-laptop' } : {}), ...('id' in payload ? { id: 'theo-laptop' } : {}) }), operation).toMatchObject({ http: 403, message: expect.stringContaining('Theo, who is not on this team') });
    }
    expect(await catalog().getMachine('unlisted')).toBeNull();
    for (const machine of ['unlisted', 'theo-laptop'] as const) expect((await data(machine, 'GET', 'data.get', 'releases/none/file')).status).toBe(403);
  });

  it('works again, where it has work, once an Owner gives the computer to the team', async () => {
    await attach('theo-laptop', OVEN, TIMERS);
    expect(await control('theo-laptop', 'project.get', { projectId: OVEN })).toMatchObject({ http: 403 });
    await catalog().setMachineOwner('theo-laptop', null);
    expect(await control('theo-laptop', 'project.get', { projectId: OVEN })).toMatchObject({ http: 200, value: { id: OVEN } });
  });

  it('can’t open the relay, artifacts, tunnels, services or the settings stream, and loses its connection when its person leaves', async () => {
    const relayed = (machine: Machine, path: string, headers: Record<string, string> = {}) => worker.fetch(new Request(`https://relay.test${path}`, { headers: {
      ...headers, authorization: createRelayAuthorization(keyOf(machine), path), 'x-gitspace-machine-grant': btoa(JSON.stringify(grantOf(machine))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, ''),
    } }), env);
    const connect = (machine: Machine) => relayed(machine, `/ws?role=machine&id=${machine}`, { upgrade: 'websocket' });
    const trust = (machine: Machine) => worker.fetch(new Request('https://auth.test/api/services/trust', { headers: { 'x-gitspace-machine': machine, authorization: createRelayAuthorization(keyOf(machine), 'GET\n/api/services/trust') } }), env);
    const subscribe = (machine: Machine) => {
      const proof = btoa(JSON.stringify(createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId: machine, operation: 'settings.subscribe', payload: {}, signingPrivateKey: keyOf(machine) }))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      return worker.fetch(new Request('https://auth.test/v1/settings/events', { headers: { upgrade: 'websocket', 'sec-websocket-protocol': `${CONTROL_SOCKET_PROTOCOL}${proof}` } }), env);
    };
    const missing = `/artifacts/${'a'.repeat(64)}`;
    for (const machine of ['unlisted', 'theo-laptop'] as const) {
      expect((await connect(machine)).status).toBe(403);
      expect((await relayed(machine, missing)).status).toBe(403);
      expect((await relayed(machine, '/tunnel/team-mac/rpc')).status).toBe(403);
      expect((await trust(machine)).status).toBe(403);
      expect((await subscribe(machine)).status).toBe(403);
    }
    for (const machine of ['mina-laptop', 'team-mac'] as const) {
      expect((await relayed(machine, missing)).status).toBe(404);
      expect((await relayed(machine, '/tunnel/maya-laptop/rpc')).status).toBe(503);
      expect((await trust(machine)).status).toBe(200);
      const settings = await subscribe(machine);
      expect(settings.status).toBe(101);
      settings.webSocket?.accept();
      settings.webSocket?.close();
    }
    const mina = await connect('mina-laptop'), team = await connect('team-mac');
    expect([mina.status, team.status]).toEqual([101, 101]);
    const closed = Promise.withResolvers<number>();
    mina.webSocket!.accept();
    team.webSocket!.accept();
    mina.webSocket!.addEventListener('close', event => closed.resolve(event.code));
    await vault().removePrincipal({ principalId: 'p-mina', actor: { principalId: env.ACCOUNT_ID, deviceId: 'maya-browser', stepUp: null } });
    expect(await closed.promise).toBe(1008);
    expect(await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), (_instance, state) => state.getWebSockets('endpoint:machine:team-mac').length)).toBe(1);
  });
});

describe('releases and storage migration', () => {
  it('are for whoever manages releases: an Engineer’s laptop stages, uploads and launches nothing, an Owner’s does, and a team machine a launch asked of it', async () => {
    const file = new TextEncoder().encode('console.log("oven")');
    const progress = { id: 'launch-1', sha: null, label: 'Ovens', step: 'build', state: 'running', startedAt: '2026-12-24T10:00:00.000Z', updatedAt: '2026-12-24T10:00:00.000Z', error: null };
    for (const machine of ['mina-laptop', 'sam-laptop'] as const) {
      for (const operation of ['deploy.stage', 'deploy.launch', 'deploy.launchProgress', 'storage.migration.status', 'storage.migration.start', 'storage.migration.purge'] satisfies ControlOperation[]) {
        expect(await control(machine, operation, operation === 'deploy.launchProgress' ? progress : {}), operation).toMatchObject({ http: 403, code: 'MACHINE_ACCESS_DENIED', message: expect.stringContaining("can't manage source, releases and the GitHub App, so their computer can’t either") });
      }
      for (const key of ['releases/abc/worker.js', `objects/sha256/${sha256(file).slice(7)}`]) expect((await put(machine, key, file)).status).toBe(403);
    }
    expect(await env.DATA.head(`users/${env.ACCOUNT_ID}/releases/abc/worker.js`)).toBeNull();
    await catalog().beginMachineTask('team-mac', { kind: 'launch', projectId: null, ref: 'launch-1' });
    for (const machine of ['maya-laptop', 'team-mac'] as const) {
      const key = `releases/${machine}/worker.js`;
      expect((await put(machine, key, file)).status).toBe(201);
      // Every machine reads releases, to follow them.
      expect((await data('mina-laptop', 'GET', 'data.get', key)).status).toBe(200);
      expect(await control(machine, 'deploy.launch', { sha: 'f'.repeat(40), targets: ['machine'] })).toMatchObject({ code: 'RELEASE_NOT_FOUND' });
    }
    expect(await control('maya-laptop', 'storage.migration.status', {})).toMatchObject({ http: 200 });
    // Following a release and reporting on its own launches is each machine's.
    expect(await control('sam-laptop', 'deploy.status')).toMatchObject({ http: 200 });
    expect(await control('sam-laptop', 'deploy.launcherStarted', { runningSha: null, startedAt: '2026-12-24T10:00:00.000Z' })).toMatchObject({ http: 200 });
  });
});

describe('workspaces', () => {
  it('a laptop joins only a workspace its person holds, or one it is attached to already', async () => {
    const join = (machine: Machine, projectId: string, workspaceId: string) => control(machine, 'runtime.attachment.cache.request', { projectId, workspaceId, machineId: machine });
    expect(await join('mina-laptop', STOREFRONT, TILL)).toMatchObject({ http: 403, message: expect.stringContaining('Mina is not in this project') });
    expect(await join('mina-laptop', OVEN, TILL)).not.toMatchObject({ http: 200 });
    expect(await join('mina-laptop', OVEN, TIMERS)).toMatchObject({ http: 403, message: expect.stringContaining('it joins only workspaces Mina holds') });
    expect(await space(TIMERS).runtimeAttachmentRecords({ projectId: OVEN, workspaceId: TIMERS })).toEqual([]);
    await index().claimHandle({ workspaceId: TIMERS, principalId: 'p-mina', via: 'claim' });
    expect(await join('mina-laptop', OVEN, TIMERS)).toMatchObject({ http: 200 });
    // After Mina lets go, her laptop's checkout asks for the attachment it has, not for a new one.
    await index().releaseHandle({ workspaceId: TIMERS, principalId: 'p-mina' });
    expect(await join('mina-laptop', OVEN, TIMERS)).toMatchObject({ http: 200 });
    expect(await join('mina-laptop', OVEN, LABELS)).toMatchObject({ http: 403 });
    // Nor for that one once Mina is out of the project.
    await index().removeProjectMember(OVEN, 'p-mina');
    expect(await join('mina-laptop', OVEN, TIMERS)).toMatchObject({ http: 403, message: expect.stringContaining('Mina is not in this project') });
    // A team machine asks again for an attachment it has; a person or an agent makes the first.
    expect(await join('team-mac', STOREFRONT, TILL)).toMatchObject({ http: 403, message: expect.stringContaining('team-mac has no work from this workspace') });
    await space(TILL).runtimeCacheAttachmentRequest({ projectId: STOREFRONT, workspaceId: TILL, machineId: 'team-mac' }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null });
    expect(await join('team-mac', STOREFRONT, TILL)).toMatchObject({ http: 200 });
  });

  it('in a solo team its one person’s laptop joins without the handle', async () => {
    for (const principalId of ['p-mina', 'p-sam']) await vault().removePrincipal({ principalId, actor: { principalId: env.ACCOUNT_ID, deviceId: 'maya-browser', stepUp: null } });
    invalidateDeviceAuthority();
    expect(await control('maya-laptop', 'runtime.attachment.cache.request', { projectId: OVEN, workspaceId: TIMERS, machineId: 'maya-laptop' })).toMatchObject({ http: 200 });
    // Asked for by her from the web app, or by an automation, just the same.
    for (const asker of [env.ACCOUNT_ID, 'system']) expect(await asked('maya-laptop', asker, LABELS), asker).toBeNull();
  });

  /** Why a request to attach `machine` is refused, or null, as the web app, an MCP client, an approved question or an
   * agent makes it for `asker`. */
  const asked = (machine: Machine, asker: string, workspaceId: string = TIMERS) => runInDurableObject(space(workspaceId), async instance => {
    try { await instance.runtimeCacheAttachmentRequest({ projectId: OVEN, workspaceId, machineId: machine }, { principalId: asker, via: null, deviceId: null }); return null; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  });
  const MINAS = 'mina-laptop is Mina’s own computer: it joins only workspaces Mina holds, and starts nothing in any other.';

  it('someone’s own computer joins only where its owner holds, whoever asks; a team machine joins wherever it is asked to', async () => {
    await role('p-ana', 'lead');
    await actAs('ana-browser', 'p-ana', 'member');
    // Ana holds the workspace. Mina's laptop is not hers to bring in, whether she names it or Maya, the Owner, does.
    await index().claimHandle({ workspaceId: TIMERS, principalId: 'p-ana', via: 'claim' });
    for (const asker of ['p-ana', env.ACCOUNT_ID, 'p-mina', 'system']) expect(await asked('mina-laptop', asker), asker).toContain(MINAS);
    expect(await space(TIMERS).runtimeAttachmentRecords({ projectId: OVEN, workspaceId: TIMERS })).toEqual([]);
    expect(await asked('team-mac', 'p-ana')).toBeNull();
    // Mina holds it as well: it joins, for either.
    await index().assignHandle({ workspaceId: TIMERS, principalId: 'p-mina', by: 'p-ana' });
    expect(await asked('mina-laptop', 'p-ana')).toBeNull();
    // Attached, it answers its attachment after she lets go.
    await index().releaseHandle({ workspaceId: TIMERS, principalId: 'p-mina' });
    expect(await asked('mina-laptop', 'p-ana')).toBeNull();
  });

  it('a person who left, or who is not in the project, has no computer that joins it', async () => {
    expect(await asked('theo-laptop', env.ACCOUNT_ID)).toContain('Theo, who is not on this team');
    await index().removeProjectMember(OVEN, 'p-sam');
    expect(await asked('sam-laptop', env.ACCOUNT_ID)).toContain('Sam is not in this project');
  });

  it('starting a service on someone’s own computer takes its owner’s handle; listing, reading logs and stopping do not', async () => {
    const checkouts = { 'mina-laptop': await attach('mina-laptop', OVEN, TIMERS), 'team-mac': await attach('team-mac', OVEN, TIMERS) };
    vi.spyOn(AttachmentStore.prototype, 'execute').mockRejectedValue(new Error('The machine was asked'));
    /** What asking for `op` on the machine's services comes to. */
    const service = (machine: 'mina-laptop' | 'team-mac', op: string) => runInDurableObject(space(TIMERS), async instance => {
      const { attachmentId, generation } = checkouts[machine];
      const command = op === 'list' ? { op } : { op, machineId: machine, attachmentId, generation, ...(op.endsWith('All') ? {} : { name: 'web', source: 'declared' }) };
      try { await instance.runtimeServices({ projectId: OVEN, workspaceId: TIMERS, command }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null }); return 'answered'; }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    });
    for (const op of ['start', 'startAll', 'restart']) {
      expect(await service('mina-laptop', op), op).toContain(MINAS);
      expect(await service('team-mac', op), op).not.toContain('own computer');
    }
    for (const op of ['stop', 'stopAll', 'logs', 'list']) expect(await service('mina-laptop', op), op).not.toContain('own computer');
    await index().claimHandle({ workspaceId: TIMERS, principalId: 'p-mina', via: 'claim' });
    expect(await service('mina-laptop', 'start')).not.toContain('own computer');
  });

  it('the project’s own space, which nobody holds, takes an own computer only from its owner, who edits the project’s settings', async () => {
    // A first import: Mina, a Lead here, brings her own laptop in; Maya can't bring it, nor Sam his as a Viewer.
    expect(await asked('mina-laptop', 'p-mina', OVEN)).toContain(MINAS);
    await role('p-mina', 'lead');
    expect(await asked('mina-laptop', env.ACCOUNT_ID, OVEN)).toContain(MINAS);
    expect(await asked('sam-laptop', 'p-sam', OVEN)).toContain('sam-laptop is Sam’s own computer');
    expect(await asked('mina-laptop', 'p-mina', OVEN)).toBeNull();
    expect(await asked('team-mac', 'system', OVEN)).toBeNull();
  });

  it('records who brought a machine in, by whatever path, and a second request for it writes nothing', async () => {
    const from = new Date(Date.now() - 1_000).toISOString();
    const rows = async () => (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 })).rows
      .filter(row => row.workspaceId === LABELS && row.action.startsWith('runtime.attachment.')).map(row => [row.action, row.actor, row.via, row.detail.machine]).sort();
    await index().claimHandle({ workspaceId: LABELS, principalId: 'p-mina', via: 'claim' });
    expect(await control('mina-laptop', 'runtime.attachment.cache.request', { projectId: OVEN, workspaceId: LABELS, machineId: 'mina-laptop' })).toMatchObject({ http: 200 });
    for (let times = 0; times < 2; times += 1) expect(await asked('team-mac', 'p-mina', LABELS)).toBeNull();
    const attached = [['runtime.attachment.cache.request', 'p-mina', 'mina-laptop', 'mina-laptop'], ['runtime.attachment.cache.request', 'p-mina', null, 'team-mac']].sort();
    await vi.waitFor(async () => expect(await rows()).toEqual(attached));
    const own = (await space(LABELS).runtimeAttachmentRecords({ projectId: OVEN, workspaceId: LABELS })).find(item => item.machineId === 'mina-laptop');
    expect(await control('mina-laptop', 'runtime.detach', { projectId: OVEN, workspaceId: LABELS, attachmentId: own?.attachmentId, generation: own?.generation })).toMatchObject({ http: 200 });
    await vi.waitFor(async () => expect(await rows()).toEqual([...attached, ['runtime.attachment.detach', 'p-mina', 'mina-laptop', 'mina-laptop']].sort()));
  });

  it('reading takes the project and writing the role, never the handle, so work on a laptop reaches the cloud after its person lets go', async () => {
    const mina = await attach('mina-laptop', OVEN, TIMERS), sam = await attach('sam-laptop', OVEN, TIMERS);
    const foreign = await attach('mina-laptop', STOREFRONT, TILL);
    const credentials = (machine: Machine, place: { projectId: string; workspaceId: string }, scope: 'read' | 'write') => control(machine, 'runtime.repository.credentials', { projectId: place.projectId, workspaceId: place.workspaceId, scope });
    // Neither Mina nor Sam holds the workspace.
    expect(await credentials('mina-laptop', mina, 'read')).toMatchObject({ http: 200, value: lease });
    expect(await credentials('mina-laptop', mina, 'write')).toMatchObject({ http: 200, value: lease });
    expect(await credentials('sam-laptop', sam, 'read')).toMatchObject({ http: 200, value: lease });
    expect(await credentials('sam-laptop', sam, 'write')).toMatchObject({ http: 403, message: expect.stringContaining("Sam’s project role in Oven Ops (Viewer) can't claim workspaces") });
    for (const scope of ['read', 'write'] as const) expect(await credentials('mina-laptop', foreign, scope)).toMatchObject({ http: 403 });
    expect(await control('mina-laptop', 'runtime.snapshot', foreign)).toMatchObject({ http: 403 });
    // Which commits a branch lacks is told to a computer that has the checkout.
    const lacking = (place: { projectId: string; workspaceId: string }) => control('mina-laptop', 'runtime.history.missing', { projectId: place.projectId, workspaceId: place.workspaceId, repoId: 'origin', head: 'a'.repeat(40) });
    expect(await lacking(foreign)).toMatchObject({ http: 403 });
    expect(await lacking({ projectId: OVEN, workspaceId: LABELS })).toMatchObject({ message: expect.stringContaining('current checkout') });
    expect(await control('mina-laptop', 'runtime.snapshot', { projectId: OVEN, workspaceId: TIMERS })).toMatchObject({ http: 200 });
    // A checkpoint is refused by role before it is read; Mina's gets as far as its contents.
    expect(await control('sam-laptop', 'runtime.snapshot.commit', sam)).toMatchObject({ http: 403 });
    expect(await control('mina-laptop', 'runtime.snapshot.commit', mina)).toMatchObject({ http: 400, code: 'BAD_REQUEST' });
    // `WORKSPACE_PAUSED` is the one code a released machine's Git setup stops asking after.
    expect(await control('mina-laptop', 'runtime.repository.originAccess', foreign)).toMatchObject({ http: 403, code: 'WORKSPACE_PAUSED' });
    // A drive file, and an LFS object.
    const bytes = new TextEncoder().encode('menu.pdf'), oid = sha256(bytes).slice(7);
    const drive = (workspaceId: string) => artifactObjectKey(env.ACCOUNT_ID, `space:${workspaceId}`, sha256(bytes));
    expect((await put('mina-laptop', drive(TIMERS), bytes, { projectId: OVEN, workspaceId: TIMERS })).status).toBe(201);
    expect((await data('sam-laptop', 'GET', 'data.get', drive(TIMERS), { projectId: OVEN, workspaceId: TIMERS })).status).toBe(200);
    expect((await put('sam-laptop', drive(TIMERS), bytes, { projectId: OVEN, workspaceId: TIMERS })).status).toBe(403);
    expect((await put('mina-laptop', drive(TILL), bytes, { projectId: STOREFRONT, workspaceId: TILL })).status).toBe(403);
    const pin = (machine: Machine, projectId: string) => control(machine, 'lfs.pin', { projectId, publicationId: 'capture', objects: [{ oid, size: bytes.byteLength }] });
    expect(await pin('sam-laptop', OVEN)).toMatchObject({ http: 403 });
    expect(await pin('mina-laptop', STOREFRONT)).toMatchObject({ http: 403 });
    expect(await pin('mina-laptop', OVEN)).toMatchObject({ http: 200 });
    const lfs = (projectId: string) => `lfs/projects/${projectId}/objects/${oid}`;
    expect((await put('sam-laptop', lfs(OVEN), bytes)).status).toBe(403);
    expect((await put('mina-laptop', lfs(OVEN), bytes)).status).toBe(201);
    expect((await data('sam-laptop', 'GET', 'data.get', lfs(OVEN))).status).toBe(200);
    expect((await data('mina-laptop', 'GET', 'data.get', lfs(STOREFRONT))).status).toBe(403);
    // Its own attachment it always lets go of, in any project.
    expect(await control('mina-laptop', 'runtime.detach', foreign)).toMatchObject({ http: 200 });
  });

  it('no machine prompts, answers or steers an agent, an Owner’s laptop and the team’s included', async () => {
    await attach('maya-laptop', OVEN, TIMERS);
    await attach('mina-laptop', OVEN, TIMERS);
    await attach('team-mac', OVEN, TIMERS);
    for (const operation of ['runtime.submit', 'runtime.cancel', 'runtime.answer', 'runtime.session'] satisfies ControlOperation[]) {
      for (const machine of ['maya-laptop', 'mina-laptop', 'team-mac'] as const) expect(await control(machine, operation, { projectId: OVEN, workspaceId: TIMERS }), operation).toMatchObject({ http: 403, message: expect.stringContaining('come from a signed-in person') });
    }
  });

  it('the project’s own copy and its base branch take the project settings role', async () => {
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
    await attach('mina-laptop', CRUMB, CRUMB);
    const copy = () => control('mina-laptop', 'runtime.repository.credentials', { projectId: CRUMB, repository: `project-${CRUMB}`, scope: 'write' });
    const update = () => control('mina-laptop', 'project.base.update', { projectId: CRUMB });
    expect(await copy()).toMatchObject({ http: 403, message: expect.stringContaining("can't edit project settings") });
    expect(await update()).toMatchObject({ http: 403 });
    await role('p-mina', 'lead', CRUMB);
    expect(await copy()).toMatchObject({ http: 200, value: lease });
    expect(await update()).toMatchObject({ http: 400, code: 'BAD_REQUEST' });
  });

  it('a person’s own computer copies a project in unattached only while its owner holds the project’s own space or nobody does', async () => {
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
    await role('p-mina', 'lead', CRUMB);
    await index().putWorkspaceLocation(CRUMB, CRUMB);
    const copy = () => control('mina-laptop', 'runtime.repository.credentials', { projectId: CRUMB, repository: `project-${CRUMB}`, scope: 'write' });
    expect(await copy()).toMatchObject({ http: 200, value: lease });
    await index().claimHandle({ workspaceId: CRUMB, principalId: 'p-ana', via: 'claim' });
    expect(await copy()).toMatchObject({ http: 400, message: expect.stringContaining('own computer: it joins only workspaces Mina holds') });
    await index().assignHandle({ workspaceId: CRUMB, principalId: 'p-mina', by: 'p-ana' });
    expect(await copy()).toMatchObject({ http: 200, value: lease });
    // Once let go, the computer copies nothing more in, unless it was attached there first.
    await index().releaseHandle({ workspaceId: CRUMB, principalId: 'p-mina' });
    expect(await copy()).toMatchObject({ http: 400 });
    await attach('mina-laptop', CRUMB, CRUMB);
    expect(await copy()).toMatchObject({ http: 200, value: lease });
  });
});

describe('the environment', () => {
  const claim = (runId: string, phase: 'cloud/destroy' | 'machine/prepare'): LifecycleMutation => ({ op: 'claim', runId, phase, profile: 'base', executionHashes: [], generation: null, rerun: false });

  it('reads take the project; changes take the role and an attachment; destroying takes the approver’s role', async () => {
    for (const [operation, payload] of [['project.environment.get', { spaceId: TILL }], ['project.environment.runLog', { spaceId: TILL, runId: 'run' }], ['project.environment.revision', {}], ['project.workspaces.list', {}], ['project.routes.list', {}], ['project.mcp.grants.list', {}], ['project.get', {}]] satisfies Array<[ControlOperation, Record<string, unknown>]>) {
      expect(await control('mina-laptop', operation, { projectId: STOREFRONT, ...payload }), operation).toMatchObject({ http: 403 });
      expect((await control('mina-laptop', operation, { projectId: OVEN, ...payload, ...('spaceId' in payload ? { spaceId: TIMERS } : {}) })).http, operation).not.toBe(403);
    }
    // A run ends on a refusal it reads as an environment failure.
    const configure: LifecycleMutation = { op: 'configure', bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }) };
    expect(await mutate('mina-laptop', configure)).toMatchObject({ http: 403, code: 'PermissionDenied', message: expect.stringContaining('is not attached to this workspace') });
    const attached = [];
    for (const machine of ['mina-laptop', 'sam-laptop', 'team-mac'] as const) attached.push(await attach(machine, OVEN, TIMERS));
    expect(await mutate('mina-laptop', configure)).toMatchObject({ http: 200 });
    expect(await mutate('sam-laptop', configure)).toMatchObject({ http: 403 });
    expect(await mutate('sam-laptop', claim('sam-run', 'cloud/destroy'))).toMatchObject({ http: 403 });
    await role('p-mina', 'contributor');
    expect(await mutate('mina-laptop', { op: 'profile', profile: 'base' })).toMatchObject({ http: 403, message: expect.stringContaining("can't approve environment requests") });
    expect(await mutate('mina-laptop', claim('destroy', 'cloud/destroy'))).toMatchObject({ http: 403, message: expect.stringContaining("can't approve environment requests") });
    // A contributor's laptop still sets itself up, and reports on and stops its own run, but no one else's.
    expect(await mutate('mina-laptop', claim('prepare', 'machine/prepare'))).toMatchObject({ http: 200, value: { claim: { status: 'claimed' } } });
    expect(await mutate('team-mac', { ...claim('team-run', 'cloud/destroy') })).toMatchObject({ http: 200, value: { claim: { status: 'claimed' } } });
    expect(await mutate('mina-laptop', { op: 'cancel', runId: 'team-run' })).toMatchObject({ http: 403 });
    expect(await mutate('mina-laptop', { op: 'start', runId: 'prepare' })).toMatchObject({ http: 200 });
    expect(await mutate('mina-laptop', { op: 'cancel', runId: 'prepare' })).toMatchObject({ http: 200 });
    // Its run still ends once Mina may only read.
    await role('p-mina', 'viewer');
    expect(await mutate('mina-laptop', { op: 'finish', runId: 'prepare', status: 'cancelled', exitCode: 1, results: [], output: '', bindings: {} })).toMatchObject({ http: 200 });
    await role('p-mina', 'engineer');
    expect(await mutate('mina-laptop', { op: 'cancel', runId: 'team-run' })).toMatchObject({ http: 200 });
    expect(await mutate('mina-laptop', claim('mina-destroy', 'cloud/destroy'))).toMatchObject({ http: 200, value: { claim: { status: 'claimed' } } });
    // A team machine stops another machine's run only while it is attached.
    expect(await mutate('team-mac', { op: 'cancel', runId: 'mina-destroy' })).toMatchObject({ http: 200 });
    await space(TIMERS).runtimeAttachmentDetachRequest(attached.find((place) => place.machineId === 'team-mac'));
    expect(await mutate('team-mac', { op: 'cancel', runId: 'mina-destroy' })).toMatchObject({ http: 403, message: expect.stringContaining('team-mac has no work from this workspace') });
  });

  it('a refusal by a route’s own check is in the audit log too, of anyone’s computer', async () => {
    const place = await attach('mina-laptop', OVEN, TIMERS);
    await attach('team-mac', OVEN, TIMERS);
    expect(await mutate('team-mac', claim('team-run', 'cloud/destroy'))).toMatchObject({ http: 200 });
    expect(await control('mina-laptop', 'runtime.snapshot', { projectId: OVEN, workspaceId: LABELS })).toMatchObject({ http: 400 });
    expect(await control('mina-laptop', 'runtime.repository.credentials', { projectId: OVEN, workspaceId: TIMERS, attachmentId: 'someone-elses', generation: place.generation, scope: 'read' })).toMatchObject({ http: 400 });
    expect(await control('mina-laptop', 'runtime.heartbeat', { projectId: OVEN, workspaceId: TIMERS, machineId: 'mina-laptop', attachmentId: 'someone-elses', generation: place.generation })).toMatchObject({ http: 400 });
    expect(await mutate('mina-laptop', { op: 'finish', runId: 'team-run', status: 'succeeded', exitCode: 0, results: [], output: '', bindings: {} })).toMatchObject({ http: 409 });
    expect(await control('team-mac', 'catalog.machine.put', { id: 'mina-laptop' })).toMatchObject({ http: 403 });
    const rows = async () => (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: {}, scope: { kind: 'all' }, cursor: null, limit: 200 })).rows
      .filter((row) => row.action === 'machine.refused').map((row) => `${String(row.detail.machine)} ${String(row.detail.operation)} ${row.workspaceId}: ${String(row.detail.why)}`);
    await vi.waitFor(async () => expect(await rows()).toEqual(expect.arrayContaining([
      `mina-laptop runtime.snapshot ${LABELS}: Machine has no active assignment in this workspace`,
      `mina-laptop runtime.repository.credentials ${TIMERS}: Repository lease requires a current assigned checkout`,
      `mina-laptop runtime.heartbeat ${TIMERS}: Machine mina-laptop is not attached to this workspace with attachment someone-elses; reattach the machine`,
      `mina-laptop project.environment.mutate ${TIMERS}: Only the run's machine reports its progress`,
      'team-mac catalog.machine.put null: A machine credential may only report its own machine.',
    ])));
  });

  it('an object’s own failure is no refusal', () => {
    const reset = Object.assign(new Error('The object was reset'), { retryable: true });
    expect(() => refusedThere(reset)).toThrow(reset);
    expect(() => refusedThere(new Error('Not sent to this machine'))).toThrow(MachineRefusal);
  });

  it('records a script only under the hash of its content, from any machine', async () => {
    await attach('team-mac', OVEN, TIMERS);
    const script = async (content: string, hash: string): Promise<LifecycleMutation> => ({
      op: 'configure', bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }),
      executions: [{ id: 'cloud/destroy:drop.sh', kind: 'script', label: 'drop.sh', command: '/ovens/drop.sh', phase: 'cloud/destroy', fileName: 'drop.sh', content, hash }],
    });
    const honest = await executionHash({ kind: 'script', command: 'echo ovens' });
    expect(await mutate('team-mac', await script('rm -rf /', honest))).toMatchObject({ http: 409, code: 'ContentChanged' });
    expect(await mutate('team-mac', await script('echo ovens', honest))).toMatchObject({ http: 200, value: { executions: [{ hash: honest }] } });
  });
});

describe('services', () => {
  const suffix = `--${env.TENANT_ID}-srv.gssh.dev`;
  const route = (machine: Machine, hostname: string, workspaceId: string) => ({
    hostname, workspaceId, serviceName: 'web', source: 'declared', machineId: machine, ingress: 'http://127.0.0.1:4100', portName: 'http', port: 4100, generation: 0, leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), health: 'healthy',
  });
  const pin = (machine: Machine, hostname: string, projectId: string, workspaceId: string) => control(machine, 'project.routes.pin', { projectId, route: route(machine, hostname, workspaceId) });

  it('a URL belongs to its workspace, on every machine, and a laptop points only its own workspaces’ URLs at itself', async () => {
    await attach('mina-laptop', OVEN, TIMERS);
    await attach('mina-laptop', STOREFRONT, TILL);
    // The till's URL named as the timers workspace's.
    for (const machine of ['team-mac', 'mina-laptop'] as const) {
      for (const operation of ['project.routes.pin', 'project.routes.lease'] satisfies ControlOperation[]) {
        expect(await control(machine, operation, { projectId: OVEN, route: route(machine, `web--${TILL}${suffix}`, TIMERS) })).toMatchObject({ http: 400, message: expect.stringContaining('is not a URL of this workspace') });
      }
    }
    expect(await pin('mina-laptop', `web--${TILL}${suffix}`, STOREFRONT, TILL)).toMatchObject({ http: 403 });
    expect(await pin('mina-laptop', `web--${LABELS}${suffix}`, OVEN, LABELS)).toMatchObject({ http: 403, message: expect.stringContaining('is not attached to this workspace') });
    expect(await pin('mina-laptop', `web--${TIMERS}${suffix}`, OVEN, TIMERS)).toMatchObject({ http: 200, value: { route: { machineId: 'mina-laptop' } } });
    // Neither does a team machine without it, though it is trusted everywhere.
    expect(await pin('team-mac', `web--${TILL}${suffix}`, STOREFRONT, TILL)).toMatchObject({ http: expect.any(Number), message: expect.stringContaining('is not attached to this workspace') });
    await attach('team-mac', STOREFRONT, TILL);
    expect(await pin('team-mac', `web--${TILL}${suffix}`, STOREFRONT, TILL)).toMatchObject({ http: 200 });
  });

  it('detaching a machine ends its URLs’ route and shares, and its renewals are refused; being offline or attached again is no detach', async () => {
    const hostname = `web--${TILL}${suffix}`;
    const registry = env.HOSTED_ROUTES.getByName(hostname);
    const lease = () => control('team-mac', 'project.routes.lease', { projectId: STOREFRONT, route: route('team-mac', hostname, TILL) });
    const shared = async () => {
      await registry.createShare({ id: crypto.randomUUID(), tenant: env.ACCOUNT_ID, workspaceId: TILL, mode: 'public', tokenHash: null, repositories: [], label: null, createdBy: env.ACCOUNT_ID, createdAt: new Date().toISOString(), expiresAt: null, outside: true });
      expect(await registry.listShares(env.ACCOUNT_ID, TILL)).toHaveLength(1);
    };
    const checkout = await attach('team-mac', STOREFRONT, TILL);
    await space(TILL).publishMachineAssignments();
    expect(await pin('team-mac', hostname, STOREFRONT, TILL)).toMatchObject({ http: 200 });
    await shared();

    // Its connection drops and comes back: the share is still there, and so is the machine's right to serve the URL.
    for (const connected of [false, true]) {
      await space(TILL).runtimeMachinePresence('team-mac', connected);
      await runDurableObjectAlarm(space(TILL));
      await space(TILL).publishMachineAssignments();
      expect(await registry.listShares(env.ACCOUNT_ID, TILL)).toHaveLength(1);
    }
    expect(await lease()).toMatchObject({ http: 200 });

    await space(TILL).runtimeDetach({ projectId: STOREFRONT, workspaceId: TILL, machineId: 'team-mac', attachmentId: checkout.attachmentId, generation: checkout.generation });
    expect(await registry.listShares(env.ACCOUNT_ID, TILL)).toEqual([]);
    expect((await registry.resolve('GET', '/'))?.route ?? null).toBeNull();
    for (const renewed of [await lease(), await pin('team-mac', hostname, STOREFRONT, TILL)]) expect(renewed).toMatchObject({ message: expect.stringContaining('is not attached to this workspace') });

    // Attached again, it serves the URL again; what is shared since then stays.
    await attach('team-mac', STOREFRONT, TILL, checkout.generation + 1);
    await space(TILL).publishMachineAssignments();
    expect(await pin('team-mac', hostname, STOREFRONT, TILL)).toMatchObject({ http: 200 });
    await shared();
    await space(TILL).publishMachineAssignments();
    expect(await registry.listShares(env.ACCOUNT_ID, TILL)).toHaveLength(1);
  });

  it('knows a workspace’s URLs in the shapes machines make them', () => {
    const long = 'inkwell-oven-timers-and-labels-for-the-crumb-kitchen-2e4cc650';
    const digest = createHash('sha256').update(long).digest('hex').slice(0, 8);
    expect(hostnameServesWorkspace(env, `web--${TIMERS}${suffix}`, TIMERS)).toBe(true);
    expect(hostnameServesWorkspace(env, `web--mac-1a2b--${TIMERS}${suffix}`, TIMERS)).toBe(true);
    expect(hostnameServesWorkspace(env, `web--inkwell-oven-${digest}${suffix}`, long)).toBe(true);
    expect(hostnameServesWorkspace(env, `web--inkwell-till-${digest}${suffix}`, long)).toBe(false);
    expect(hostnameServesWorkspace(env, `${TIMERS}--${TILL}${suffix}`, TIMERS)).toBe(false);
    expect(hostnameServesWorkspace(env, `${TIMERS}${suffix}`, TIMERS)).toBe(false);
    expect(hostnameServesWorkspace(env, `web--${TIMERS}--other-srv.gssh.dev`, TIMERS)).toBe(false);
  });

  it('a service token takes the role that mints one in the web app', async () => {
    const token = (projectId: string, workspaceId: string) => control('mina-laptop', 'project.services.token', { projectId, workspaceId, request: { service: 'api', subject: 'admin' } });
    expect(await token(STOREFRONT, TILL)).toMatchObject({ http: 403 });
    await role('p-mina', 'contributor');
    expect(await token(OVEN, TIMERS)).toMatchObject({ http: 403, message: expect.stringContaining("can't approve environment requests") });
    await role('p-mina', 'engineer');
    // Allowed; this workspace has no service that takes tokens.
    expect(await token(OVEN, TIMERS)).toMatchObject({ http: 400, code: 'BAD_REQUEST' });
  });

  it('a workspace’s OIDC token takes the role its procedure takes, from a browser and a laptop alike', async () => {
    const minaBrowser = await browser('mina-browser', 'p-mina'), mayaBrowser = await browser('maya-browser', null);
    const mint = async (machine: Machine, workspaceId: string) => {
      const path = `/api/spaces/${workspaceId}/oidc/token`;
      return answered(await worker.fetch(new Request(`https://auth.test${path}`, { method: 'POST', headers: { 'x-gitspace-machine': machine, authorization: createRelayAuthorization(keyOf(machine), `POST\n${path}`) } }), env));
    };
    for (const [projectId, workspaceId] of [[OVEN, TIMERS], [STOREFRONT, TILL]] as const) {
      expect(await minaBrowser.post(`/api/spaces/${workspaceId}/oidc/token`, {})).toMatchObject({ http: 403 });
      expect(await mint('mina-laptop', workspaceId)).toMatchObject({ http: 403 });
      expect(await mint('theo-laptop', workspaceId)).toMatchObject({ http: 403 });
      expect(await mint('unlisted', workspaceId)).toMatchObject({ http: 403 });
      expect(await mayaBrowser.post(`/api/spaces/${workspaceId}/oidc/token`, {})).toMatchObject({ http: 200 });
      expect(await mint('maya-laptop', workspaceId)).toMatchObject({ http: 200 });
      expect(await mint('team-mac', workspaceId)).toMatchObject({ http: 403, message: expect.stringContaining('team-mac has no work from this workspace') });
      await attach('team-mac', projectId, workspaceId);
      expect(await mint('team-mac', workspaceId)).toMatchObject({ http: 200 });
    }
    // Neither workspace was opened before. One the team doesn't have is refused to a machine and unknown to the Owner.
    expect(await mint('team-mac', 'proofing-ws')).toMatchObject({ http: 403, message: expect.stringContaining('team-mac has no work from this workspace') });
    expect(await mint('maya-laptop', 'proofing-ws')).toMatchObject({ http: 404 });
    await role('p-mina', 'lead');
    expect(await minaBrowser.post(`/api/spaces/${TIMERS}/oidc/token`, {})).toMatchObject({ http: 200 });
    expect(await mint('mina-laptop', TIMERS)).toMatchObject({ http: 200 });
    expect(await mint('mina-laptop', TILL)).toMatchObject({ http: 403 });
  });

  it('a person calls the APIs of workspaces in their projects only', async () => {
    const minaBrowser = await browser('mina-browser', 'p-mina'), mayaBrowser = await browser('maya-browser', null);
    const draft = { code: 'async () => ({ status: 200 })', description: 'Bakes', routes: ['/bake'] };
    for (const [projectId, workspaceId] of [[OVEN, TIMERS], [STOREFRONT, TILL]] as const) await space(workspaceId).spaceApiPropose({ projectId, workspaceId }, { draft, proposedBy: 'maya-browser', reason: 'Bakes' });
    expect(await minaBrowser.post(`/api/spaces/${TILL}/api/bake`, {})).toMatchObject({ http: 404, code: 'SPACE_NOT_FOUND' });
    // Reached: what the API itself answers, no version of it being approved yet.
    const reached = await mayaBrowser.post(`/api/spaces/${TILL}/api/bake`, {});
    expect(reached).not.toMatchObject({ code: 'SPACE_NOT_FOUND' });
    expect(await minaBrowser.post(`/api/spaces/${TIMERS}/api/bake`, {})).toEqual(reached);
  });

  it('a route wakes the agent, or moves the phase, only for a caller who may do that themselves', async () => {
    const minaBrowser = await browser('mina-browser', 'p-mina', 'member', ['session.prompt']), id = { projectId: OVEN, workspaceId: TIMERS };
    const code = `export async function onRequest({ route }) {
      return { response: { status: 'ok' }, action: route === '/move' ? { kind: 'setPhase', phase: 'review' } : { kind: 'messageWorkspace', instruction: 'Check the timers' } };
    }`;
    await space(TIMERS).spaceApiSaveDirect(id, { approvedBy: env.ACCOUNT_ID, draft: { code, description: 'Bakes', routes: ['/bake', '/move'], allow: { models: 'none', workspaces: 'manage-phase-and-wake' } } });
    const woken: string[] = [];
    await runInDurableObject(space(TIMERS), (instance) => {
      Object.defineProperty(instance, 'submitPrompt', { value: async ({ text }: { text: string }) => { woken.push(text); return { accepted: true, cursor: 1, conversationId: 'main' }; } });
      Object.defineProperty(instance, 'setWorkspacePhase', { value: async (_identity: unknown, phase: string) => { woken.push(phase); } });
    });
    /** What the call came to, as the API's own list of calls says it. */
    const call = async (route: string, as = minaBrowser): Promise<string> => {
      expect(await as.post(`/api/spaces/${TIMERS}/api${route}`, {})).toMatchObject({ http: 200 });
      const [receipt] = await space(TIMERS).spaceApiReceipts(id, 1);
      return receipt?.summary ?? '';
    };
    expect(await call('/bake')).toContain('is free: claim it to prompt');
    await index().claimHandle({ workspaceId: TIMERS, principalId: 'p-ana', via: 'claim' });
    expect(await call('/bake')).toContain('ask for the handle');
    expect(await call('/move')).toContain('ask for the handle');
    expect(woken).toEqual([]);
    await index().releaseHandle({ workspaceId: TIMERS, principalId: 'p-ana' });
    await index().claimHandle({ workspaceId: TIMERS, principalId: 'p-mina', via: 'claim' });
    expect(await call('/bake', await browser('mina-reader', 'p-mina'))).toContain('sends no messages');
    expect(woken).toEqual([]);
    expect(await call('/bake')).toBe('HTTP 200 /bake');
    expect(woken).toEqual([expect.stringContaining('Check the timers')]);
    await role('p-mina', 'viewer');
    expect(await call('/move')).toContain("can't");
    expect(woken).toHaveLength(1);
    // A service the team let in with a token is no person, and does what was approved.
    const { token } = await space(TIMERS).spaceApiMintOidcToken(id, { issuer: 'https://auth.test', subject: 'till' });
    const answer = await worker.fetch(new Request(`https://auth.test/api/spaces/${TIMERS}/api/move?channel=till`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }), env);
    expect(answer.status).toBe(200);
    await answer.text();
    expect(woken.at(-1)).toBe('review');
  });

  it('someone approves and reaches only the services of their projects, running or offline', async () => {
    const minaBrowser = await browser('mina-browser', 'p-mina'), mayaBrowser = await browser('maya-browser', null);
    const till = `web--${TILL}${suffix}`, timers = `web--${TIMERS}${suffix}`;
    await attach('team-mac', STOREFRONT, TILL);
    await attach('team-mac', OVEN, TIMERS);
    expect(await pin('team-mac', till, STOREFRONT, TILL)).toMatchObject({ http: 200 });
    expect(await pin('team-mac', timers, OVEN, TIMERS)).toMatchObject({ http: 200 });
    const approve = (who: typeof minaBrowser, hostname: string) => who.post('/api/services/approve', { hostname, state: crypto.randomUUID(), returnTo: '/' });
    const reach = (machine: Machine, hostname: string) => {
      const path = `/api/services/fetch?url=${encodeURIComponent(`https://${hostname}/`)}`;
      return worker.fetch(new Request(`https://auth.test${path}`, { headers: { 'x-gitspace-machine': machine, authorization: createRelayAuthorization(keyOf(machine), `GET\n${path}`) } }), env);
    };
    const check = async (offline: boolean) => {
      expect(await approve(minaBrowser, till)).toMatchObject({ http: 404, message: expect.stringContaining('a project you’re not in') });
      expect(await approve(minaBrowser, timers)).toMatchObject({ http: 200 });
      expect(await approve(mayaBrowser, till)).toMatchObject({ http: 200 });
      expect((await reach('mina-laptop', till)).status).toBe(404);
      // Reached as far as its machine, which is not connected here.
      expect((await reach('mina-laptop', timers)).status).toBe(503);
      expect((await reach('team-mac', till)).status).toBe(503);
      expect(await (await reach('mina-laptop', timers)).text()).toContain(offline ? 'Service is offline on team-mac' : 'MACHINE_OFFLINE');
    };
    await check(false);
    for (const hostname of [till, timers]) await env.HOSTED_ROUTES.getByName(hostname).release(env.ACCOUNT_ID, 'team-mac', 0);
    await check(true);
  });
});

describe('what a laptop reads of the team', () => {
  it('its own person’s settings, and the machines its person sees', async () => {
    const mina = env.USER_SETTINGS.getByName('p-mina');
    const before = await mina.get('test');
    await mina.update('test', { ...before, expectedRevision: before.revision, git: { ...before.git, authorName: 'Mina', authorEmail: 'mina@crumb.example' } });
    expect(await control('mina-laptop', 'settings.get')).toMatchObject({ http: 200, value: { git: { authorName: 'Mina', authorEmail: 'mina@crumb.example' } } });
    expect(JSON.stringify((await control('team-mac', 'settings.get')).value)).not.toContain('mina@crumb.example');
    const seen = async (machine: Machine) => z.array(z.object({ id: z.string() })).parse((await control(machine, 'catalog.machine.list')).value).map(item => item.id).sort();
    expect(await seen('mina-laptop')).toEqual(['mina-laptop', 'team-mac']);
    const all = ['maya-laptop', 'mina-laptop', 'sam-laptop', 'team-mac', 'theo-laptop'];
    expect(await seen('maya-laptop')).toEqual(all);
    expect(await seen('team-mac')).toEqual(all);
  });

  it('the browsers that may reach it: its person’s, Owners’ and Admins’, and those of members of projects it has work of', async () => {
    await browser('mina-browser', 'p-mina');
    await browser('sam-browser', 'p-sam');
    await browser('maya-browser', null);
    await browser('admin-browser', 'p-admin', 'admin');
    await browser('newcomer-browser', 'p-newcomer');
    const callers = async (machine: Machine) => z.array(deviceGrantRecordSchema).parse((await control(machine, 'devices.list')).value).map(grant => grant.binding.label).sort();
    expect(await callers('mina-laptop')).toEqual(['admin-browser', 'maya-browser', 'mina-browser']);
    // Sam, a Viewer in Oven Ops, reads the terminals of a workspace there on Mina's laptop. The newcomer is in no project.
    await attach('mina-laptop', OVEN, TIMERS);
    expect(await callers('mina-laptop')).toEqual(['admin-browser', 'maya-browser', 'mina-browser', 'sam-browser']);
    expect(await callers('team-mac')).toEqual(['admin-browser', 'maya-browser', 'mina-browser', 'newcomer-browser', 'sam-browser']);
  });

  it('not the issues filed from every project, which are for whoever manages the source', async () => {
    await env.ACCOUNT_STATE.getByName('account').fileIssue({ id: 'till-stuck', projectId: STOREFRONT, workspaceId: TILL, title: 'Till stuck', excerpt: 'it stuck', tool: null, model: 'unattributed', historyRef: `history://${TILL}`, createdAt: '2026-12-24T10:00:00.000Z', filedAt: '2026-12-24T10:00:00.000Z', filedBy: 'maya-browser' });
    for (const machine of ['mina-laptop', 'team-mac'] as const) {
      expect(await control(machine, 'account.issues.list')).toMatchObject({ http: 403 });
      expect(await control(machine, 'account.issues.resolve', { id: 'till-stuck' })).toMatchObject({ http: 403 });
    }
    expect(await control('maya-laptop', 'account.issues.list')).toMatchObject({ http: 200, value: [{ id: 'till-stuck' }] });
  });

  it('the team’s plugin connections, not the Owner’s own, and reports only on one that may run on it', async () => {
    const connections = env.USER_MCP_CONNECTIONS.getByName(env.ACCOUNT_ID);
    const draft = (id: string, target: { kind: 'workspace' } | { kind: 'machine'; machineId: string }) => ({ id, label: id, enabled: true, target, transport: { type: 'stdio' as const, command: '/usr/bin/node', args: [], cwd: null, environment: [] }, timeoutMs: 1_000 });
    await connections.create(env.ACCOUNT_ID, 'team', draft('ovens', { kind: 'workspace' }));
    await connections.create(env.ACCOUNT_ID, 'team', draft('pinned', { kind: 'machine', machineId: 'team-mac' }));
    await connections.create(env.ACCOUNT_ID, 'personal', draft('maya-notes', { kind: 'workspace' }));
    const read = (machine: Machine, connectionId: string) => control(machine, 'mcp.connections.status', { connectionId });
    const report = (machine: Machine, connectionId: string) => control(machine, 'mcp.connections.status', { connectionId, observedRevision: 1, status: 'ready' });
    const audit = (machine: Machine, connectionId: string) => control(machine, 'mcp.audit.append', { connectionId, projectId: OVEN, type: 'tool-invocation', toolName: 'bake', outcome: 'started' });
    expect(await read('mina-laptop', 'ovens')).toMatchObject({ http: 200, value: { id: 'ovens' } });
    expect(await read('mina-laptop', 'pinned')).toMatchObject({ http: 200, value: { id: 'pinned' } });
    expect(await read('mina-laptop', 'maya-notes')).toMatchObject({ http: 403 });
    expect(await read('maya-laptop', 'maya-notes')).toMatchObject({ http: 200, value: { id: 'maya-notes' } });
    await attach('team-mac', OVEN, TIMERS);
    for (const write of [report, audit]) {
      expect(await write('mina-laptop', 'pinned')).toMatchObject({ http: 403 });
      expect(await write('mina-laptop', 'maya-notes')).toMatchObject({ http: 403 });
      expect(await write('mina-laptop', 'ovens')).toMatchObject({ http: 200 });
      expect(await write('team-mac', 'pinned')).toMatchObject({ http: 200 });
    }
  });

  it('a provider’s token only where its person manages providers', async () => {
    await vault().putCredential({ id: 'primary', credential: { provider: 'openai-codex', access: 'provider-access', refresh: 'provider-refresh', expires: Date.now() + 3_600_000 } });
    const access = async (machine: Machine) => {
      const response = await worker.fetch(new Request(`https://auth.test/v1/users/${env.ACCOUNT_ID}/credentials/primary/access`, { method: 'POST', body: JSON.stringify(createCredentialAccessRequest({ userId: env.ACCOUNT_ID, machineId: machine, credentialId: 'primary', signingPrivateKey: keyOf(machine) })) }), env);
      return response.status;
    };
    for (const machine of ['mina-laptop', 'theo-laptop', 'unlisted'] as const) expect(await access(machine), machine).toBe(403);
    for (const machine of ['maya-laptop', 'team-mac'] as const) expect(await access(machine), machine).toBe(200);
  });
});

describe('a teammate’s command on someone’s laptop', () => {
  /** A command of Maya's the workspace sent `machine`'s checkout. */
  const sent = (place: Checkout, attemptId: string, extra: Record<string, unknown>) => runInDurableObject(space(place.workspaceId), (_instance, state) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, ...place, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: attemptId, attemptId, principal: { principalId: env.ACCOUNT_ID, git: null },
      tool: 'bash', args: { command: 'bake' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe', ...extra,
    });
    state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
  });
  const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  const rule = (name: string, roles: string[], delivery: { kind: 'shell'; minutes: number } | { kind: 'scripts' }) => secrets().setRule({ target: { scope: 'project', projectId: OVEN, name }, rule: { accountRoles: ['owner', 'admin'], projectRoles: [{ projectId: OVEN, roles }], whileHolding: false, delivery, shellForbidden: false }, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: env.ACCOUNT_ID });

  it('opens a cleared shell’s secret there only when the laptop’s person may use it too', async () => {
    await index().claimHandle({ workspaceId: TIMERS, principalId: env.ACCOUNT_ID, via: 'claim' });
    for (const [name, roles] of [['SHARED', ['engineer']], ['LEADS_ONLY', ['lead']]] as const) {
      await secrets().put({ projectId: OVEN, name, value: `${name}-value`, updatedBy: env.ACCOUNT_ID });
      await rule(name, [...roles], { kind: 'shell', minutes: 15 });
    }
    await secrets().setAsk({ projectId: OVEN, name: 'OWN_LOGIN', description: 'Your own login', holderRoles: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
    await secrets().putPersonal({ owner: env.ACCOUNT_ID, projectId: OVEN, name: 'OWN_LOGIN', value: 'maya-login' });
    await secrets().setAskRule({ projectId: OVEN, name: 'OWN_LOGIN', rule: { accountRoles: ['owner', 'admin'], projectRoles: [{ projectId: OVEN, roles: ['engineer'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false }, roleIds: ['engineer'], updatedBy: env.ACCOUNT_ID });
    const maya: SecretUser = { actor: { principalId: env.ACCOUNT_ID, kind: 'person', accountRole: 'owner', projectRole: 'lead', holding: true, device: 'browser' }, name: 'Maya', roleIds: [], projectName: 'Oven Ops', roleNames: {} };
    const shells = await secrets().openShells({ projectId: OVEN, workspaceId: TIMERS, names: ['SHARED', 'LEADS_ONLY', 'OWN_LOGIN'], minutes: 10, confirmedWith: null, user: maya });
    const pull = async (machine: Machine) => {
      const place = await attach(machine, OVEN, TIMERS);
      const answers: Record<string, unknown> = {};
      for (const shell of shells) {
        const attemptId = `${machine}-${shell.name}`;
        await sent(place, attemptId, { shells: [shell.id] });
        answers[shell.name] = await control(machine, 'runtime.dispatch.secrets', { ...place, attemptId });
      }
      return answers;
    };
    expect(await pull('mina-laptop')).toMatchObject({
      SHARED: { http: 200, value: { SHARED: 'SHARED-value' } },
      LEADS_ONLY: { http: 400, message: expect.stringContaining('Mina’s computer gets only secrets Mina may use') },
      OWN_LOGIN: { http: 400, message: 'OWN_LOGIN is Maya’s own, so it never goes to Mina’s computer' },
    });
    const everything = { SHARED: { http: 200 }, LEADS_ONLY: { http: 200, value: { LEADS_ONLY: 'LEADS_ONLY-value' } }, OWN_LOGIN: { http: 200, value: { OWN_LOGIN: 'maya-login' } } };
    expect(await pull('team-mac')).toMatchObject(everything);
    expect(await pull('maya-laptop')).toMatchObject(everything);
  });

  it('gives an approved script’s secrets there only when the laptop’s person may use them too', async () => {
    await secrets().put({ projectId: OVEN, name: 'LEADS_ONLY', value: 'leads-value', updatedBy: env.ACCOUNT_ID });
    await rule('LEADS_ONLY', ['lead'], { kind: 'scripts' });
    const { scriptId } = await secrets().submitScript({
      name: 'bake', description: 'Bakes', scope: 'project', submittedBy: env.ACCOUNT_ID, submittedVia: null,
      declaration: { body: 'bake', manifest: { secrets: ['LEADS_ONLY'], inputs: [], prompts: [], network: [], profile: null } }, projectId: OVEN, projectName: 'Oven Ops', workspaceId: TIMERS, conversationId: null,
    });
    await runInDurableObject(secrets(), (_instance, state) => { state.storage.sql.exec("UPDATE approved_script_versions SET state = 'approved' WHERE script_id = ?", scriptId); });
    const pull = async (machine: Machine) => {
      const place = await attach(machine, OVEN, TIMERS), attemptId = `${machine}-bake`;
      const { run, name, body } = await secrets().startScriptRun({ scriptId, n: 1, inputs: {}, attemptId, projectId: OVEN, workspaceId: TIMERS, principalId: env.ACCOUNT_ID, machineId: machine });
      await sent(place, attemptId, { tool: 'script', args: { runId: run.runId, scriptId, name, n: 1, contentHash: `sha256:${'0'.repeat(64)}`, body, inputs: {} } });
      return control(machine, 'runtime.script.secrets', { ...place, attemptId });
    };
    expect(await pull('mina-laptop')).toMatchObject({ http: 400, message: expect.stringContaining('Mina’s computer gets only secrets Mina may use') });
    for (const machine of ['maya-laptop', 'team-mac'] as const) expect(await pull(machine)).toMatchObject({ http: 200, value: { LEADS_ONLY: 'leads-value' } });
  });

  it('reaches GitHub there as the team’s App, never with the teammate’s own token', async () => {
    const token = vi.spyOn(GitHubAppDO.prototype, 'personRepositoryToken').mockResolvedValue({ token: 'ghs_oven', expiresAt: '2099-01-01T00:00:00.000Z', source: 'installation' });
    const mina = await attach('mina-laptop', CRUMB, MENU), team = await attach('team-mac', CRUMB, MENU);
    for (const [place, starter, used] of [[mina, env.ACCOUNT_ID, null], [mina, 'p-mina', 'p-mina'], [team, env.ACCOUNT_ID, env.ACCOUNT_ID]] as const) {
      const machine = place.machineId, attemptId = `${machine}-${starter}`;
      await sent(place, attemptId, { principal: { principalId: starter, git: null }, github: { mode: 'person' } });
      expect(await control(machine, 'runtime.repository.githubToken', { ...place, access: 'read', attemptId })).toMatchObject({ http: 200 });
      expect(token.mock.lastCall?.[0]).toBe(used);
    }
  });
});

describe('project homes', () => {
  const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  const commit = 'a'.repeat(40), moved = 'b'.repeat(40);
  const submit = (body: string, more: { secrets?: string[]; scope?: 'project' | 'team' | 'personal'; inputs?: unknown[]; name?: string; files?: { path: string; hash: string; text: string }[] } = {}) => secrets().submitScript({
    name: more.name ?? 'project-home', description: 'Downloads packages', scope: more.scope ?? 'project', submittedBy: 'p-mina', submittedVia: null, files: more.files ?? [],
    declaration: { body, manifest: { secrets: more.secrets ?? [], inputs: more.inputs ?? [], prompts: [], network: [], profile: null } }, projectId: OVEN, projectName: 'Oven Ops', workspaceId: TIMERS, conversationId: null,
  });
  /** Maya approves version `n`, as `scripts.approve` records it. */
  const approve = async (scriptId: string, n = 1) => runInDurableObject(secrets(), (_instance, state) => { state.storage.sql.exec("UPDATE approved_script_versions SET state = 'approved', decided_by = ? WHERE script_id = ? AND n = ?", env.ACCOUNT_ID, scriptId, n); });
  const secret = async (name: string, value: string, whileHolding: boolean) => {
    await secrets().put({ projectId: OVEN, name, value, updatedBy: env.ACCOUNT_ID });
    await secrets().setRule({ target: { scope: 'project', projectId: OVEN, name }, rule: { accountRoles: ['owner'], projectRoles: [{ projectId: OVEN, roles: ['lead'] }], whileHolding, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
  };
  const start = (machine: Machine, last: unknown = null) => control(machine, 'project.home.start', { projectId: OVEN, last });
  const RunSchema = z.object({ value: z.object({ runId: z.string() }) });
  const runs = async (scriptId: string) => {
    const listed = await secrets().scriptRuns(scriptId, 10, null);
    const results = await secrets().projectHomeResults(listed.map(run => run.runId));
    return listed.map(run => ({ state: run.state, exitCode: run.exitCode, principalId: run.principalId, result: results[run.runId] }));
  };
  const made = { commits: { origin: commit }, made: { bytes: 3_000, files: 2 }, error: null, output: 'done' };

  it('only the project’s own approved script fills one, and only a machine that holds a workspace of the project may ask', async () => {
    vi.mocked(ArtifactsCodeStore.prototype.resolveRef).mockResolvedValue(commit);
    expect(await start('team-mac')).toMatchObject({ http: 403, message: expect.stringContaining('has no work from this project') });
    expect(await start('mina-laptop')).toMatchObject({ http: 400, message: expect.stringContaining('holds no workspace of this project') });
    await attach('team-mac', OVEN, TIMERS);
    expect(await control('team-mac', 'project.home.get', { projectId: OVEN })).toMatchObject({ http: 200, value: null });
    expect(await start('team-mac')).toMatchObject({ http: 200, value: { state: 'none' } });
    const { scriptId } = await submit('bash fetch.sh', { files: [{ path: 'fetch.sh', hash: `sha256:${'f'.repeat(64)}`, text: 'echo packages' }] });
    expect(await start('team-mac')).toMatchObject({ value: { state: 'none' } });
    await approve(scriptId);
    expect(await control('team-mac', 'project.home.get', { projectId: OVEN })).toMatchObject({ value: { scriptId, n: 1 } });
    const run = await start('team-mac');
    expect(run).toMatchObject({ http: 200, value: { state: 'run', script: { scriptId, n: 1, body: 'bash fetch.sh', files: [{ path: 'fetch.sh', hash: `sha256:${'f'.repeat(64)}` }] }, secrets: {}, repositories: [{ repoId: 'origin', path: '.', ref: 'refs/heads/main', plaintext: 'oven-repository-token' }] } });
    expect(vi.mocked(ArtifactsCodeStore.prototype.credentials).mock.lastCall).toEqual([`project-${OVEN}`, 'read']);
    // Another project's machine, and a Viewer's laptop that holds nothing here, get none of it.
    await attach('maya-laptop', STOREFRONT, TILL);
    for (const machine of ['maya-laptop', 'sam-laptop'] as const) expect(await start(machine)).toMatchObject({ http: 400 });
    // Revoked: what it made is no longer used.
    await runInDurableObject(secrets(), (_instance, state) => { state.storage.sql.exec("UPDATE approved_script_versions SET state = 'revoked' WHERE script_id = ?", scriptId); });
    expect(await control('team-mac', 'project.home.get', { projectId: OVEN })).toMatchObject({ value: null });
  });

  it('a run is recorded with what it made, and none is recorded while nothing changed', async () => {
    vi.mocked(ArtifactsCodeStore.prototype.resolveRef).mockResolvedValue(commit);
    await attach('team-mac', OVEN, TIMERS);
    await attach('mina-laptop', OVEN, LABELS);
    const { scriptId } = await submit('fetch-packages');
    await approve(scriptId);
    const versionHash = (await secrets().projectHomeScript(OVEN))?.version.versionHash;
    const { runId } = RunSchema.parse(await start('team-mac')).value;
    expect(await runs(scriptId)).toEqual([{ state: 'running', exitCode: null, principalId: env.ACCOUNT_ID, result: null }]);
    const end = { projectId: OVEN, runId, exitCode: 0, result: made };
    expect(await control('mina-laptop', 'project.home.finish', end)).toMatchObject({ http: 400, message: expect.stringContaining('no such project home run') });
    // It let go of its last workspace here while the run went on.
    await catalog().detachMachineWorkspace('team-mac', TIMERS);
    expect(await control('team-mac', 'project.home.finish', end)).toMatchObject({ http: 200 });
    expect(await start('team-mac')).toMatchObject({ http: 403 });
    await catalog().attachMachineWorkspace('team-mac', { projectId: OVEN, workspaceId: TIMERS });
    expect(await runs(scriptId)).toEqual([{ state: 'ended', exitCode: 0, principalId: env.ACCOUNT_ID, result: made }]);
    const last = { versionHash, commits: { origin: commit } };
    expect(await start('team-mac', last)).toMatchObject({ value: { state: 'current' } });
    expect(await runs(scriptId)).toHaveLength(1);
    vi.mocked(ArtifactsCodeStore.prototype.resolveRef).mockResolvedValue(moved);
    expect(await start('team-mac', last)).toMatchObject({ value: { state: 'run' } });
    // The machine died in that run and starts again.
    expect(await start('team-mac', last)).toMatchObject({ value: { state: 'run' } });
    expect((await runs(scriptId)).map(run => run.state)).toEqual(['running', 'failed', 'ended']);
  });

  it('gets the secrets its approval names, one kept for a holder too, and never a person’s own', async () => {
    vi.mocked(ArtifactsCodeStore.prototype.resolveRef).mockResolvedValue(commit);
    // Maya holds the project's own space, and the run is still nobody's.
    await index().putWorkspaceLocation(OVEN, OVEN);
    await index().claimHandle({ workspaceId: OVEN, principalId: env.ACCOUNT_ID, via: 'claim' });
    await attach('team-mac', OVEN, TIMERS);
    await secret('REGISTRY_TOKEN', 'registry-value', false);
    await secret('HELD_TOKEN', 'held-value', true);
    // Maya's own value for what the project asks each holder for.
    await secrets().setAsk({ projectId: OVEN, name: 'REGISTRY_TOKEN', description: 'Your own token', holderRoles: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
    await secrets().putPersonal({ owner: env.ACCOUNT_ID, projectId: OVEN, name: 'REGISTRY_TOKEN', value: 'mayas-own' });
    const { scriptId } = await submit('fetch-packages', { secrets: ['REGISTRY_TOKEN'] });
    await approve(scriptId);
    expect(await start('team-mac')).toMatchObject({ value: { state: 'run', secrets: { REGISTRY_TOKEN: 'registry-value' } } });
    // The approval names it, so this script gets it though nobody holds a workspace; its rule stays for everything else.
    const second = await submit('fetch-more', { secrets: ['HELD_TOKEN'] });
    await approve(scriptId, second.n);
    expect(await start('team-mac')).toMatchObject({ value: { state: 'run', secrets: { HELD_TOKEN: 'held-value' } } });
    // Only each person has a value: the run says so instead of starting without one.
    await secrets().setAsk({ projectId: OVEN, name: 'OWN_TOKEN', description: 'Your own token', holderRoles: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
    await secrets().putPersonal({ owner: env.ACCOUNT_ID, projectId: OVEN, name: 'OWN_TOKEN', value: 'mayas-second' });
    const third = await submit('fetch-own', { secrets: ['OWN_TOKEN'] });
    await approve(scriptId, third.n);
    const refused = await start('team-mac');
    expect(refused).toMatchObject({ http: 200, value: { state: 'refused', reason: expect.stringContaining('OWN_TOKEN is set by each person for themselves') } });
    expect(JSON.stringify(refused)).not.toContain('mayas-second');
    expect((await runs(scriptId))[0]).toMatchObject({ state: 'failed', result: { made: null, error: expect.stringContaining('OWN_TOKEN') } });
  });

  it('a script by that name is refused where it could never run', async () => {
    const refusal = (...input: Parameters<typeof submit>) => submit(...input).then(() => null, (error: unknown) => String(error));
    expect(await refusal('x', { scope: 'personal' })).toContain('submit it with scope project');
    expect(await refusal('x', { scope: 'team' })).toContain('submit it with scope project');
    expect(await refusal('echo $STAGE', { inputs: [{ name: 'STAGE', kind: 'enum', values: ['a'] }] })).toContain('it can’t declare inputs');
    expect(await submit('x', { scope: 'personal', name: 'other' })).toMatchObject({ state: 'pending' });
  });

  it('a decision about it reaches the machines the project is in use on', async () => {
    await attach('team-mac', OVEN, TIMERS);
    const notified = vi.spyOn(UserRelayDO.prototype, 'notifyMachines');
    await projectHomeDecided(env, env.ACCOUNT_ID, { name: 'project-home', scope: 'project', scopeId: OVEN });
    expect(notified.mock.calls).toEqual([[['team-mac'], { topics: ['environment'], workspaceId: OVEN, projectId: OVEN }]]);
    for (const other of [{ name: 'bake', scope: 'project', scopeId: OVEN }, { name: 'project-home', scope: 'team', scopeId: '' }] as const) await projectHomeDecided(env, env.ACCOUNT_ID, other);
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
